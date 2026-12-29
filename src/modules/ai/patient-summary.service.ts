/* Plan 39e: the doctor's "Ask AI" summary of one patient.

Order: doctor role → per-doctor limit → care rule (404 if not this doctor's patient; no audit, no
model) → audit row → the local model (or 503 when it is off) → audit outcome.
Read-only: the only write is the audit row. The summary is returned, never saved. */
import { AppError } from "../../common/http";
import { isLlmError } from "../../services/llm/provider";
import type { PatientsService } from "../patients/patients.service";
import type { Caller } from "../patients/patients.types";
import type { DoctorLocal } from "./doctor/ask-local";
import { noteLines } from "./doctor/lines";
import { SUMMARY_PROMPT_VERSION } from "./doctor/prompts";
import { readDoctorRecord, type DoctorRecord, type DoctorRecordReads } from "./doctor/record";
import { localSections, sortNotes } from "./doctor/summary.contract";
import {
  assembleSummary,
  SUMMARY_NOTICE,
  type PatientSummary,
} from "./patient-summary";
import type { SummaryAuditRepository } from "./summary-audit.repository";

export const SUMMARY_LIMIT = { max: 10, windowMs: 10 * 60_000 };

export type PatientSummaryDeps = {
  audit: SummaryAuditRepository;
  /* Undefined when LOCAL_LLM_URL isn't set: the route answers 503 and the app shows "pending". */
  local?: DoctorLocal;
  /* Plan 100: whether typed questions (doctor/question.service.ts) are open. The app shows the box only then. */
  questions?: boolean;
  prescriptions: DoctorRecordReads["prescriptions"];
  reports: DoctorRecordReads["reports"];
  clock: () => Date;
  limit?: { max: number; windowMs: number };
};

/* At most `max` requests per doctor in the window. In memory, per server. */
export function perDoctorLimit(limit: { max: number; windowMs: number }, clock: () => Date, message: string) {
  const recent = new Map<string, number[]>();
  return (userId: string) => {
    const now = clock().getTime();
    const kept = (recent.get(userId) ?? []).filter((t) => now - t < limit.windowMs);
    if (kept.length >= limit.max) {
      recent.set(userId, kept);
      throw new AppError(429, "RATE_LIMITED", message);
    }
    kept.push(now);
    recent.set(userId, kept);
  };
}

export function createPatientSummaryService(deps: PatientSummaryDeps & { patients: PatientsService }) {
  const takeSlot = perDoctorLimit(deps.limit ?? SUMMARY_LIMIT, deps.clock, "Too many AI summaries. Try again in a few minutes.");

  async function withLocal(local: DoctorLocal, record: DoctorRecord) {
    const lines = noteLines(record);
    return localSections(record, lines, await sortNotes(local, lines));
  }

  return {
    async summarize(caller: Caller, patientId: string): Promise<{ summary: PatientSummary; notice: string; questions: boolean }> {
      if (caller.role !== "doctor") throw new AppError(403, "AUTH_INSUFFICIENT_ROLE", "You do not have access to this");
      takeSlot(caller.userId);

      // Throws 404 PATIENT_NOT_FOUND unless this doctor cares for the patient.
      const record = await readDoctorRecord(deps, caller, patientId);

      const { local } = deps;
      const model = local ? `${local.provider.model} ${SUMMARY_PROMPT_VERSION}` : "none";
      const auditId = await deps.audit.start({ requestedBy: caller.userId, patientId: record.patientId, model });

      if (!local) {
        await deps.audit.finish(auditId, "unavailable", deps.clock());
        throw new AppError(503, "AI_UNAVAILABLE", "AI summaries aren't available yet");
      }

      let summary: PatientSummary;
      try {
        const sections = await withLocal(local, record);
        summary = assembleSummary({ record, sections, generatedAt: deps.clock(), model });
      } catch (error) {
        await deps.audit.finish(auditId, "failed", deps.clock());
        // Only a code is logged; never the prompt, reply or patient data.
        console.error(`[ai-summary] local model failed: ${isLlmError(error) ? error.code : "error"}`);
        throw new AppError(502, "AI_SUMMARY_FAILED", "The AI summary couldn't be created. Try again.");
      }

      await deps.audit.finish(auditId, "ok", deps.clock());
      return { summary, notice: SUMMARY_NOTICE, questions: deps.questions === true };
    },
  };
}

export type PatientSummaryService = ReturnType<typeof createPatientSummaryService>;
