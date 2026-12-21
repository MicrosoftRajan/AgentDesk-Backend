/* Plan 79, Stage 5: the one-at-a-time transcription queue (plan 79, "Persistent inference").

whisper-server holds one model lock and can't cancel a request that is waiting for it, so this backend
never has more than one /inference request open, and never abandons one:

- one job runs at a time; at most `maxWaiting` wait behind it; more are refused (503 ASR_BUSY);
- every request has a deadline counted from its arrival:
  - still waiting at the deadline → it leaves the queue, never runs, and gets 503 ASR_UNAVAILABLE;
  - running at the deadline → the caller gets 504 ASR_TIMEOUT at once and the job's signal is aborted
    (which stops FFmpeg and stops the job before it goes upstream), but the SLOT STAYS TAKEN until the
    job itself settles. A request already at whisper-server stays open until it answers; its late
    result is dropped;
- a job running longer than `stuckAfterMs` logs `[asr] ASR_RUNTIME_STUCK`, once;
- close() (shutdown): waiting and new requests get 503 at once; the running one gets `graceMs` to
  finish, then 503 and its signal is aborted.

Nothing here ever sees audio or text: jobs are opaque functions. */
import { asrErrors } from "./asr.errors";

export const ASR_QUEUE_MAX_WAITING = 2;
export const ASR_STUCK_AFTER_MS = 5 * 60 * 1000;
export const ASR_SHUTDOWN_GRACE_MS = 6_000;

export type AsrJob<T> = (signal: AbortSignal) => Promise<T>;

export type AsrQueueOptions = {
  /** The client deadline (ASR_TIMEOUT_MS), counted from arrival. */
  timeoutMs: number;
  maxWaiting?: number;
  stuckAfterMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

type Entry = {
  job: AsrJob<unknown>;
  controller: AbortController;
  answered: boolean;
  /** Running and past its client deadline, still waiting for the job to settle. */
  overdue: boolean;
  deadline?: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export type AsrQueue = ReturnType<typeof createAsrQueue>;

export function createAsrQueue(options: AsrQueueOptions) {
  const maxWaiting = options.maxWaiting ?? ASR_QUEUE_MAX_WAITING;
  const stuckAfterMs = options.stuckAfterMs ?? ASR_STUCK_AFTER_MS;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));

  const waiting: Entry[] = [];
  let running: Entry | undefined;
  let closed = false;
  /** Resolves close() once the running entry has been answered. */
  let onRunningAnswered: (() => void) | undefined;

  function answer(entry: Entry, outcome: { value: unknown } | { error: unknown }) {
    if (entry.answered) return;
    entry.answered = true;
    if (entry.deadline) clearTimeout(entry.deadline);
    if ("value" in outcome) entry.resolve(outcome.value);
    else entry.reject(outcome.error);
    if (entry === running && onRunningAnswered) onRunningAnswered();
  }

  function pump() {
    if (running || closed) return;
    const next = waiting.shift();
    if (!next) return;
    running = next;
    const stuck = setTimeout(() => log("[asr] ASR_RUNTIME_STUCK"), stuckAfterMs);
    stuck.unref();
    let settled: Promise<unknown>;
    try {
      settled = next.job(next.controller.signal);
    } catch (error) {
      settled = Promise.reject(error);
    }
    settled.then(
      (value) => answer(next, { value }),
      (error: unknown) => answer(next, { error }),
    ).finally(() => {
      // Only now is the slot free: whatever the job was waiting on (FFmpeg or whisper-server) is done.
      clearTimeout(stuck);
      running = undefined;
      pump();
    });
  }

  return {
    /** Runs `job` in its turn. `arrivedAt` (ms) starts the client deadline. */
    run<T>(job: AsrJob<T>, arrivedAt: number = now()): Promise<T> {
      if (closed) return Promise.reject(asrErrors.shutdown());
      // The deadline already passed (a slow upload): never start it, even on an empty queue.
      if (arrivedAt + options.timeoutMs <= now()) return Promise.reject(asrErrors.uploadTimedOut());
      if (running && waiting.length >= maxWaiting) return Promise.reject(asrErrors.busy());
      return new Promise<T>((resolve, reject) => {
        const entry: Entry = {
          job: job as AsrJob<unknown>,
          controller: new AbortController(),
          answered: false,
          overdue: false,
          resolve: resolve as (value: unknown) => void,
          reject,
        };
        const left = Math.max(0, arrivedAt + options.timeoutMs - now());
        entry.deadline = setTimeout(() => {
          const at = waiting.indexOf(entry);
          if (at >= 0) {
            waiting.splice(at, 1);
            answer(entry, { error: asrErrors.waitedTooLong() });
          } else if (entry === running) {
            entry.overdue = true;
            answer(entry, { error: asrErrors.timeout() });
            entry.controller.abort();
          }
        }, left);
        entry.deadline.unref();
        waiting.push(entry);
        pump();
      });
    },

    /** True while a job is still running past its client deadline (the status route reports unavailable). */
    overdue(): boolean {
      return running?.overdue ?? false;
    },

    isClosed(): boolean {
      return closed;
    },

    /** Running plus waiting: the most requests the queue can ever hold at once. */
    capacity: 1 + maxWaiting,

    /** Shutdown. Resolves once no caller is still waiting for an answer. Never aborts an upstream request. */
    close(graceMs: number = ASR_SHUTDOWN_GRACE_MS): Promise<void> {
      closed = true;
      for (const entry of waiting.splice(0)) answer(entry, { error: asrErrors.shutdown() });
      const current = running;
      if (!current || current.answered) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const grace = setTimeout(() => {
          answer(current, { error: asrErrors.shutdown() });
          current.controller.abort();
        }, graceMs);
        grace.unref();
        onRunningAnswered = () => {
          clearTimeout(grace);
          onRunningAnswered = undefined;
          resolve();
        };
      });
    },
  };
}
