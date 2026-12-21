/* Plan 79, Stage 5: the API errors of /api/v1/asr, and how Stage 3/4 errors map to them.

Every message is fixed text: never a path, an FFmpeg message, an upstream body or a transcript.
`logCode` is the short code written to the log ("[asr] transcribe failed: <logCode>"). */
import { AppError, type ErrorCode } from "../../common/http";
import { isAsrError } from "../../services/asr/provider";
import { AudioError, type AudioErrorCode } from "./audio-preprocess";

/** An AppError that also carries a Retry-After (seconds) and the code to log. */
export class AsrHttpError extends AppError {
  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    readonly logCode: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(status, code, message);
  }
}

export const RETRY_AFTER = { busy: 5, shutdown: 10, unavailable: 15 } as const;

export const asrErrors = {
  unavailable: (logCode: string) =>
    new AsrHttpError(503, "ASR_UNAVAILABLE", "Speech-to-text isn't available right now. Try again or type instead.", logCode, RETRY_AFTER.unavailable),
  shutdown: () =>
    new AsrHttpError(503, "ASR_UNAVAILABLE", "Speech-to-text isn't available right now. Try again or type instead.", "shutdown", RETRY_AFTER.shutdown),
  waitedTooLong: () =>
    new AsrHttpError(503, "ASR_UNAVAILABLE", "Speech-to-text isn't available right now. Try again or type instead.", "wait_timeout", RETRY_AFTER.unavailable),
  /* The request's deadline passed before its audio had finished uploading. Nothing ran: safe to retry. */
  uploadTimedOut: () =>
    new AsrHttpError(503, "ASR_UNAVAILABLE", "Speech-to-text isn't available right now. Try again or type instead.", "upload_timeout", RETRY_AFTER.unavailable),
  busy: () => new AsrHttpError(503, "ASR_BUSY", "Speech-to-text is busy. Try again in a few seconds.", "queue_full", RETRY_AFTER.busy),
  timeout: () => new AsrHttpError(504, "ASR_TIMEOUT", "Speech-to-text took too long. Try again or type instead.", "timeout"),
  failed: (logCode: string) => new AsrHttpError(502, "ASR_FAILED", "Speech-to-text couldn't read that recording. Try again or type instead.", logCode),
  surfaceClosed: () => new AsrHttpError(403, "AI_SURFACE_NOT_AVAILABLE", "Voice input isn't available for this account yet", "surface_closed"),
  rateLimited: () => new AsrHttpError(429, "RATE_LIMITED", "Too many recordings. Try again in a minute.", "rate_limited"),
};

/** Stage 4 (prepareAudio) codes → API errors. */
export function audioHttpError(code: AudioErrorCode, maxSeconds: number): AsrHttpError {
  switch (code) {
    case "empty":
      return new AsrHttpError(400, "AUDIO_EMPTY", "The recording is empty. Record again.", code);
    case "unsupported_type":
      return new AsrHttpError(415, "UNSUPPORTED_FILE_TYPE", "Send WAV, M4A, WebM or Ogg audio.", code);
    case "file_mismatch":
      return new AsrHttpError(400, "FILE_MISMATCH", "The file isn't the audio type it says it is.", code);
    case "unreadable":
    case "ffmpeg_timeout":
      return new AsrHttpError(400, "AUDIO_UNREADABLE", "The recording couldn't be read. Record again.", code);
    case "too_short":
      return new AsrHttpError(400, "AUDIO_TOO_SHORT", "The recording is too short. Record again.", code);
    case "too_long":
      return new AsrHttpError(413, "AUDIO_TOO_LONG", `The recording is too long. Keep it under ${maxSeconds} seconds.`, code);
    case "silent":
      return new AsrHttpError(422, "AUDIO_SILENT", "No speech was heard. Record again.", code);
    case "ffmpeg_unavailable":
      return asrErrors.unavailable(code);
    case "aborted":
      // The deadline or shutdown stopped FFmpeg. The client has already been answered by the queue.
      return asrErrors.shutdown();
  }
}

/** Any error from inside a transcription job → an AppError the global handler can send. */
export function toAsrHttpError(error: unknown, maxSeconds: number): AppError | unknown {
  if (error instanceof AsrHttpError) return error;
  if (error instanceof AudioError) return audioHttpError(error.code, maxSeconds);
  if (isAsrError(error)) return error.code === "unavailable" ? asrErrors.unavailable("upstream_unavailable") : asrErrors.failed(`upstream_${error.code}`);
  return error; // a bug: the global handler answers 500 and logs only its code
}
