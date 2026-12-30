/* Plan 79, Stage 5: speech-to-text for the app. Audio in, a draft transcript out, for the user to
review and edit. Nothing is stored: no audio, no transcript, no database row. Whisper never touches
the database, and the language model never receives audio.

One instance per process (built in index.ts), so the routes, the health monitor and the shutdown
drain all share the same queue. */
import type { UserRole } from "../../models/enums";
import type { AsrLanguage, AsrProvider } from "../../services/asr/provider";
import { asrErrors, audioHttpError, toAsrHttpError } from "./asr.errors";
import { createAsrHealthMonitor, type AsrHealthMonitor } from "./asr.health";
import { ASR_SHUTDOWN_GRACE_MS, createAsrQueue } from "./asr.queue";
import { sweepStaleAsrTempDirs } from "./asr.sweeper";
import { finalizeTranscript } from "./asr.transcript";
import { AudioError, prepareAudio } from "./audio-preprocess";
import { kindForContentType } from "./audio-signature";

export const ASR_RATE_LIMIT = { max: 10, windowMs: 60_000 } as const;
export const ASR_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export type AsrCaller = { userId: string; role: UserRole };

/** Given by admit() before the body is read. */
export type AsrTicket = {
  /** When the request arrived (ms): the start of its ASR_TIMEOUT_MS deadline, upload included. */
  arrivedAt: number;
  deadlineAt: number;
  /** Frees the request's place. Call once the response has ended; extra calls do nothing. */
  release(): void;
  /** Plan 81: ties the caller's own place to this job as well, so hanging up doesn't free it while the
  recording is still waiting or being transcribed. */
  track(job: Promise<unknown>): void;
};

export type TranscribeResult = {
  transcript: string;
  language: string;
  durationMs: number;
  flags: { possibleRepetition: boolean };
  /** Always true: a transcript is a draft, never verified clinical information. */
  reviewRequired: true;
};

export type AsrServiceDeps = {
  /** Absent when ASR_URL isn't set: transcribe answers 503 and status reports unavailable. */
  provider?: AsrProvider;
  ffmpegPath: string;
  maxSeconds: number;
  timeoutMs: number;
  /** Plan 70g switch (AI_PATIENT_ASSISTANT): patients may use voice only when it is on. */
  patientSurface: () => boolean;
  now?: () => number;
  /* Test hooks; production uses the defaults. */
  tmpRoot?: string;
  rateLimit?: { max: number; windowMs: number };
  maxWaiting?: number;
  stuckAfterMs?: number;
  shutdownGraceMs?: number;
  health?: AsrHealthMonitor;
  log?: (line: string) => void;
};

export type AsrService = ReturnType<typeof createAsrService>;

export function createAsrService(deps: AsrServiceDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.error(line));
  const limit = deps.rateLimit ?? ASR_RATE_LIMIT;
  const queue = createAsrQueue({ timeoutMs: deps.timeoutMs, maxWaiting: deps.maxWaiting, stuckAfterMs: deps.stuckAfterMs, now, log });
  const health = deps.health ?? createAsrHealthMonitor({ provider: deps.provider, now });
  const recent = new Map<string, number[]>();
  /* Requests admitted and not yet answered: uploading, waiting or running. Capped at the queue's
  capacity, so no more audio bodies are held in memory than the queue could ever use. */
  let inFlight = 0;
  /* Plan 81: people with a recording in progress. One each, so one person can't fill every place. */
  const active = new Set<string>();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;

  function assertSurface(caller: AsrCaller) {
    if (caller.role === "patient" && !deps.patientSurface()) throw asrErrors.surfaceClosed();
  }

  /* The same sliding window as the assistant's takeSlot (plan 70d), per user, in memory. */
  function takeSlot(userId: string) {
    const at = now();
    const kept = (recent.get(userId) ?? []).filter((t) => at - t < limit.windowMs);
    if (kept.length >= limit.max) {
      recent.set(userId, kept);
      throw asrErrors.rateLimited();
    }
    kept.push(at);
    recent.set(userId, kept);
    // Keep the map small: forget users with no recent request.
    if (recent.size > 1000) for (const [id, times] of recent) if (times.every((t) => at - t >= limit.windowMs)) recent.delete(id);
  }

  async function sweep() {
    try {
      await sweepStaleAsrTempDirs({ tmpRoot: deps.tmpRoot });
    } catch {
      log("[asr] temp sweep failed");
    }
  }

  return {
    /** Before the body is read: the patient switch, shutdown, the per-user limit, then a place among
    the requests in progress. Throws an AsrHttpError, so a refused request's audio is never read. */
    admit(caller: AsrCaller): AsrTicket {
      assertSurface(caller);
      if (queue.isClosed()) throw asrErrors.shutdown();
      takeSlot(caller.userId);
      if (active.has(caller.userId) || inFlight >= queue.capacity) throw asrErrors.busy();
      inFlight++;
      active.add(caller.userId);
      const arrivedAt = now();
      let released = false;
      let running: Promise<unknown> = Promise.resolve();
      return {
        arrivedAt,
        deadlineAt: arrivedAt + deps.timeoutMs,
        release() {
          if (released) return;
          released = true;
          inFlight--;
          void running.then(() => active.delete(caller.userId));
        },
        track(job) {
          running = job.catch(() => undefined);
        },
      };
    },

    async transcribe(contentType: string | undefined, bytes: Uint8Array | undefined, language: AsrLanguage, arrivedAt: number = now(), ticket?: AsrTicket): Promise<TranscribeResult> {
      /* Type first: express.raw leaves the body unread (undefined) for a type it doesn't accept,
      so "no bytes" only means "empty" once the type is known to be audio. */
      if (kindForContentType(contentType) === null) throw audioHttpError("unsupported_type", deps.maxSeconds);
      if (!bytes || bytes.byteLength === 0) throw audioHttpError("empty", deps.maxSeconds);
      const provider = deps.provider;
      if (!provider) throw asrErrors.unavailable("not_configured");

      try {
        /* The queue answers a caller at its deadline while the job itself may still be running, so the
        person's place follows the job when it has started, and the queue's answer when it never did. */
        let work: Promise<TranscribeResult> | undefined;
        const answered = queue.run((signal) => (work = transcribeOne(signal)), arrivedAt);
        ticket?.track(answered.catch(() => undefined).then(() => work));
        return await answered;
      } catch (error) {
        throw toAsrHttpError(error, deps.maxSeconds);
      }

      async function transcribeOne(signal: AbortSignal): Promise<TranscribeResult> {
        const audio = await prepareAudio(bytes!, contentType, { ffmpegPath: deps.ffmpegPath, maxSeconds: deps.maxSeconds, tmpRoot: deps.tmpRoot, signal });
        // Past the deadline or shutting down: never send a new request to whisper-server.
        if (signal.aborted) throw new AudioError("aborted");
        const result = await provider!.transcribe({ wav: audio.wav, language, signal });
        const final = finalizeTranscript(result.text);
        return {
          transcript: final.text,
          language: result.language,
          durationMs: audio.durationMs,
          flags: { possibleRepetition: final.possibleRepetition },
          reviewRequired: true as const,
        };
      }
    },

    status(caller: AsrCaller): { available: boolean } {
      assertSurface(caller);
      return { available: Boolean(deps.provider) && !queue.isClosed() && health.healthy() && !queue.overdue() };
    },

    /** Starts the health monitor and the temp-folder sweeper (now and every 15 minutes). */
    start(): void {
      health.start();
      void sweep();
      sweepTimer ??= setInterval(() => void sweep(), ASR_SWEEP_INTERVAL_MS);
      sweepTimer.unref();
    },

    /** Shutdown: see asr.queue.ts close(). Resolves when no caller is still waiting for an answer. */
    async drain(): Promise<void> {
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = undefined;
      health.stop();
      await queue.close(deps.shutdownGraceMs ?? ASR_SHUTDOWN_GRACE_MS);
    },
  };
}
