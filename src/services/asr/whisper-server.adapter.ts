/* Plan 79: the whisper-server adapter (whisper.cpp `examples/server`, pinned at c331e9ca).

One POST /inference per transcription, and GET /health for the status route. Decoding settings are set
here on every request, so a client can never choose them: greedy decoding (beam 1, best-of 1),
temperature 0 with whisper.cpp's default fallback, no translation, no extra language-probability pass.

Transcript integrity (plan 79):
1. Only HTTP 200 is read. 503 (model loading) and a refused connection are "unavailable".
2. The body is read as a stream with a byte counter and cut off past ASR_REPLY_MAX_BYTES. It is never
   buffered with arrayBuffer(), json(), text() or blob(), which also hide invalid bytes behind U+FFFD.
   Cutting off is safe: whisper-server writes its reply after its handler returns, so its model lock is
   already free (httplib.h:7328, 7376–7405).
3. The whole body is decoded once with a fatal UTF-8 decoder, then JSON-parsed, then shape-checked. The
   transcript is rebuilt from the segments (see transcriptOf), never from the "\n"-joined top-level text.
4. Lone surrogates and U+FFFD are refused. whisper-server serialises with json::error_handler_t::replace,
   so invalid UTF-8 from the model arrives as U+FFFD (server.cpp, verbose_json branch).

A request is never aborted while it is waiting or running: see services/asr/provider.ts. */
import { z } from "zod";
import { AsrError, type AsrErrorCode, type AsrProvider, type AsrRequest, type AsrResult } from "./provider";

export type FetchLike = typeof fetch;

/** The largest reply read from whisper-server: 1 MiB. */
export const ASR_REPLY_MAX_BYTES = 1_048_576;

const PROVIDER = "whisper-server";

/* The fields of the verbose_json reply this adapter relies on. Other fields (tokens, words, timings) are ignored. */
const replySchema = z.object({
  text: z.string(),
  language: z.string().optional(),
  segments: z.array(z.object({ text: z.string() })).optional(),
});

/* With the `u` flag a surrogate pair is one code point, so this matches only a LONE surrogate. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/* whisper-server reports the language as a full lower-case name ("hindi"), checked live 2026-12-20.
Languages likely in a clinic in India map to their code; any other name becomes "other". */
const LANGUAGE_CODES: Readonly<Record<string, string>> = {
  english: "en",
  hindi: "hi",
  urdu: "ur",
  marathi: "mr",
  punjabi: "pa",
  bengali: "bn",
  nepali: "ne",
  gujarati: "gu",
  tamil: "ta",
  telugu: "te",
  kannada: "kn",
  malayalam: "ml",
};

/* The transcript, from the segments when there are any. whisper-server's top-level `text` joins segments
with "\n", and a segment can begin inside a word: live, a Hindi reply split "अपोइंटमेंट" as "अपोइंटम\nेंट",
with the vowel sign starting the next segment. Segment texts already carry their own leading spaces,
so joining them with nothing between restores the words. */
function transcriptOf(reply: z.infer<typeof replySchema>): string {
  return reply.segments && reply.segments.length > 0 ? reply.segments.map((segment) => segment.text).join("") : reply.text;
}

function languageOf(reported: string | undefined, requested: AsrRequest["language"]): string {
  if (reported === undefined || reported === "" || reported === "auto") return requested === "auto" ? "unknown" : requested;
  return LANGUAGE_CODES[reported.toLowerCase()] ?? "other";
}

function failWith(code: AsrErrorCode): never {
  // The code only: never the audio, the reply, the transcript or a URL.
  console.error(`[asr] ${PROVIDER} failed: ${code}`);
  throw new AsrError(code);
}

/** Reads a response body with a running byte count, and stops the moment it passes `maxBytes`. */
export async function readCapped(res: Response, maxBytes: number, cutOff: () => void): Promise<Uint8Array> {
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    cutOff();
    return failWith("reply_too_large");
  }
  if (!res.body) return failWith("no_body");

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await reader.read();
    } catch {
      return failWith("body_read_failed");
    }
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      cutOff();
      return failWith("reply_too_large");
    }
    chunks.push(step.value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Decodes and checks a whole reply body. Exported for tests. */
export function parseReply(bytes: Uint8Array, requested: AsrRequest["language"]): { text: string; language: string } {
  let decoded: string;
  try {
    // fatal: any invalid sequence throws. ignoreBOM false (the default): a leading UTF-8 BOM is removed.
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return failWith("utf8_invalid");
  }

  let json: unknown;
  try {
    json = JSON.parse(decoded);
  } catch {
    return failWith("json_invalid");
  }

  const parsed = replySchema.safeParse(json);
  if (!parsed.success) return failWith("shape_invalid");

  const text = transcriptOf(parsed.data);
  // JSON.parse accepts "\uD800" escapes, which give a string that is not valid Unicode.
  if (LONE_SURROGATE.test(text) || text.includes("\uFFFD")) return failWith("text_malformed");

  return { text, language: languageOf(parsed.data.language, requested) };
}

export function createWhisperServerProvider(options: {
  /** Origin only, e.g. http://127.0.0.1:8090 (validated by config/env.ts). */
  baseUrl: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  maxReplyBytes?: number;
}): AsrProvider {
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => performance.now());
  const maxReplyBytes = options.maxReplyBytes ?? ASR_REPLY_MAX_BYTES;
  const inferenceUrl = new URL("/inference", options.baseUrl).toString();
  const healthUrl = new URL("/health", options.baseUrl).toString();

  async function transcribe(request: AsrRequest): Promise<AsrResult> {
    const started = now();
    const form = new FormData();
    // A fixed file name: whisper-server prints it, so nothing from the client is ever used.
    form.set("file", new Blob([new Uint8Array(request.wav)], { type: "audio/wav" }), "audio.wav");
    form.set("response_format", "verbose_json");
    form.set("language", request.language);
    form.set("translate", "false");
    form.set("temperature", "0.0");
    form.set("beam_size", "1");
    form.set("best_of", "1");
    form.set("no_language_probabilities", "true");

    // Used ONLY to cut off a reply that is too large. Nothing aborts a request while it waits or runs.
    const cutOff = new AbortController();
    let res: Response;
    try {
      res = await doFetch(inferenceUrl, {
        method: "POST",
        body: form,
        headers: { Accept: "application/json", "Accept-Encoding": "identity" },
        signal: cutOff.signal,
      });
    } catch {
      return failWith("unavailable");
    }

    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return failWith(res.status === 503 ? "unavailable" : `http_${res.status}`);
    }

    const bytes = await readCapped(res, maxReplyBytes, () => cutOff.abort());
    const { text, language } = parseReply(bytes, request.language);
    return { text, language, latencyMs: Math.max(0, Math.round(now() - started)) };
  }

  async function health(): Promise<boolean> {
    try {
      const res = await doFetch(healthUrl, { method: "GET", headers: { "Accept-Encoding": "identity" } });
      await res.body?.cancel().catch(() => undefined);
      return res.status === 200;
    } catch {
      return false;
    }
  }

  return { id: PROVIDER, transcribe, health };
}
