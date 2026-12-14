/* Plan 70c §3a: what ai_conversations.last_reply may hold.

A reply descriptor is the minimum the server needs to render the same reply again from its templates
when a duplicate message arrives: a template key, the language, and arguments that can only be
handles (P1, D2, A3, S4), dates, times, small integers or fixed error codes. It never holds rendered
text, names, phone numbers, emails, notes, database IDs, the draft token or model output.

This zod schema is the application-level check. The database enforces the same rules on its own
(sql/011: ai_reply_descriptor_ok() and a composite (template, kind) foreign key into
ai_reply_templates), and a unit test keeps the three lists below equal to the ones in sql/011. */
import { z } from "zod";

export const REPLY_KINDS = ["answer", "question", "draft", "refused", "error"] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];

export const REPLY_LANGUAGES = ["en", "hi", "hinglish"] as const;

/* The closed template registry. A key is "<kind>.<name>"; sql/011 seeds ai_reply_templates with
exactly these pairs. Adding a key needs a migration as well as this change. */
export const REPLY_TEMPLATES = {
  "answer.help": "answer",
  "answer.doctors": "answer",
  "answer.slots": "answer",
  "answer.appointments": "answer",
  "answer.day_summary": "answer",
  "answer.committed": "answer",
  "question.which_patient": "question",
  "question.which_doctor": "question",
  "question.which_date": "question",
  "question.which_slot": "question",
  "question.which_appointment": "question",
  "question.rephrase": "question",
  "draft.book": "draft",
  "draft.reschedule": "draft",
  "draft.cancel": "draft",
  "refused.out_of_scope": "refused",
  "refused.medical": "refused",
  "refused.not_allowed": "refused",
  "error.ai_unavailable": "error",
  "error.tool_failed": "error",
  "error.rate_limited": "error",
} as const satisfies Record<string, ReplyKind>;
export type ReplyTemplateKey = keyof typeof REPLY_TEMPLATES;
const TEMPLATE_KEYS = Object.keys(REPLY_TEMPLATES) as [ReplyTemplateKey, ...ReplyTemplateKey[]];

export const REPLY_ERROR_CODES = [
  "ai_unavailable",
  "rate_limited",
  "tool_failed",
  "conversation_stale",
  "draft_invalid",
  "slot_not_available",
  "not_allowed",
] as const;

/* Every argument name and its one type. */
export const REPLY_ARG_KEYS = {
  doctor: "handle:D",
  newDoctor: "handle:D",
  patient: "handle:P",
  appointment: "handle:A",
  slot: "handle:S",
  date: "date",
  fromDate: "date",
  toDate: "date",
  newDate: "date",
  time: "time",
  newTime: "time",
  count: "int",
  minutes: "int",
  errorCode: "error_code",
} as const;

const handle = (prefix: "P" | "D" | "A" | "S") => z.string().regex(new RegExp(`^${prefix}[1-9][0-9]{0,2}$`));
export const AnyHandle = z.string().regex(/^[PDAS][1-9][0-9]{0,2}$/);
export const IsoDate = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
export const ClockTime = z.string().regex(/^[0-9]{2}:[0-9]{2}$/);

const SmallInt = z.number().int().min(0).max(999);

/* One schema per argument name, following REPLY_ARG_KEYS (a unit test checks every name and type). */
const ReplyArgsShape = {
  doctor: handle("D").optional(),
  newDoctor: handle("D").optional(),
  patient: handle("P").optional(),
  appointment: handle("A").optional(),
  slot: handle("S").optional(),
  date: IsoDate.optional(),
  fromDate: IsoDate.optional(),
  toDate: IsoDate.optional(),
  newDate: IsoDate.optional(),
  time: ClockTime.optional(),
  newTime: ClockTime.optional(),
  count: SmallInt.optional(),
  minutes: SmallInt.optional(),
  errorCode: z.enum(REPLY_ERROR_CODES).optional(),
} satisfies Record<keyof typeof REPLY_ARG_KEYS, z.ZodType>;

const ReplyArgs = z
  .object(ReplyArgsShape)
  .strict()
  .refine((args) => Object.keys(args).length <= 8, "at most 8 arguments");

const ReplyDraft = z
  .object({
    action: z.enum(["book", "reschedule", "cancel"]),
    doctor: handle("D"),
    slot: handle("S").optional(),
    patient: handle("P").optional(),
    appointment: handle("A").optional(),
  })
  .strict();

/* Far below the database's 2 KB limit on the stored jsonb. */
const MAX_SERIALIZED_BYTES = 1024;

export const ReplyDescriptorV1 = z
  .object({
    v: z.literal(1),
    kind: z.enum(REPLY_KINDS),
    template: z.enum(TEMPLATE_KEYS),
    language: z.enum(REPLY_LANGUAGES),
    args: ReplyArgs.optional(),
    choices: z.array(AnyHandle).max(10).optional(),
    draft: ReplyDraft.optional(),
  })
  .strict()
  .superRefine((reply, ctx) => {
    if (REPLY_TEMPLATES[reply.template] !== reply.kind) {
      ctx.addIssue({ code: "custom", path: ["kind"], message: "kind does not match the template's registered kind" });
    }
    if ((reply.draft !== undefined) !== (reply.kind === "draft")) {
      ctx.addIssue({ code: "custom", path: ["draft"], message: "draft is present if and only if kind is draft" });
    }
    if (Buffer.byteLength(JSON.stringify(reply)) > MAX_SERIALIZED_BYTES) {
      ctx.addIssue({ code: "custom", message: "reply descriptor is too large" });
    }
  });

export type ReplyDescriptor = z.infer<typeof ReplyDescriptorV1>;

/* The only way a reply descriptor reaches the database: parse, then store the parsed copy. Throws on
anything that isn't a valid descriptor, before any database call. */
export function serializeReplyDescriptor(value: unknown): ReplyDescriptor {
  return ReplyDescriptorV1.parse(value);
}

/* Reading back: an invalid stored value counts as no stored reply. */
export function readReplyDescriptor(value: unknown): ReplyDescriptor | null {
  if (value === null || value === undefined) return null;
  const parsed = ReplyDescriptorV1.safeParse(value);
  return parsed.success ? parsed.data : null;
}
