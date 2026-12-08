import { z } from "zod";
import { idParams, isoDate, pagination, uuid } from "../../common/schemas";
import { appointmentStatus } from "../../models/enums";
import { daysBetween } from "../../utils/clinic-time";
import { clinicWindowDate } from "../doctors/doctors.validation";

export { idParams };

export const MAX_RANGE_DAYS = 366;

/* Wall-clock start of a slot in the clinic's time zone, "HH:MM" (24 h). */
const startTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "Use HH:MM (24-hour)" });

/* Free text from the patient. Kept out of logs and history; no control characters. */
const reason = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\p{Cc}]+$/u, { message: "Reason cannot contain control characters" });

/* Booking and rescheduling share the availability route's window: clinic today … today + 90 days.
Built per app so the clock and time zone can be injected. Every body is strict, so status,
bookedBy, endTime and any other field are rejected. */
export function bookingSchemas(clock: () => Date, timeZone: string) {
  const date = clinicWindowDate(clock, timeZone);
  const base = { doctorId: uuid, date, startTime, reason: reason.optional() };
  return {
    /* A patient books for themselves: the patient comes from the token, never the body. */
    patientBook: z.strictObject(base),
    /* The front desk books for any patient. */
    staffBook: z.strictObject({ ...base, patientId: uuid }),
    reschedule: z.strictObject({ date, startTime }),
  };
}

export const cancelBody = z.strictObject({});

/* Plan 39a: the doctor's visit-status change. Only these three targets; anything else is a 400. */
export const visitStatusBody = z.strictObject({ status: z.enum(["in_consultation", "completed", "no_show"]) });
export type VisitStatusBody = z.infer<typeof visitStatusBody>;

export type BookBody = { doctorId: string; date: string; startTime: string; reason?: string; patientId?: string };
export type RescheduleBody = { date: string; startTime: string };

/* `from` ≤ `to`, and the range at most MAX_RANGE_DAYS long. */
function checkRange(q: { from?: string; to?: string }, ctx: z.RefinementCtx) {
  if (!q.from || !q.to) return;
  const span = daysBetween(q.from, q.to);
  if (span < 0) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "`to` is before `from`" });
  } else if (span > MAX_RANGE_DAYS) {
    ctx.addIssue({ code: "custom", path: ["to"], message: `Range is longer than ${MAX_RANGE_DAYS} days` });
  }
}

const listFilters = {
  ...pagination,
  status: z.enum(appointmentStatus.enumValues).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  order: z.enum(["asc", "desc"]).default("asc"),
};

/* Staff list. A doctor's doctorId filter can only narrow their own list, never widen it. */
export const listAppointmentsQuery = z
  .strictObject({ ...listFilters, doctorId: uuid.optional(), patientId: uuid.optional() })
  .superRefine(checkRange);
export type ListAppointmentsQuery = z.infer<typeof listAppointmentsQuery>;

/* A patient's own list: no doctorId or patientId, so it cannot name anyone else. */
export const mineQuery = z.strictObject(listFilters).superRefine(checkRange);
export type MineQuery = z.infer<typeof mineQuery>;
