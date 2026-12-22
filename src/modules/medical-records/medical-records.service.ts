/* Plan 49b: medical records a patient uploads, read by that patient and by doctors who care for them.

An upload is two requests, so no title or file name ever travels in a URL:
  1. POST /         the details (JSON). A hidden 'pending' row is made (limit checked under a lock).
  2. POST /:id/file the bytes. Checked against the details (signature, type, size), stored in the
                    private bucket, then the row turns 'ready' with its history row in one transaction.
Failures never leave orphans: a failed store removes the row; a failed final step removes the
object and the row; if a clean-up step itself fails, the row stays hidden and the sweeper finishes
it. Delete: 'ready' → 'deleting' (hidden, history row) → object removed → row removed.

Ownership: a patient reaches only rows whose patient_id is their own patient; a doctor only 'ready'
rows of a patient they care for (same care rule as medical notes). Anything else is "not found".
Logs carry error codes only, never titles, names, keys or file content. */
import { randomUUID } from "node:crypto";
import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import { MEDICAL_RECORD_MAX_BYTES, MEDICAL_RECORDS_PER_PATIENT } from "../../models/medical-records";
import { addYears, clinicNow } from "../../utils/clinic-time";
import type { LiveHub } from "../live/live.hub";
import { CARE_WINDOW_YEARS } from "../patients/patients.service";
import type { CareScope } from "../patients/patients.repository";
import { detectRecordMime } from "./file-signature";
import type { MedicalRecordsRepository } from "./medical-records.repository";
import { STORAGE_TIMED_OUT, StorageError, type RecordStorage } from "./medical-records.storage";
import type { Caller, RecordRow, RecordSnapshot, RecordView } from "./medical-records.types";
import type { CreateRecordBody, ListRecordsQuery } from "./medical-records.validation";

export type MedicalRecordsServiceDeps = {
  repo: MedicalRecordsRepository;
  storage: RecordStorage;
  clock: () => Date;
  timeZone: string;
  live?: { hub: LiveHub };
};

/* How long an "Open" link works. */
export const SIGNED_URL_SECONDS = 300;
/* Rows still pending or deleting after this long are finished by the sweeper. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/* Fixed sentences: no titles, names or file names in the history description. */
export const UPLOAD_DESCRIPTION = "Medical record uploaded by patient";
export const DELETE_DESCRIPTION = "Medical record deleted by patient";

const notFound = () => new AppError(404, "RECORD_NOT_FOUND", "Record not found");

function snapshot(row: RecordRow, status: RecordSnapshot["status"]): RecordSnapshot {
  return { recordId: row.id, patientId: row.patientId, recordType: row.recordType, mimeType: row.mimeType, sizeBytes: row.sizeBytes, status };
}

export function toView(row: RecordRow, caller: Caller): RecordView {
  return {
    id: row.id,
    title: row.title,
    recordType: row.recordType,
    recordDate: row.recordDate,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    uploadedAt: row.createdAt.toISOString(),
    canDelete: caller.role === "patient" && row.uploadedBy === caller.userId,
  };
}

export function createMedicalRecordsService(deps: MedicalRecordsServiceDeps) {
  const { repo, storage, clock, timeZone } = deps;
  const today = () => clinicNow(clock(), timeZone).date;
  const careScope = (caller: Caller): CareScope => ({ doctorProfileId: caller.userId, since: addYears(today(), -CARE_WINDOW_YEARS) });

  async function ownPatientId(caller: Caller): Promise<string> {
    if (caller.role !== "patient") throw notFound();
    const id = await repo.patientIdForProfile(caller.userId);
    if (!id) throw new AppError(404, "PATIENT_NOT_FOUND", "Finish your patient profile first");
    return id;
  }

  /* Best effort: a failure here leaves a hidden row the sweeper finishes later. Never throws.
  Plan 81: a record that is ready is left alone, whatever this request saw earlier. */
  async function cleanUp(row: RecordRow, removeObject: boolean) {
    try {
      if ((await repo.findOwned(row.id, row.patientId))?.status === "ready") return;
      if (removeObject) await storage.remove(row.storageKey);
      await repo.remove(row.id);
    } catch (error) {
      console.error(`Medical record clean-up deferred to sweeper: ${errorCode(error)}`);
    }
  }

  /* After commit only, to the patient's own login. IDs only, never fails the request. */
  function announce(patientProfileId: string) {
    try {
      deps.live?.hub.publish({ type: "medical_records.changed", patientProfileId });
    } catch (error) {
      console.error(`Live publish medical_records.changed failed: ${errorCode(error)}`);
    }
  }

  const storageFailed = (error: unknown) =>
    error instanceof AppError ? error : new AppError(502, "STORAGE_FAILED", "The file couldn't be stored. Try again.");

  return {
    /* Step 1: the details. Returns the hidden pending record's ID for step 2. */
    async create(caller: Caller, body: CreateRecordBody) {
      const patientId = await ownPatientId(caller);
      if (body.recordDate && body.recordDate > today()) {
        throw new AppError(400, "VALIDATION_ERROR", "The record date can't be in the future", [{ path: "body.recordDate", rule: "future" }]);
      }
      const row = await repo.createPending(
        {
          patientId,
          uploadedBy: caller.userId,
          title: body.title,
          recordType: body.recordType,
          recordDate: body.recordDate,
          fileName: body.fileName,
          mimeType: body.mimeType,
          sizeBytes: body.sizeBytes,
          // Made by the server only, never from the client. A random name with no patient or login ID,
          // because the path appears inside the signed link the app receives.
          storageKey: `r/${randomUUID()}`,
        },
        MEDICAL_RECORDS_PER_PATIENT,
      );
      if (row === "limit") {
        throw new AppError(409, "RECORD_LIMIT_REACHED", `You can keep up to ${MEDICAL_RECORDS_PER_PATIENT} records. Delete one to add another.`);
      }
      return { record: { id: row.id, status: row.status } };
    },

    /* Step 2: the bytes. `contentType` is the request's Content-Type; `bytes` undefined when it wasn't an allowed type. */
    async upload(caller: Caller, id: string, contentType: string | undefined, bytes: Buffer | undefined) {
      const patientId = await ownPatientId(caller);
      const row = await repo.findOwned(id, patientId);
      if (!row) throw notFound();
      if (row.status !== "pending") throw new AppError(409, "RECORD_NOT_PENDING", "This record already has its file");

      if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        throw new AppError(415, "UNSUPPORTED_FILE_TYPE", "Upload a PDF, JPG or PNG file");
      }
      const actual = detectRecordMime(bytes);
      if (actual === null) throw new AppError(415, "UNSUPPORTED_FILE_TYPE", "Upload a PDF, JPG or PNG file");
      const declared = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
      if (actual !== row.mimeType || declared !== row.mimeType || bytes.length !== row.sizeBytes || bytes.length > MEDICAL_RECORD_MAX_BYTES) {
        throw new AppError(400, "FILE_MISMATCH", "The file doesn't match the details sent. Choose the file again.");
      }

      try {
        await storage.put(row.storageKey, bytes, row.mimeType);
      } catch (error) {
        const status = error instanceof StorageError ? error.status : undefined;
        // Plan 81: another request already stored this record's file; the row and the file are its own.
        if (status === 409) throw new AppError(409, "RECORD_NOT_PENDING", "This record already has its file");
        // Refused by Storage: nothing was stored, so remove the hidden row. With no clear answer the
        // file may exist, so the hidden row stays and the sweeper removes both.
        if (error instanceof AppError || (status !== undefined && status !== STORAGE_TIMED_OUT)) await cleanUp(row, false);
        if (!(error instanceof AppError)) console.error(`Medical record upload failed: ${error instanceof StorageError ? error.status : errorCode(error)}`);
        throw storageFailed(error);
      }

      let ready: RecordRow | undefined;
      try {
        ready = await repo.markReady(row.id, patientId, (r) => ({
          actionType: "upload_record",
          performedBy: caller.userId,
          beforeState: null,
          afterState: snapshot(r, "ready"),
          description: UPLOAD_DESCRIPTION,
        }));
      } catch (error) {
        await cleanUp(row, true);
        throw error;
      }
      if (!ready) {
        // Someone else finished or removed it meanwhile; this object would be an orphan.
        await cleanUp(row, true);
        throw new AppError(409, "RECORD_NOT_PENDING", "This record already has its file");
      }
      announce(caller.userId);
      return { record: toView(ready, caller) };
    },

    async listMine(caller: Caller, query: ListRecordsQuery) {
      const patientId = await ownPatientId(caller);
      const { rows, total } = await repo.listReady(patientId, query.pageSize, (query.page - 1) * query.pageSize);
      return { records: rows.map((r) => toView(r, caller)), pagination: pageInfo(query, total) };
    },

    async listForPatient(caller: Caller, patientId: string, query: ListRecordsQuery) {
      if (caller.role !== "doctor") throw notFound();
      if (!(await repo.doctorCares(patientId, careScope(caller)))) throw new AppError(404, "PATIENT_NOT_FOUND", "Patient not found");
      const { rows, total } = await repo.listReady(patientId, query.pageSize, (query.page - 1) * query.pageSize);
      return { records: rows.map((r) => toView(r, caller)), pagination: pageInfo(query, total) };
    },

    /* A short-lived link to the file, for the owner or a caring doctor. */
    async openLink(caller: Caller, id: string) {
      let row: RecordRow | undefined;
      if (caller.role === "patient") {
        const found = await repo.findOwned(id, await ownPatientId(caller));
        row = found?.status === "ready" ? found : undefined;
      } else if (caller.role === "doctor") {
        row = await repo.findReadyForDoctor(id, careScope(caller));
      }
      if (!row) throw notFound();
      try {
        return { url: await storage.signedUrl(row.storageKey, SIGNED_URL_SECONDS), expiresInSeconds: SIGNED_URL_SECONDS };
      } catch (error) {
        if (!(error instanceof AppError)) console.error(`Medical record link failed: ${error instanceof StorageError ? error.status : errorCode(error)}`);
        throw storageFailed(error);
      }
    },

    /* Only the patient who uploaded it. Hidden at once; the object and row go right after. */
    async remove(caller: Caller, id: string) {
      const patientId = await ownPatientId(caller);
      const found = await repo.findOwned(id, patientId);
      if (!found || found.status !== "ready" || found.uploadedBy !== caller.userId) throw notFound();
      const row = await repo.markDeleting(id, patientId, (r) => ({
        actionType: "delete_record",
        performedBy: caller.userId,
        beforeState: snapshot(r, "ready"),
        afterState: snapshot(r, "deleted"),
        description: DELETE_DESCRIPTION,
      }));
      if (!row) throw notFound();
      await cleanUp(row, true);
      announce(caller.userId);
    },

    /* Finishes rows stuck in pending (upload never completed) or deleting (clean-up failed). Never throws. */
    async sweep(limit = 50): Promise<number> {
      let done = 0;
      try {
        const rows = await repo.stale(new Date(clock().getTime() - STALE_AFTER_MS), limit);
        for (const row of rows) {
          try {
            if (!(await repo.claimForSweep(row.id))) continue;
            await storage.remove(row.storageKey);
            await repo.remove(row.id);
            done++;
          } catch (error) {
            console.error(`Medical record sweep step failed: ${error instanceof StorageError ? error.status : errorCode(error)}`);
          }
        }
      } catch (error) {
        console.error(`Medical record sweep failed: ${errorCode(error)}`);
      }
      return done;
    },
  };
}

export type MedicalRecordsService = ReturnType<typeof createMedicalRecordsService>;
