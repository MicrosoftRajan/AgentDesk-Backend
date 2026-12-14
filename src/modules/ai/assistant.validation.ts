/* Plan 70d: request shapes for /api/v1/ai (docs/09 §16). Validated before any handler runs. */
import { z } from "zod";
import { uuid } from "../../common/schemas";
import { LANGUAGES } from "./assistant.envelope";
import { MESSAGE_MAX } from "./assistant.normalize";
import { SURFACES } from "./conversation.state";
import { AnyHandle } from "./reply-descriptor";

export const conversationParams = z.strictObject({ id: uuid });

export const createConversationBody = z.strictObject({
  surface: z.enum(SURFACES),
  language: z.enum(LANGUAGES).optional(),
});

/* Typed text: 1–500 characters after trimming, no control characters other than line breaks and tabs. */
const messageText = z
  .string()
  .trim()
  .min(1)
  .max(MESSAGE_MAX)
  .regex(/^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+$/);

/* Plan 70g: after the patient's Confirm, the appointment the appointment API returned. */
export const committedBody = z.strictObject({
  version: z.number().int().min(0),
  appointmentId: uuid,
});

export const messageBody = z
  .strictObject({
    clientMessageId: uuid,
    version: z.number().int().min(0),
    text: messageText.optional(),
    choice: z.strictObject({ handle: AnyHandle }).optional(),
  })
  .refine((b) => (b.text === undefined) !== (b.choice === undefined), { message: "Send exactly one of text or choice" });
