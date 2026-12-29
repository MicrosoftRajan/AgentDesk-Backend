import { z } from "zod";
import { fullName, idParams, isoDate, pagination, phone } from "../../common/schemas";
import { appointmentStatus, gender } from "../../models/enums";
import { clinicNow, daysBetween } from "../../utils/clinic-time";

export { idParams };

/* Plan 39e: POST /:id/ai-summary takes no body; the patient comes only from the path. */
export const emptyBody = z.strictObject({});

/* Plan 99: POST /:id/ai-question. `previous` are the doctor's own earlier questions in this panel, never answers. */
const question = z.string().trim().min(2).max(300).regex(/^[^\p{Cc}]+$/u, { message: "A question cannot contain control characters" });
export const questionBody = z.strictObject({ question, previous: z.array(question).max(3).optional() });

export const EARLIEST_BIRTH_DATE = "1900-01-01";
export const MAX_ADDRESS = 500;
export const MAX_MEDICAL_NOTES = 5_000;
export const MAX_RANGE_DAYS = 366;

const email = z.string().trim().toLowerCase().max(100).pipe(z.email());
const address = z.string().trim().min(1).max(MAX_ADDRESS);
const medicalNotes = z.string().trim().min(1).max(MAX_MEDICAL_NOTES);

const atLeastOne = (body: object) => Object.keys(body).length > 0;
const atLeastOneMessage = { message: "Send at least one field to change" };

/* Request bodies are strict objects: any key not listed here (id, profileId, role, userId,
medicalNotes on patient routes, timestamps …) is rejected with 400, so nothing can be mass-assigned.
Birth dates are checked against the clinic's calendar, so the schemas are built per app. */
export function patientSchemas(clock: () => Date, timeZone: string) {
  const dateOfBirth = isoDate.superRefine((date, ctx) => {
    const today = clinicNow(clock(), timeZone).date;
    if (date > today) {
      ctx.addIssue({ code: "too_big", origin: "date", maximum: 0, inclusive: true, input: date, message: "Date of birth is in the future" });
    } else if (date < EARLIEST_BIRTH_DATE) {
      ctx.addIssue({ code: "too_small", origin: "date", minimum: 0, inclusive: true, input: date, message: "Date of birth is too early" });
    }
  });

  const demographics = {
    fullName,
    phone,
    dateOfBirth,
    gender: z.enum(gender.enumValues),
    email: email.nullable(),
    address: address.nullable(),
  };

  const createBody = z.strictObject({
    ...demographics,
    email: demographics.email.optional(),
    address: demographics.address.optional(),
  });

  /* PATCH /me: demographics only. A patient can never send medicalNotes. */
  const updateOwnBody = z.strictObject(demographics).partial().refine(atLeastOne, atLeastOneMessage);

  /* PATCH /:id: demographics (front desk) or medicalNotes (related doctor); the service checks
  which fields the caller's role may set. `null` clears an optional field. */
  const updateBody = z
    .strictObject({ ...demographics, medicalNotes: medicalNotes.nullable() })
    .partial()
    .refine(atLeastOne, atLeastOneMessage);

  return { createBody, updateOwnBody, updateBody };
}

export type PatientSchemas = ReturnType<typeof patientSchemas>;
export type CreatePatientBody = z.infer<PatientSchemas["createBody"]>;
export type UpdateOwnPatientBody = z.infer<PatientSchemas["updateOwnBody"]>;
export type UpdatePatientBody = z.infer<PatientSchemas["updateBody"]>;

/* Sorting is a fixed list mapped to columns in the repository; no raw column names reach SQL. */
export const PATIENT_SORTS = ["name", "createdAt"] as const;
export type PatientSort = (typeof PATIENT_SORTS)[number];

export const searchPatientsQuery = z.strictObject({
  ...pagination,
  q: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u)
    .optional(),
  sort: z.enum(PATIENT_SORTS).default("name"),
  order: z.enum(["asc", "desc"]).default("asc"),
});
export type SearchPatientsQuery = z.infer<typeof searchPatientsQuery>;

export const appointmentsQuery = z
  .strictObject({
    ...pagination,
    status: z.enum(appointmentStatus.enumValues).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    order: z.enum(["asc", "desc"]).default("desc"),
  })
  .superRefine((q, ctx) => {
    if (!q.from || !q.to) return;
    const span = daysBetween(q.from, q.to);
    if (span < 0) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "`to` is before `from`" });
    } else if (span > MAX_RANGE_DAYS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: `Range is longer than ${MAX_RANGE_DAYS} days` });
    }
  });
export type AppointmentsQuery = z.infer<typeof appointmentsQuery>;
