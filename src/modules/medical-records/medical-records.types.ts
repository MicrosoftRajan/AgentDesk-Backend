import type { MedicalRecordStatus, MedicalRecordType, UserRole } from "../../models/enums";

/* Who is calling, from the verified token only. */
export type Caller = { userId: string; role: UserRole };

/* One row as the server reads it. storage_key, patient_id and uploaded_by never leave the server. */
export type RecordRow = {
  id: string;
  patientId: string;
  uploadedBy: string;
  title: string;
  recordType: MedicalRecordType;
  recordDate: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  status: MedicalRecordStatus;
  createdAt: Date;
};

/* What the app receives: no storage key, no patient or login IDs. */
export type RecordView = {
  id: string;
  title: string;
  recordType: MedicalRecordType;
  recordDate: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  /* True only for the patient who uploaded it. */
  canDelete: boolean;
};

/* The history row's snapshot: no title, no file name, no file content. */
export type RecordSnapshot = {
  recordId: string;
  patientId: string;
  recordType: MedicalRecordType;
  mimeType: string;
  sizeBytes: number;
  status: MedicalRecordStatus | "deleted";
};

export type RecordHistoryEntry = {
  actionType: "upload_record" | "delete_record";
  performedBy: string;
  beforeState: RecordSnapshot | null;
  afterState: RecordSnapshot;
  description: string;
};
