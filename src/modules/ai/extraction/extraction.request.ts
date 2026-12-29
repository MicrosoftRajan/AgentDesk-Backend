/* Plan 88: asks the local model to extract, once.

A bad reply isn't repaired with a second call, it is a failure: one message is sent at most once, to one provider. The caller sees an
LlmError with a code; no text is logged or put in an error.

What is sent: the prompt and the message. No names, records, history or IDs from the clinic. */
import { LlmError, type LlmProvider, type LlmResult } from "../../../services/llm/provider";
import { chooseMode } from "../../../services/llm/turn";
import { MESSAGE_MAX } from "../assistant.normalize";
import { isKindOfDoctor } from "./extraction.evidence";
import { EXTRACTION_PROMPT, EXTRACTION_PROMPT_VERSION } from "./extraction.prompt";
import { EXTRACTION, type RawExtraction } from "./extraction.schema";
import { validateExtraction, type ExtractionResult } from "./extraction.validate";

/* prompt: another prompt, for comparing versions (plan 90) or for patients (plan 98). Missing: the front desk's. */
/* intentLast (plan 100, evaluation only): the model copies the words first and names the action after that. */
export type ExtractionOptions = { signal: AbortSignal; maxTokens: number; temperature: number; prompt?: string; intentLast?: boolean };
/* Safe to count and store: never a word of the message or the reply. */
export type ExtractionMeta = { provider: string; model: string; promptVersion: string; latencyMs: number; inputTokens: number | null; outputTokens: number | null };

/* llama-server writes the keys in the schema's order, so the order decides what the model has already written. */
const { intent, ...rest } = EXTRACTION.json.properties as Record<string, unknown>;
const INTENT_LAST = { ...EXTRACTION, json: { ...EXTRACTION.json, properties: { ...rest, intent }, required: [...Object.keys(rest), "intent"] } };

/* One call. The JSON that came back is NOT checked yet. */
export async function requestExtraction(provider: LlmProvider, transcript: string, options: ExtractionOptions): Promise<LlmResult & { turn: { kind: "json" } }> {
  if (transcript.length > MESSAGE_MAX) throw new LlmError("input_too_long");
  const { prompt, intentLast, ...call } = options;
  const { mode, system } = chooseMode(provider, intentLast ? INTENT_LAST : EXTRACTION, prompt ?? EXTRACTION_PROMPT);
  const result = await provider.complete({ system, messages: [{ role: "user", content: transcript }], mode, ...call });
  const { turn } = result;
  if (turn.kind !== "json") throw new LlmError("bad_output");
  return { ...result, turn };
}

/* Plan 100: "a cardiologist" given as the doctor's name is a kind of doctor. In the right field, only the
doctors of that kind are offered. A name next to it stays a name. */
export const kindInPlace = (raw: RawExtraction): RawExtraction =>
  raw.doctorName !== null && raw.specialization === null && isKindOfDoctor(raw.doctorName) ? { ...raw, doctorName: null, specialization: raw.doctorName } : raw;

/* One call, then the strict schema. The quotes themselves aren't checked against the message yet. */
export async function askForQuotes(provider: LlmProvider, transcript: string, options: ExtractionOptions, promptVersion: string): Promise<{ raw: RawExtraction; meta: ExtractionMeta }> {
  const reply = await requestExtraction(provider, transcript, options);
  const parsed = EXTRACTION.zod.safeParse(reply.turn.value);
  if (!parsed.success) throw new LlmError("bad_output");
  return {
    raw: kindInPlace(parsed.data),
    meta: {
      provider: reply.provider,
      model: reply.model,
      promptVersion,
      latencyMs: reply.latencyMs,
      inputTokens: reply.usage?.inputTokens ?? null,
      outputTokens: reply.usage?.outputTokens ?? null,
    },
  };
}

/* The front desk: one call, then the contract. "valid" still isn't permission to act. raw is what the model
said, unchecked: plan 91 uses it only to look up names for read-only questions, after checkName. */
export async function extract(provider: LlmProvider, transcript: string, today: string, options: ExtractionOptions): Promise<{ result: ExtractionResult; raw: RawExtraction; meta: ExtractionMeta }> {
  const { raw, meta } = await askForQuotes(provider, transcript, options, EXTRACTION_PROMPT_VERSION);
  return { result: validateExtraction(raw, transcript, today), raw, meta };
}
