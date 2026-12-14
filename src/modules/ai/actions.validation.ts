/* Plan 70d-2: request shapes for /api/v1/ai/actions. Every body is strict: unknown fields are a 400. */
import { z } from "zod";
import { pagination, uuid } from "../../common/schemas";

export const actionParams = z.strictObject({ id: uuid });

/* Free text from staff. Never logged; no control characters. */
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u, { message: "Text cannot contain control characters" });

export const createActionBody = z.strictObject({
  /* The draft token from a draft reply. Checked by signature, never stored (only its sha256). */
  draftToken: z.string().min(10).max(300),
  /* A booking's visit reason, saved on the appointment when the card is approved. */
  reason: text(200).optional(),
});
export type CreateActionBody = z.infer<typeof createActionBody>;

export const listActionsQuery = z.strictObject({
  ...pagination,
  status: z.enum(["pending", "approved", "rejected", "expired"]).optional(),
});
export type ListActionsQuery = z.infer<typeof listActionsQuery>;

export const emptyBody = z.strictObject({});
export const rejectBody = z.strictObject({ note: text(500).optional() });
export type RejectBody = z.infer<typeof rejectBody>;
