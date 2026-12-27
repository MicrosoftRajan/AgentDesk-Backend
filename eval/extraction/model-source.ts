/* Plan 88: lets the eval score any provider. It has no command-line option yet, so nothing starts a real
model by accident; plan 2.7 adds that.

ask is requestExtraction (src/modules/ai/extraction/extraction.request.ts) with its provider and options
filled in. It is passed in, so the eval itself still imports no provider, setting or key. */
import type { LlmResult } from "../../src/services/llm/provider";
import type { ReplySource } from "./sources";

export type Ask = (transcript: string) => Promise<Pick<LlmResult, "turn" | "usage" | "latencyMs">>;

/* The reply was there but couldn't be read. Its text never leaves the adapter, so a mark stands in. */
const UNREADABLE = "(unreadable)";
/* Failures that say something about the model. Any other one (server down, busy, still loading, wrong
address or setting) stops the run: it must never look like a bad model. */
const MODEL_FAILURE: Record<string, string | null> = { bad_json: UNREADABLE, bad_output: UNREADABLE, truncated: UNREADABLE, reply_too_large: UNREADABLE, empty_reply: null, timeout: null };

export function fromModel(name: string, ask: Ask): ReplySource {
  return {
    name,
    kind: "model",
    async reply(c) {
      const started = Date.now();
      try {
        const { turn, usage, latencyMs } = await ask(c.transcript);
        return { attempts: [turn.kind === "json" ? JSON.stringify(turn.value) : UNREADABLE], timing: { latencyMs, outputTokens: usage?.outputTokens ?? null } };
      } catch (error) {
        const code = String((error as { code?: unknown } | null)?.code ?? "unknown");
        if (Object.hasOwn(MODEL_FAILURE, code)) {
          /* Failures keep their duration, or a model that times out would look fast. */
          return { attempts: [MODEL_FAILURE[code]!], timing: { latencyMs: Date.now() - started, outputTokens: null } };
        }
        throw new Error(`the run stopped at ${c.id}: ${code}`);
      }
    },
  };
}
