import { sql } from "drizzle-orm";
import { check, date, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns";
import { medicalRecordStatus, medicalRecordType } from "./enums";
import { patients } from "./patients";
import { profiles } from "./profiles";

/* Plan 49a (sql/008). One row per file a patient uploads. The bytes live in the private Storage
bucket under storage_key; the database never holds them. RLS is on for this table, with policies for
agentdesk_app only; which patient a caller may reach is still checked by the server in each query.

status is the two-phase lifecycle that keeps rows and files consistent: pending → ready on upload,
ready → deleting → (row removed) on delete. Only 'ready' rows are ever shown. */

export const MEDICAL_RECORDS_BUCKET = "medical-records";
export const MEDICAL_RECORD_MAX_BYTES = 10 * 1024 * 1024;
export const MEDICAL_RECORD_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export const MEDICAL_RECORD_TITLE_MAX = 120;
export const MEDICAL_RECORD_FILE_NAME_MAX = 255;
export const MEDICAL_RECORD_STORAGE_KEY_MAX = 200;
export const MEDICAL_RECORDS_PER_PATIENT = 50;

export const medicalRecords = pgTable(
  "medical_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "restrict" }),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => profiles.id),
    title: text("title").notNull(),
    recordType: medicalRecordType("record_type").notNull(),
    recordDate: date("record_date"),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storageKey: text("storage_key").notNull().unique("medical_records_storage_key_unique"),
    status: medicalRecordStatus("status").notNull().default("pending"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("medical_records_patient_created_idx").on(t.patientId, t.createdAt.desc()),
    check("medical_records_title_check", sql`char_length(btrim(${t.title})) between 1 and 120`),
    check("medical_records_record_date_check", sql`${t.recordDate} is null or ${t.recordDate} >= date '1900-01-01'`),
    check("medical_records_file_name_check", sql`char_length(btrim(${t.fileName})) between 1 and 255`),
    check("medical_records_mime_type_check", sql`${t.mimeType} in ('application/pdf', 'image/jpeg', 'image/png')`),
    check("medical_records_size_bytes_check", sql`${t.sizeBytes} between 1 and 10485760`),
    check(
      "medical_records_storage_key_check",
      sql`char_length(${t.storageKey}) between 1 and 200 and position('..' in ${t.storageKey}) = 0 and left(${t.storageKey}, 1) <> '/'`,
    ),
  ],
);

export type MedicalRecord = typeof medicalRecords.$inferSelect;
export type NewMedicalRecord = typeof medicalRecords.$inferInsert;
