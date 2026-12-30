/* Plan 79: the speech-to-text provider interface. Server only.

The ASR module (modules/asr, Stage 5) only ever sees these types. Today the one adapter is
whisper-server (whisper.cpp, run by the AgentDesk-AI service on 127.0.0.1 or the internal Docker
network). The language model is never involved: it never receives audio.

Rules every adapter follows:
- plain fetch with an injectable fetchImpl (no SDK, no new library);
- the audio and the transcript never reach a log; logs carry `[asr] <provider> failed: <code>` only;
- a running request is never abandoned: there is no timeout or AbortSignal on a request. whisper-server
  can't cancel a request that is waiting for its model lock (plan 79, "Persistent inference"), so the
  client-facing timeout lives in the ASR service, never here. The one exception is a reply over the size
  limit, which is cut off after whisper-server has already released its lock. */

/** Language hint sent to the model. "auto" lets Whisper detect it. */
export type AsrLanguage = "auto" | "en" | "hi";

export const ASR_LANGUAGES: readonly AsrLanguage[] = ["auto", "en", "hi"];

export type AsrRequest = {
  /** 16 kHz mono 16-bit PCM WAV, already validated and converted by the backend. */
  wav: Uint8Array;
  language: AsrLanguage;
  /* Plan 105: the caller has been answered already. Only the gate uses it, and only when the server started
  Whisper itself: it then ends the whole process. The adapter never aborts a request. */
  signal?: AbortSignal;
};

export type AsrResult = {
  /** The model's text, strictly valid UTF-8 and well-formed, but not yet normalised or trimmed. */
  text: string;
  /** The language the model used: a short code such as "en" or "hi", or "unknown". */
  language: string;
  latencyMs: number;
};

export interface AsrProvider {
  readonly id: "whisper-server" | "fake";
  /** Throws AsrError on any failure. Never times out by itself (see the rules above). */
  transcribe(request: AsrRequest): Promise<AsrResult>;
  /** True when the runtime says its model is loaded. Never throws; never aborted. */
  health(): Promise<boolean>;
}

export type AsrErrorCode =
  /* The runtime can't be reached, or says its model is still loading. → 503 ASR_UNAVAILABLE */
  | "unavailable"
  /* Any other HTTP status from the runtime. → 502 ASR_FAILED */
  | `http_${number}`
  /* The reply broke one of the transcript-integrity rules. → 502 ASR_FAILED */
  | "reply_too_large"
  | "no_body"
  | "body_read_failed"
  | "utf8_invalid"
  | "json_invalid"
  | "shape_invalid"
  | "text_malformed";

export class AsrError extends Error {
  constructor(readonly code: AsrErrorCode) {
    super(`ASR request failed: ${code}`);
    this.name = "AsrError";
  }
}

export const isAsrError = (error: unknown): error is AsrError => error instanceof AsrError;
