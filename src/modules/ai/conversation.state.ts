/* Plan 70c: the workflow state kept in ai_conversations.state, and the expiry rules.

The state is a structured summary, never text: handles (P1, D2, A3, S4), what each handle points to,
dates, times, the intent and the draft. There is no free-text field anywhere, so a typed message, a
name or a search term can't be kept between turns (the user is asked again instead). It is validated
with zod every time it is written and every time it is read. */
import { z } from "zod";
import { INTENTS, LANGUAGES } from "./assistant.envelope";
import { AnyHandle, ClockTime, IsoDate, REPLY_TEMPLATES, type ReplyTemplateKey } from "./reply-descriptor";

/* Plan 70: a conversation is deleted 24 hours after its last activity. */
export const CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000;
/* Plan 70: request metrics are kept 90 days. */
export const REQUEST_RETENTION_DAYS = 90;

export const SURFACES = ["staff", "doctor", "patient"] as const;
export type Surface = (typeof SURFACES)[number];

export const STEPS = ["idle", "gathering", "awaiting_choice", "draft_ready"] as const;
export type Step = (typeof STEPS)[number];

export function expiresAtFrom(now: Date): Date {
  return new Date(now.getTime() + CONVERSATION_TTL_MS);
}

/* Live means strictly before its expiry; the sweeper removes rows whose expiry has passed. */
export function isLive(expiresAt: Date, now: Date): boolean {
  return expiresAt.getTime() > now.getTime();
}

const Uuid = z.uuid();

/* What a handle stands for. IDs stay on the server: the model only ever sees the handle. */
const HandleTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("patient"), id: Uuid }).strict(),
  z.object({ type: z.literal("doctor"), id: Uuid }).strict(),
  z.object({ type: z.literal("appointment"), id: Uuid }).strict(),
  z.object({ type: z.literal("slot"), doctorId: Uuid, date: IsoDate, startTime: ClockTime }).strict(),
]);

const PREFIX_FOR_TYPE = { patient: "P", doctor: "D", appointment: "A", slot: "S" } as const;

const Entities = z
  .object({
    doctor: z.string().regex(/^D[1-9][0-9]{0,2}$/).optional(),
    patient: z.string().regex(/^P[1-9][0-9]{0,2}$/).optional(),
    appointment: z.string().regex(/^A[1-9][0-9]{0,2}$/).optional(),
    slot: z.string().regex(/^S[1-9][0-9]{0,2}$/).optional(),
    date: IsoDate.optional(),
    time: ClockTime.optional(),
    fromDate: IsoDate.optional(),
    toDate: IsoDate.optional(),
  })
  .strict();

const Draft = z
  .object({
    action: z.enum(["book", "reschedule", "cancel"]),
    doctor: z.string().regex(/^D[1-9][0-9]{0,2}$/),
    slot: z.string().regex(/^S[1-9][0-9]{0,2}$/).optional(),
    patient: z.string().regex(/^P[1-9][0-9]{0,2}$/).optional(),
    appointment: z.string().regex(/^A[1-9][0-9]{0,2}$/).optional(),
  })
  .strict();

const TEMPLATE_KEYS = Object.keys(REPLY_TEMPLATES) as [ReplyTemplateKey, ...ReplyTemplateKey[]];

/* One remembered turn: what was asked for and what the server answered with. No text. */
const Turn = z
  .object({
    intent: z.enum(INTENTS).optional(),
    template: z.enum(TEMPLATE_KEYS),
    handles: z.array(AnyHandle).max(10),
  })
  .strict();

export const ConversationState = z
  .object({
    handles: z.record(AnyHandle, HandleTarget).default({}),
    entities: Entities.default({}),
    draft: Draft.optional(),
    turns: z.array(Turn).max(6).default([]),
    /* Plan 95: set when the local model's path keeps this conversation. If the setting changes in between,
    the request is dropped instead of being finished by the other model. */
    path: z.literal("local").optional(),
  })
  .strict()
  .superRefine((state, ctx) => {
    if (Object.keys(state.handles).length > 40) ctx.addIssue({ code: "custom", message: "too many handles" });
    for (const [h, target] of Object.entries(state.handles)) {
      if (h[0] !== PREFIX_FOR_TYPE[target.type]) {
        ctx.addIssue({ code: "custom", path: ["handles", h], message: "handle prefix does not match its type" });
      }
    }
  });

export type ConversationStateValue = z.infer<typeof ConversationState>;

export const EMPTY_STATE: ConversationStateValue = { handles: {}, entities: {}, turns: [] };

export const ConversationMeta = z
  .object({
    language: z.enum(LANGUAGES),
    step: z.enum(STEPS),
    intent: z.enum(INTENTS).nullable(),
  })
  .strict();
