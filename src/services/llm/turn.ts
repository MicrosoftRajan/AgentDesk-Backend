/* Plan 70b: ask a provider for one JSON "decision envelope" and validate it.

The envelope (modules/ai/assistant.envelope.ts) is the primary contract with the model (docs/09 §5,
as adjusted in plan 70b): one validated JSON shape that works the same on Cohere (which can't combine
tools with a response schema) and on every Hugging Face provider.

- Mode: json_schema when the provider supports it, otherwise json_object with the schema written into
  the system prompt. A provider with neither is refused (unsupported_mode).
- Validation: zod. On a schema mismatch or unreadable JSON, exactly one repair call is made. The repair
  message names the failing paths only; it never repeats the earlier reply. A second failure is
  bad_output. */
import type { ZodType } from "zod";
import { LlmError, isLlmError, type JsonSchema, type LlmMessage, type LlmMode, type LlmProvider, type LlmResult } from "./provider";

export type EnvelopeRequest = {
  system: string;
  messages: LlmMessage[];
  maxTokens: number;
  temperature: number;
  signal: AbortSignal;
};

export type EnvelopeSchema<T> = { name: string; zod: ZodType<T>; json: JsonSchema; strict?: boolean };

export type EnvelopeOutcome<T> = { value: T; results: LlmResult[]; repaired: boolean };

const MAX_ISSUES_IN_REPAIR = 8;

export function chooseMode(provider: LlmProvider, schema: EnvelopeSchema<unknown>, system: string): { mode: LlmMode; system: string } {
  if (provider.caps.jsonSchema) {
    return { mode: { kind: "json_schema", name: schema.name, schema: schema.json, strict: schema.strict }, system };
  }
  if (provider.caps.jsonObject) {
    return {
      mode: { kind: "json_object" },
      system: `${system}\n\nReply with exactly one JSON object that matches this JSON Schema, and nothing else:\n${JSON.stringify(schema.json)}`,
    };
  }
  throw new LlmError("unsupported_mode");
}

/* "entities.dateHint: invalid_type; next.name: invalid_value". Paths and codes only, no values. */
export function describeIssues(issues: ReadonlyArray<{ path: PropertyKey[]; code: string }>): string {
  return issues
    .slice(0, MAX_ISSUES_IN_REPAIR)
    .map((i) => `${i.path.length ? i.path.map(String).join(".") : "(root)"}: ${i.code}`)
    .join("; ");
}

export async function requestEnvelope<T>(provider: LlmProvider, req: EnvelopeRequest, schema: EnvelopeSchema<T>): Promise<EnvelopeOutcome<T>> {
  const { mode, system } = chooseMode(provider, schema, req.system);
  const results: LlmResult[] = [];

  const ask = async (messages: LlmMessage[]): Promise<{ ok: true; value: T } | { ok: false; problem: string }> => {
    let result: LlmResult;
    try {
      result = await provider.complete({ system, messages, mode, maxTokens: req.maxTokens, temperature: req.temperature, signal: req.signal });
    } catch (error) {
      if (isLlmError(error) && error.code === "bad_json") return { ok: false, problem: "the reply was not valid JSON" };
      throw error;
    }
    results.push(result);
    if (result.turn.kind !== "json") return { ok: false, problem: "the reply was not a JSON object" };
    const parsed = schema.zod.safeParse(result.turn.value);
    if (parsed.success) return { ok: true, value: parsed.data };
    return { ok: false, problem: describeIssues(parsed.error.issues) };
  };

  const first = await ask(req.messages);
  if (first.ok) return { value: first.value, results, repaired: false };

  const repair: LlmMessage = {
    role: "user",
    content: `Your previous reply did not match the required JSON schema (${first.problem}). Reply again with one corrected JSON object only.`,
  };
  const second = await ask([...req.messages, repair]);
  if (second.ok) return { value: second.value, results, repaired: true };
  console.error("[llm] envelope failed: bad_output");
  throw new LlmError("bad_output");
}
