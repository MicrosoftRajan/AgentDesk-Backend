/* Plan 99: one request to the local model, one JSON reply, no repair and no other provider. */
import type { ZodType } from "zod";
import { LlmError, type JsonSchema, type LlmProvider } from "../../../services/llm/provider";
import { chooseMode } from "../../../services/llm/turn";

export type DoctorLocal = { provider: LlmProvider; maxTokens: number; temperature: number };

export async function askLocal<T>(local: DoctorLocal, request: { system: string; user: string; name: string; json: JsonSchema; zod: ZodType<T> }): Promise<T> {
  const { mode, system } = chooseMode(local.provider, { name: request.name, zod: request.zod, json: request.json, strict: true }, request.system);
  const result = await local.provider.complete({
    system, messages: [{ role: "user", content: request.user }], mode, maxTokens: local.maxTokens, temperature: local.temperature,
    signal: new AbortController().signal, // the deadline is the provider's (withResilience)
  });
  if (result.turn.kind !== "json") throw new LlmError("bad_output");
  const parsed = request.zod.safeParse(result.turn.value);
  if (!parsed.success) throw new LlmError("bad_output");
  return parsed.data;
}
