/* Plan 70b: the one HTTP call every LLM adapter makes.

POSTs JSON and returns the parsed body, or throws LlmError with a code. It never reads an error
response body (so nothing a provider echoes back can reach a log) and logs only
`[llm] <provider> failed: <code>`. */
import { LlmError, type LlmErrorCode } from "./provider";

export type FetchLike = typeof fetch;

export function failWith(provider: string, code: LlmErrorCode): never {
  console.error(`[llm] ${provider} failed: ${code}`);
  throw new LlmError(code);
}

/* Maps an abort to a code: our deadline (TimeoutError) is "timeout"; a caller's cancel is "aborted". */
export function abortCode(error: unknown, signal: AbortSignal): LlmErrorCode | undefined {
  const name = (error as Error | undefined)?.name;
  if (name === "TimeoutError") return "timeout";
  if (name === "AbortError" || signal.aborted) {
    const reason = signal.reason as Error | undefined;
    return reason?.name === "TimeoutError" ? "timeout" : "aborted";
  }
  return undefined;
}

export async function postJson(options: {
  provider: string;
  url: string;
  token: string;
  body: unknown;
  signal: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<unknown> {
  const doFetch = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(options.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    return failWith(options.provider, abortCode(error, options.signal) ?? "network");
  }
  if (res.status === 429) return failWith(options.provider, "rate_limited");
  if (!res.ok) return failWith(options.provider, `http_${res.status}`);
  try {
    return await res.json();
  } catch (error) {
    return failWith(options.provider, abortCode(error, options.signal) ?? "bad_json");
  }
}

/* Parses a JSON reply that may be wrapped in a ```json fence. Returns undefined when it isn't JSON. */
export function parseJsonText(text: string): unknown {
  const unfenced = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(unfenced);
  } catch {
    return undefined;
  }
}

/* Tool-call arguments arrive as a JSON string (Cohere and OpenAI-compatible APIs) or, from some
providers, an object. Returns undefined when they can't be read. */
export function parseArguments(raw: unknown): unknown {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return undefined;
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
