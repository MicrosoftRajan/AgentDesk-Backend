/* Plan 49b: medical_records reads and writes. Every query that reaches a record carries the owner
check in its WHERE (patient_id = the caller's patient, or the doctor care EXISTS), so a wrong ID is
simply "not found". No title, file name or storage key is ever logged. */
import { and, count, desc, eq, exists, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../config/database";
import { actionHistory, appointments, doctors, medicalRecords, patients } from "../../models";
import { CARE_STATUSES, type CareScope } from "../patients/patients.repository";
import type { RecordHistoryEntry, RecordRow } from "./medical-records.types";

type Db = Database["db"];

export type NewRecordInput = Omit<RecordRow, "id" | "status" | "createdAt">;

export interface MedicalRecordsRepository {
  /* patients.id for a patient login, or undefined when the login has no patient profile. */
  patientIdForProfile(profileId: string): Promise<string | undefined>;
  /* Locks the patient row, counts pending + ready records, and inserts a pending one only while
  under `max`. "limit" when full. One transaction, so two uploads can't both pass the count. */
  createPending(input: NewRecordInput, max: number): Promise<RecordRow | "limit">;
  /* Any status, the patient's own only. */
  findOwned(id: string, patientId: string): Promise<RecordRow | undefined>;
  /* pending → ready and the upload_record history row, together. undefined if it wasn't pending. */
  markReady(id: string, patientId: string, history: (row: RecordRow) => RecordHistoryEntry): Promise<RecordRow | undefined>;
  /* ready → deleting and the delete_record history row, together. undefined if it wasn't ready. */
  markDeleting(id: string, patientId: string, history: (row: RecordRow) => RecordHistoryEntry): Promise<RecordRow | undefined>;
  /* Removes the row (after its object is gone, or when the upload never finished). Plan 81: never a
  'ready' row, so a late clean-up can't delete a saved record. */
  remove(id: string): Promise<void>;
  /* Plan 81: takes a stale row for the sweeper by turning pending → deleting, so an upload that is
  finishing at the same moment can't become ready any more. false if the row is ready or gone. */
  claimForSweep(id: string): Promise<boolean>;
  listReady(patientId: string, limit: number, offset: number): Promise<{ rows: RecordRow[]; total: number }>;
  /* The doctor care rule (same as medical notes): a qualifying visit with this patient inside the window. */
  doctorCares(patientId: string, care: CareScope): Promise<boolean>;
  /* Plan 99: the newest ready records, with the care rule in the same statement. Nothing outside it. */
  listReadyForDoctor(patientId: string, care: CareScope, limit: number): Promise<{ rows: RecordRow[]; total: number }>;
  findReadyForDoctor(id: string, care: CareScope): Promise<RecordRow | undefined>;
  /* Rows stuck in pending or deleting since before `before`, for the sweeper. */
  stale(before: Date, limit: number): Promise<RecordRow[]>;
}

const columns = {
  id: medicalRecords.id,
  patientId: medicalRecords.patientId,
  uploadedBy: medicalRecords.uploadedBy,
  title: medicalRecords.title,
  recordType: medicalRecords.recordType,
  recordDate: medicalRecords.recordDate,
  fileName: medicalRecords.fileName,
  mimeType: medicalRecords.mimeType,
  sizeBytes: medicalRecords.sizeBytes,
  storageKey: medicalRecords.storageKey,
  status: medicalRecords.status,
  createdAt: medicalRecords.createdAt,
};

export function createDrizzleMedicalRecordsRepository(db: Db): MedicalRecordsRepository {
  /* Correlated on medical_records.patient_id, so the care check is part of the same statement. */
  const careFor = (patientIdColumn: SQL | typeof medicalRecords.patientId | typeof patients.id, care: CareScope) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(appointments)
        .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
        .where(
          and(
            eq(appointments.patientId, patientIdColumn),
            eq(doctors.profileId, care.doctorProfileId),
            inArray(appointments.status, [...CARE_STATUSES]),
            gte(appointments.appointmentDate, care.since),
          ),
        ),
    );

  const transition = async (
    id: string,
    patientId: string,
    from: "pending" | "ready",
    to: "ready" | "deleting",
    history: (row: RecordRow) => RecordHistoryEntry,
  ) =>
    db.transaction(async (tx) => {
      const [row] = await tx
        .update(medicalRecords)
        .set({ status: to, updatedAt: new Date() })
        .where(and(eq(medicalRecords.id, id), eq(medicalRecords.patientId, patientId), eq(medicalRecords.status, from)))
        .returning(columns);
      if (!row) return undefined;
      const entry = history(row);
      await tx.insert(actionHistory).values({
        actionType: entry.actionType,
        performedBy: entry.performedBy,
        approvedBy: null,
        aiActionId: null,
        appointmentId: null,
        beforeState: entry.beforeState,
        afterState: entry.afterState,
        description: entry.description,
      });
      return row;
    });

  return {
    async patientIdForProfile(profileId) {
      const [row] = await db.select({ id: patients.id }).from(patients).where(eq(patients.profileId, profileId)).limit(1);
      return row?.id;
    },

    createPending: (input, max) =>
      db.transaction(async (tx) => {
        await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, input.patientId)).for("update");
        const [{ total }] = await tx
          .select({ total: count() })
          .from(medicalRecords)
          .where(and(eq(medicalRecords.patientId, input.patientId), inArray(medicalRecords.status, ["pending", "ready"])));
        if ((total ?? 0) >= max) return "limit" as const;
        const [row] = await tx.insert(medicalRecords).values({ ...input, status: "pending" }).returning(columns);
        return row!;
      }),

    async findOwned(id, patientId) {
      const [row] = await db
        .select(columns)
        .from(medicalRecords)
        .where(and(eq(medicalRecords.id, id), eq(medicalRecords.patientId, patientId)))
        .limit(1);
      return row;
    },

    markReady: (id, patientId, history) => transition(id, patientId, "pending", "ready", history),
    markDeleting: (id, patientId, history) => transition(id, patientId, "ready", "deleting", history),

    async remove(id) {
      await db.delete(medicalRecords).where(and(eq(medicalRecords.id, id), inArray(medicalRecords.status, ["pending", "deleting"])));
    },

    async claimForSweep(id) {
      const rows = await db
        .update(medicalRecords)
        .set({ status: "deleting" })
        .where(and(eq(medicalRecords.id, id), inArray(medicalRecords.status, ["pending", "deleting"])))
        .returning({ id: medicalRecords.id });
      return rows.length > 0;
    },

    async listReady(patientId, limit, offset) {
      const where = and(eq(medicalRecords.patientId, patientId), eq(medicalRecords.status, "ready"));
      const [rows, totals] = await Promise.all([
        db.select(columns).from(medicalRecords).where(where).orderBy(desc(medicalRecords.createdAt), desc(medicalRecords.id)).limit(limit).offset(offset),
        db.select({ total: count() }).from(medicalRecords).where(where),
      ]);
      return { rows, total: totals[0]?.total ?? 0 };
    },

    async listReadyForDoctor(patientId, care, limit) {
      const where = and(eq(medicalRecords.patientId, patientId), eq(medicalRecords.status, "ready"), careFor(medicalRecords.patientId, care));
      const [rows, totals] = await Promise.all([
        db.select(columns).from(medicalRecords).where(where).orderBy(desc(medicalRecords.createdAt), desc(medicalRecords.id)).limit(limit),
        db.select({ total: count() }).from(medicalRecords).where(where),
      ]);
      return { rows, total: totals[0]?.total ?? 0 };
    },

    async doctorCares(patientId, care) {
      const [row] = await db.select({ id: patients.id }).from(patients).where(and(eq(patients.id, patientId), careFor(patients.id, care))).limit(1);
      return row !== undefined;
    },

    async findReadyForDoctor(id, care) {
      const [row] = await db
        .select(columns)
        .from(medicalRecords)
        .where(and(eq(medicalRecords.id, id), eq(medicalRecords.status, "ready"), careFor(medicalRecords.patientId, care)))
        .limit(1);
      return row;
    },

    async stale(before, limit) {
      return db
        .select(columns)
        .from(medicalRecords)
        .where(and(inArray(medicalRecords.status, ["pending", "deleting"]), lt(medicalRecords.updatedAt, before)))
        .limit(limit);
    },
  };
}
