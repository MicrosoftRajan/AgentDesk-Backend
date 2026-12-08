import { z } from "zod";
import { idParams, isoDate, pagination } from "../../common/schemas";
import { addDays, clinicNow } from "../../utils/clinic-time";

export { idParams };

export const MAX_DAYS_AHEAD = 90;

/* Sorting is a fixed list mapped to columns in the repository; no raw column names reach SQL. */
export const DOCTOR_SORTS = ["name", "fee", "experience"] as const;
export type DoctorSort = (typeof DOCTOR_SORTS)[number];

/* /doctors/me takes no input at all: any query key (such as a doctor ID) is rejected. */
export const meQuery = z.strictObject({});

export const listDoctorsQuery = z.strictObject({
  ...pagination,
  specialization: z.string().trim().min(1).max(100).optional(),
  sort: z.enum(DOCTOR_SORTS).default("name"),
  order: z.enum(["asc", "desc"]).default("asc"),
});
export type ListDoctorsQuery = z.infer<typeof listDoctorsQuery>;

/* A date from the clinic's today up to MAX_DAYS_AHEAD days later. The window is checked against the
clinic's own calendar, the same one the slot cut-off uses. It is built per app so the clock and
time zone can be injected (and faked in tests). Booking and rescheduling use the same window. */
export function clinicWindowDate(clock: () => Date, timeZone: string) {
  return isoDate.superRefine((date, ctx) => {
    const today = clinicNow(clock(), timeZone).date;
    if (date < today) {
      ctx.addIssue({ code: "too_small", origin: "date", minimum: 0, inclusive: true, input: date, message: "Date is in the past" });
    } else if (date > addDays(today, MAX_DAYS_AHEAD)) {
      ctx.addIssue({
        code: "too_big",
        origin: "date",
        maximum: MAX_DAYS_AHEAD,
        inclusive: true,
        input: date,
        message: `Date is more than ${MAX_DAYS_AHEAD} days ahead`,
      });
    }
  });
}

export function availabilityQuery(clock: () => Date, timeZone: string) {
  return z.strictObject({ date: clinicWindowDate(clock, timeZone) });
}
export type AvailabilityQuery = { date: string };

/* A calendar month, YYYY-MM, that overlaps the booking window (clinic today .. +MAX_DAYS_AHEAD). */
export function monthAvailabilityQuery(clock: () => Date, timeZone: string) {
  return z.strictObject({
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, { message: "Use a month in YYYY-MM format" })
      .superRefine((month, ctx) => {
        const today = clinicNow(clock(), timeZone).date;
        const last = addDays(today, MAX_DAYS_AHEAD);
        if (month < today.slice(0, 7) || month > last.slice(0, 7)) {
          ctx.addIssue({ code: "custom", input: month, message: `Month must fall within the next ${MAX_DAYS_AHEAD} days` });
        }
      }),
  });
}
export type MonthAvailabilityQuery = { month: string };

const MAX_FEE = 99_999_999.99; // numeric(10, 2)

export const updateDoctorBody = z
  .strictObject({
    specialization: z.string().trim().min(1).max(100),
    qualification: z.string().trim().min(1).max(200),
    experienceYears: z.number().int().min(0).max(80),
    consultationFee: z
      .number()
      .positive()
      .max(MAX_FEE)
      .refine((fee) => Math.abs(Math.round(fee * 100) - fee * 100) < 1e-6, { message: "Use at most 2 decimal places" }),
    isActive: z.boolean(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: "Send at least one field to change" });
export type UpdateDoctorBody = z.infer<typeof updateDoctorBody>;
