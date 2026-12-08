import { z } from "zod";
import { idParams, isoDate, pagination } from "../../common/schemas";
import { medicalRecordType } from "../../models/enums";
import {
  MEDICAL_RECORD_FILE_NAME_MAX,
  MEDICAL_RECORD_MAX_BYTES,
  MEDICAL_RECORD_MIME_TYPES,
  MEDICAL_RECORD_TITLE_MAX,
} from "../../models/medical-records";

export { idParams };

/* Plain text on one line: no control characters (the same rule as names and medicines). */
const NO_CONTROL = /^[^\p{Cc}]+$/u;

/* Step 1 of an upload: the details only (JSON, within the app-wide 100 KB limit). The server
checks the bytes themselves in step 2. The declared type and size must then match the bytes. */
export const createRecordBody = z.strictObject({
  title: z.string().trim().min(1).max(MEDICAL_RECORD_TITLE_MAX).regex(NO_CONTROL, { message: "Use plain text on one line" }),
  recordType: z.enum(medicalRecordType.enumValues),
  recordDate: isoDate.nullable().optional().transform((d) => d ?? null),
  /* Display only. No path separators, so a name can never look like a location. */
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(MEDICAL_RECORD_FILE_NAME_MAX)
    .regex(/^[^\p{Cc}/\\]+$/u, { message: "Use a plain file name" }),
  mimeType: z.enum(MEDICAL_RECORD_MIME_TYPES),
  sizeBytes: z.number().int().min(1).max(MEDICAL_RECORD_MAX_BYTES),
});
export type CreateRecordBody = z.infer<typeof createRecordBody>;

export const listRecordsQuery = z.strictObject({ ...pagination });
export type ListRecordsQuery = z.infer<typeof listRecordsQuery>;
