/* Plan 39e: Cohere chat (v2) for the read-only patient summary. Server only.

- No tools are sent: this job can only write text, never call book/reschedule/cancel.
- The key stays here; it is never logged or returned. Logs carry an error code only, never the
  prompt, the reply or any patient data.
- Plain fetch, so no new library. Tests use a fake Summarizer instead. */

export const COHERE_CHAT_URL = "https://api.cohere.com/v2/chat";
export const DEFAULT_COHERE_MODEL = "command-a-03-2025";
export const COHERE_TIMEOUT_MS = 20_000;

export type SummaryPrompt = { system: string; user: string };

export interface Summarizer {
  readonly model: string;
  /* Returns the model's raw text reply. Throws SummarizerError on any failure. */
  summarize(prompt: SummaryPrompt): Promise<string>;
}

export class SummarizerError extends Error {
  constructor(readonly code: string) {
    super(`Summarizer failed: ${code}`);
    this.name = "SummarizerError";
  }
}

type FetchLike = typeof fetch;

export function createCohereSummarizer(options: {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}): Summarizer {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? COHERE_TIMEOUT_MS;

  const fail = (code: string): never => {
    console.error(`[ai-summary] cohere request failed: ${code}`);
    throw new SummarizerError(code);
  };

  return {
    model: options.model,
    async summarize(prompt) {
      let res: Response;
      try {
        res = await doFetch(COHERE_CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            model: options.model,
            messages: [
              { role: "system", content: prompt.system },
              { role: "user", content: prompt.user },
            ],
            response_format: { type: "json_object" },
            temperature: 0,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const name = (error as Error).name;
        return fail(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
      }
      if (!res.ok) return fail(`http_${res.status}`);

      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return fail("bad_json");
      }
      const content = (body as { message?: { content?: Array<{ type?: string; text?: unknown }> } }).message?.content;
      const text = Array.isArray(content)
        ? content
            .filter((c) => c?.type === "text" && typeof c.text === "string")
            .map((c) => c.text as string)
            .join("")
        : "";
      if (!text.trim()) return fail("empty_reply");
      return text;
    },
  };
}
