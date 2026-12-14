/* Plan 70b: the decision envelope, the one JSON shape the model returns each round (docs/09 §5–§7).

It has no free-text field: the model can't write a sentence a user would read, so it can't claim that
anything was booked, moved or cancelled. The server picks every user-facing word from templates.

next:
- tool          call one tool (by name, with handle-based args); the server checks the role allow-list,
                validates the args and resolves the handles before anything runs;
- clarify       ask the user for the listed missing fields;
- answer        the last tool results already answer the request; the server presents them;
- out_of_scope  not something this assistant (or this role) can do, including medical advice. */
import { z } from "zod";
import type { JsonSchema } from "../../services/llm/provider";
import { TOOL_NAMES } from "./tools/specs";

export const INTENTS = [
  "BOOK_APPOINTMENT",
  "RESCHEDULE_APPOINTMENT",
  "CANCEL_APPOINTMENT",
  "FIND_DOCTOR",
  "CHECK_AVAILABILITY",
  "LIST_APPOINTMENTS",
  "DAY_SUMMARY",
  "OUT_OF_SCOPE",
] as const;
export type Intent = (typeof INTENTS)[number];

export const LANGUAGES = ["en", "hi", "hinglish"] as const;
export type Language = (typeof LANGUAGES)[number];

export const MISSING_FIELDS = ["patient", "doctor", "specialization", "date", "time", "appointment"] as const;
export type MissingField = (typeof MISSING_FIELDS)[number];

const phrase = z.string().trim().min(1).max(100);

export const entitiesSchema = z.strictObject({
  patientName: phrase.optional(),
  doctorName: phrase.optional(),
  specialization: phrase.optional(),
  dateHint: phrase.optional(),
  timeHint: phrase.optional(),
  appointmentRef: phrase.optional(),
});
export type Entities = z.infer<typeof entitiesSchema>;
export const ENTITY_KEYS = Object.keys(entitiesSchema.shape) as Array<keyof Entities>;

export const nextSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("tool"), name: z.enum(TOOL_NAMES), args: z.record(z.string(), z.unknown()) }),
  z.strictObject({ type: z.literal("clarify"), missing: z.array(z.enum(MISSING_FIELDS)).min(1).max(MISSING_FIELDS.length) }),
  z.strictObject({ type: z.literal("answer") }),
  z.strictObject({ type: z.literal("out_of_scope") }),
]);
export type NextStep = z.infer<typeof nextSchema>;

export const envelopeSchema = z.strictObject({
  intent: z.enum(INTENTS),
  language: z.enum(LANGUAGES),
  entities: entitiesSchema,
  next: nextSchema,
});
export type Envelope = z.infer<typeof envelopeSchema>;

export const ENVELOPE_NAME = "agentdesk_decision";

export const ENVELOPE_JSON_SCHEMA: JsonSchema = (() => {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(envelopeSchema) as JsonSchema;
  return schema;
})();

export const ENVELOPE = { name: ENVELOPE_NAME, zod: envelopeSchema, json: ENVELOPE_JSON_SCHEMA } as const;
