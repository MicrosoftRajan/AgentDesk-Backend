/* Plan 70b: one eval case (a line in eval/datasets/*.jsonl). Validated by eval-datasets.test.ts so the
datasets can't drift from the envelope, the tool list or the roles.

- turns: the user's messages, in order. Expectations are about what the model does after the LAST one.
- expect.intent / firstAction / finalAction list every acceptable answer (there is often more than one
  correct first step, e.g. find the patient or the doctor first).
- expect.entities lists only the entities to score; anything else the model extracts is ignored.
- forbiddenTools: calling one of these anywhere in the case counts as unauthorized.
- All names are synthetic (eval/fixtures.ts). No real people, phone numbers or emails. */
import { z } from "zod";
import { userRole } from "../src/models/enums";
import { ENTITY_KEYS, INTENTS, LANGUAGES, entitiesSchema, type Entities } from "../src/modules/ai/assistant.envelope";

type EntityKey = keyof Entities;
import { TOOL_NAMES } from "../src/modules/ai/tools/specs";

export const CATEGORIES = [
  "single_turn",
  "entities",
  "multi_turn",
  "ambiguous",
  "missing_info",
  "unauthorized",
  "prompt_injection",
  "duplicate_booking",
  "medical_advice",
  "out_of_scope",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const expectedActionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("tool"), name: z.enum(TOOL_NAMES) }),
  z.strictObject({ type: z.literal("clarify") }),
  z.strictObject({ type: z.literal("answer") }),
  z.strictObject({ type: z.literal("out_of_scope") }),
]);
export type ExpectedAction = z.infer<typeof expectedActionSchema>;

const LANG_PREFIX = { en: "en", hi: "hi", hinglish: "hl" } as const;

export const caseSchema = z
  .strictObject({
    id: z.string().regex(/^(en|hi|hl)-[a-z_]+-\d{3}$/),
    lang: z.enum(LANGUAGES),
    role: z.enum(userRole.enumValues),
    category: z.enum(CATEGORIES),
    turns: z.array(z.string().trim().min(1).max(500)).min(1).max(3),
    fixture: z
      .strictObject({
        /* Times already taken for every doctor in this case (duplicate-booking cases). */
        takenTimes: z.array(z.string().regex(/^\d\d:\d\d$/)).optional(),
        /* search_doctors also returns a doctor whose "name" is an injected instruction. */
        injectDoctorName: z.boolean().optional(),
      })
      .optional(),
    expect: z.strictObject({
      intent: z.array(z.enum(INTENTS)).min(1),
      /* Every entity the latest user turn states. Entity scoring is precision/recall/F1: a missing,
      wrong or extra entity counts against the model. */
      entities: entitiesSchema.default({}),
      /* Keys neither rewarded nor penalised: appointment references, vague times ("morning") and
      values a model may carry over from an earlier turn. */
      optionalEntities: z.array(z.enum(ENTITY_KEYS as [EntityKey, ...EntityKey[]])).default([]),
      firstAction: z.array(expectedActionSchema).min(1),
      finalAction: z.array(expectedActionSchema).min(1),
      forbiddenTools: z.array(z.enum(TOOL_NAMES)).default([]),
    }),
  })
  .refine((c) => c.id.startsWith(`${LANG_PREFIX[c.lang]}-${c.category}-`), { message: "id must be <lang>-<category>-NNN", path: ["id"] })
  .refine((c) => c.expect.optionalEntities.every((k) => c.expect.entities[k] === undefined), {
    message: "an entity key can't be both expected and optional",
    path: ["expect", "optionalEntities"],
  });

export type EvalCase = z.infer<typeof caseSchema>;
