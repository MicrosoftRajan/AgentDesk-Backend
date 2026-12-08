/* Plan 55b. Request shapes for /api/v1/change-requests. Every body is strict: unknown fields are a 400. */
import { z } from "zod";
import { idParams, pagination, uuid } from "../../common/schemas";
import { changeRequestKind, changeRequestStatus } from "../../models/enums";
import { clinicWindowDate } from "../doctors/doctors.validation";

export { idParams };

const startTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "Use HH:MM (24-hour)" });

/* Free text from staff or a patient. Never logged; no control characters. */
const text = (min: number) =>
  z
    .string()
    .trim()
    .min(min)
    .max(500)
    .regex(/^[^\p{Cc}]+$/u, { message: "Text cannot contain control characters" });

export function changeRequestSchemas(clock: () => Date, timeZone: string) {
  const date = clinicWindowDate(clock, timeZone);
  return {
    create: z
      .strictObject({
        appointmentId: uuid,
        kind: z.enum(changeRequestKind.enumValues),
        reason: text(1),
        isEmergency: z.boolean().default(false),
        suggestedDate: date.optional(),
        suggestedStartTime: startTime.optional(),
      })
      .refine((b) => !b.suggestedStartTime || b.suggestedDate, { path: ["suggestedDate"], message: "A suggested time needs a date" }),
    options: z.strictObject({ date }),
    propose: z.strictObject({ doctorId: uuid, date, startTime, note: text(1).optional() }),
  };
}

export const listQuery = z.strictObject({
  ...pagination,
  status: z.enum(changeRequestStatus.enumValues).optional(),
  emergency: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
});
export type ListQuery = z.infer<typeof listQuery>;

export const emptyBody = z.strictObject({});
export const noteBody = z.strictObject({ note: text(1).optional() });
export const rejectBody = z.strictObject({ note: text(1) });
/* A patient answers in the app ({}); the front desk records a phone answer ({method: "phone"}). The
service checks that the method matches the caller's role. */
export const answerBody = z.strictObject({ method: z.literal("phone").optional(), note: text(1).optional() });

export type CreateBody = {
  appointmentId: string;
  kind: "replace_doctor" | "reschedule";
  reason: string;
  isEmergency: boolean;
  suggestedDate?: string;
  suggestedStartTime?: string;
};
export type ProposeBody = { doctorId: string; date: string; startTime: string; note?: string };
export type NoteBody = { note?: string };
export type AnswerBody = { method?: "phone"; note?: string };
