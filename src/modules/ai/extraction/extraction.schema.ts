/* Plan 84: what a model may return when it only extracts. Not used in production yet (plan 84 §I).

The model picks an intent and copies words from the transcript. It never converts a date, never sees
or returns a record handle or ID, and has no field for a sentence, a reason or a confidence score.
Every quote is untrusted until extraction.validate.ts has found it in the transcript.

Flat, with every key required and null for "not said": the easiest shape for a small model, and no
oneOf, which Cohere's schema mode rejects. Ask for it with requestEnvelope (services/llm/turn.ts),
which already does the JSON reading, the zod check and the single repair call. */
import { z } from "zod";
import type { JsonSchema } from "../../../services/llm/provider";
import type { EnvelopeSchema } from "../../../services/llm/turn";
import { INTENTS, LANGUAGES } from "../assistant.envelope";

const quote = (what: string) => z.string().max(100).nullable().describe(`${what}, copied exactly from the message; null if not said`);

export const extractionSchema = z.strictObject({
  intent: z.enum([...INTENTS, "UNCLEAR"]),
  language: z.enum(LANGUAGES),
  patientName: quote("The patient's name"),
  doctorName: quote("The doctor's name"),
  specialization: quote("The kind of doctor"),
  originalDate: quote("The date of the visit that already exists"),
  originalTime: quote("The time of the visit that already exists"),
  newDate: quote("The date the person wants to come"),
  newTime: quote("The time the person wants to come"),
});
export type RawExtraction = z.infer<typeof extractionSchema>;

const { $schema: _ignored, ...json } = z.toJSONSchema(extractionSchema) as JsonSchema;
export const EXTRACTION: EnvelopeSchema<RawExtraction> = { name: "agentdesk_extraction", zod: extractionSchema, json };
