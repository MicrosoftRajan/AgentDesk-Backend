import { z } from "zod";
import { idParams, pagination } from "../../common/schemas";
import { PRESCRIPTION_FIELD_MAX, PRESCRIPTION_INSTRUCTIONS_MAX, PRESCRIPTION_MAX_ITEMS } from "../../models/prescriptions";

export { idParams };

/* Plain text on one line: no control characters (the same rule as names). */
const NO_CONTROL = /^[^\p{Cc}]+$/u;
const field = z.string().trim().min(1).max(PRESCRIPTION_FIELD_MAX).regex(NO_CONTROL, { message: "Use plain text on one line" });

/* Blank instructions are stored as null, so the database CHECK (1–500 trimmed) always holds. */
const instructions = z
  .string()
  .trim()
  .max(PRESCRIPTION_INSTRUCTIONS_MAX)
  .refine((s) => s === "" || NO_CONTROL.test(s), { message: "Use plain text on one line" })
  .nullable()
  .optional()
  .transform((s) => (s ? s : null));

export const medicineInput = z.strictObject({
  medicine: field,
  dose: field,
  frequency: field,
  duration: field,
  instructions,
});

/* The whole list, in order. It replaces what was saved before. An empty list is a valid save
("no medicines prescribed"). */
export const savePrescriptionBody = z.strictObject({
  medicines: z.array(medicineInput).max(PRESCRIPTION_MAX_ITEMS),
});
export type SavePrescriptionBody = z.infer<typeof savePrescriptionBody>;

export const listPrescriptionsQuery = z.strictObject({ ...pagination });
export type ListPrescriptionsQuery = z.infer<typeof listPrescriptionsQuery>;
