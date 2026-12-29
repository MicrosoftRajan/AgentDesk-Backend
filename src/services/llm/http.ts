/* Plans 70b and 100: how an adapter turns a failed call into a code. Logs `[llm] <provider> failed: <code>` and
nothing else. */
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
