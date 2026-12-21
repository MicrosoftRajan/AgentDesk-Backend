/* Plan 79, Stage 4: validate an uploaded recording and convert it to what whisper-server reads.

In order:
1. Empty body → "empty". Content-Type outside the list → "unsupported_type". Bytes that aren't the
   container the Content-Type names → "file_mismatch" (audio-signature.ts). Nothing touches the disk
   before these checks pass.
2. The bytes are written to <tmp>/agentdesk-asr-XXXXXX/input. mkdtemp makes the folder 0700, the file is
   0600 and created exclusively, and its name is fixed, so nothing from the client is ever part of a path.
   A file is needed because M4A can't be read from a pipe (FFmpeg has to seek to its index).
3. FFmpeg decodes with the demuxer forced from the magic bytes and only the `file` protocol allowed, so a
   playlist or concat file can't make it open anything else. It writes raw 16 kHz mono s16le to a pipe.
   It runs with a minimal environment (no secrets), one thread, a time limit (SIGKILL) and an output cap.
   Its stderr is discarded: it can contain tags from the file, and AGENTS.md keeps those out of logs.
4. The duration is measured on the decoded audio (WebM from browsers often has no duration header):
   over the limit → "too_long" (rejected, never cut short); under 0.3 s → "too_short"; the loudest
   30 ms frame under −50 dBFS → "silent" (Whisper makes up text such as "Thank you." on silence).
5. The 44-byte WAV header is written here (wavFromPcm), and the temp folder is removed in `finally` on
   every path, success or failure. A crash can still leave one behind: asr.sweeper.ts removes those.

This module logs nothing. Callers map AudioError codes to API errors (Stage 5). */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { detectAudioKind, FFMPEG_DEMUXER, kindForContentType, type AudioKind } from "./audio-signature";

export const ASR_TEMP_PREFIX = "agentdesk-asr-";
export const SAMPLE_RATE = 16_000;
export const MIN_DURATION_MS = 300;
/** A recording is "silent" when its loudest 30 ms frame is quieter than this. */
export const SILENCE_DBFS = -50;
export const FFMPEG_TIMEOUT_MS = 15_000;
const FRAME_SAMPLES = (SAMPLE_RATE * 30) / 1000;

export type AudioErrorCode =
  | "empty"
  | "unsupported_type"
  | "file_mismatch"
  | "unreadable"
  | "too_short"
  | "too_long"
  | "silent"
  | "ffmpeg_unavailable"
  | "ffmpeg_timeout"
  | "aborted";

export class AudioError extends Error {
  constructor(readonly code: AudioErrorCode) {
    super(`Audio rejected: ${code}`);
    this.name = "AudioError";
  }
}

export type PreparedAudio = {
  /** 16 kHz mono 16-bit PCM WAV, ready for whisper-server. */
  wav: Uint8Array;
  durationMs: number;
  kind: AudioKind;
};

export type PreprocessOptions = {
  /** "ffmpeg" or an absolute path (config/env.ts FFMPEG_PATH). */
  ffmpegPath: string;
  /** The longest recording accepted (config/env.ts ASR_MAX_SECONDS). */
  maxSeconds: number;
  /** Where the private temp folder is made. Default: os.tmpdir(). */
  tmpRoot?: string;
  timeoutMs?: number;
  /** Shutdown: aborting kills FFmpeg at once and removes the temp folder. */
  signal?: AbortSignal;
};

export async function prepareAudio(bytes: Uint8Array, contentType: string | undefined, options: PreprocessOptions): Promise<PreparedAudio> {
  if (bytes.byteLength === 0) throw new AudioError("empty");
  const declared = kindForContentType(contentType);
  if (declared === null) throw new AudioError("unsupported_type");
  if (detectAudioKind(bytes) !== declared) throw new AudioError("file_mismatch");
  if (options.signal?.aborted) throw new AudioError("aborted");

  const dir = await mkdtemp(path.join(options.tmpRoot ?? tmpdir(), ASR_TEMP_PREFIX));
  try {
    const input = path.join(dir, "input");
    await writeFile(input, bytes, { mode: 0o600, flag: "wx" });
    const pcm = await decodeToPcm(input, declared, options);

    const samples = Math.floor(pcm.byteLength / 2);
    if (samples === 0) throw new AudioError("unreadable");
    if (samples > options.maxSeconds * SAMPLE_RATE) throw new AudioError("too_long");
    const durationMs = Math.round((samples * 1000) / SAMPLE_RATE);
    if (durationMs < MIN_DURATION_MS) throw new AudioError("too_short");
    if (loudestFrameDbfs(pcm) < SILENCE_DBFS) throw new AudioError("silent");

    return { wav: wavFromPcm(pcm.subarray(0, samples * 2)), durationMs, kind: declared };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** FFmpeg arguments. Exported for tests. */
export function ffmpegArgs(input: string, kind: AudioKind, maxSeconds: number): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel", "error",
    "-threads", "1",
    "-protocol_whitelist", "file",
    "-f", FFMPEG_DEMUXER[kind],
    "-i", input,
    "-map", "0:a:0",
    "-vn", "-sn", "-dn",
    "-map_metadata", "-1",
    "-ac", "1",
    "-ar", String(SAMPLE_RATE),
    // One second past the limit, so "too long" is detected rather than silently cut off.
    "-t", String(maxSeconds + 1),
    "-c:a", "pcm_s16le",
    "-f", "s16le",
    "pipe:1",
  ];
}

function decodeToPcm(input: string, kind: AudioKind, options: PreprocessOptions): Promise<Buffer> {
  // The most PCM that "-t maxSeconds + 1" can produce, plus slack. Anything more means FFmpeg misbehaved.
  const maxBytes = (options.maxSeconds + 1) * SAMPLE_RATE * 2 + 64 * 1024;
  return new Promise((resolve, reject) => {
    let failure: AudioErrorCode | undefined;
    let settled = false;
    const chunks: Buffer[] = [];
    let total = 0;

    const child = spawn(options.ffmpegPath, ffmpegArgs(input, kind, options.maxSeconds), {
      stdio: ["ignore", "pipe", "ignore"],
      // Only PATH (to find "ffmpeg"): no database URL, keys or other secrets reach the child process.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });

    const stop = (code: AudioErrorCode) => {
      failure ??= code;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("ffmpeg_timeout"), options.timeoutMs ?? FFMPEG_TIMEOUT_MS);
    const onAbort = () => stop("aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      outcome();
    };

    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) return stop("too_long");
      chunks.push(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      // Spawning failed (no such file, not executable): nothing is running, so settle now.
      const code: AudioErrorCode = error.code === "ENOENT" || error.code === "EACCES" ? "ffmpeg_unavailable" : "unreadable";
      finish(() => reject(new AudioError(failure ?? code)));
    });
    // After a kill (time limit, output cap, shutdown), settle as soon as FFmpeg has exited. Waiting for
    // "close" could hang: "close" also waits for every other holder of the stdout pipe, such as a child
    // process (found in testing with a wrapper script whose `sleep` outlived the killed shell).
    child.on("exit", () => {
      if (!failure) return;
      child.stdout.destroy();
      finish(() => reject(new AudioError(failure!)));
    });
    // A normal run: "close" fires after the process has exited and its pipes are drained, so all the
    // output is in, and the caller's `finally` never removes the folder while FFmpeg still has it open.
    child.on("close", (exitCode) => {
      finish(() => {
        if (failure) return reject(new AudioError(failure));
        if (exitCode !== 0) return reject(new AudioError("unreadable"));
        resolve(Buffer.concat(chunks, total));
      });
    });
  });
}

/** The RMS level, in dBFS, of the loudest 30 ms frame. −Infinity for digital silence. Exported for tests. */
export function loudestFrameDbfs(pcm: Buffer): number {
  const samples = Math.floor(pcm.byteLength / 2);
  let loudest = 0;
  for (let start = 0; start < samples; start += FRAME_SAMPLES) {
    const end = Math.min(start + FRAME_SAMPLES, samples);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const s = pcm.readInt16LE(i * 2);
      sum += s * s;
    }
    loudest = Math.max(loudest, Math.sqrt(sum / (end - start)));
  }
  return loudest === 0 ? -Infinity : 20 * Math.log10(loudest / 32768);
}

/** A 44-byte PCM WAV header (16 kHz, mono, 16-bit) followed by the samples. Exported for tests. */
export function wavFromPcm(pcm: Buffer): Uint8Array {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return new Uint8Array(Buffer.concat([header, pcm]));
}
