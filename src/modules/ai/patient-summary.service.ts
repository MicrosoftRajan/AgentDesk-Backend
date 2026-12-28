/* Plan 39e: the doctor's "Ask AI" summary of one patient.

Order: doctor role → per-doctor limit → care rule (404 if not this doctor's patient; no audit, no
model) → audit row → Cohere (or 503 when no key) → check the reply → audit outcome.
Plan 99: with AI_DOCTOR_PROVIDER=local the local model is asked instead. It never falls back to Cohere: a
failure is the same 502.
Read-only: the only write is the audit row. The summary is returned, never saved. */
import { AppError } from "../../common/http";
import type { SummarizerError, Summarizer } from "../../services/cohere";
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
  buildSummaryInput,
  parseSummaryOutput,
  SUMMARY_NOTICE,
  SUMMARY_SYSTEM_PROMPT,
  summaryUserMessage,
  withRecordItems,
  type PatientSummary,
} from "./patient-summary";
import type { SummaryAuditRepository } from "./summary-audit.repository";

export const SUMMARY_LIMIT = { max: 10, windowMs: 10 * 60_000 };

export type PatientSummaryDeps = {
  audit: SummaryAuditRepository;
  /* Undefined when COHERE_API_KEY isn't set: the route answers 503 and the app shows "pending". */
  summarizer: Summarizer | undefined;
  /* Plan 99: the local model, only with AI_DOCTOR_PROVIDER=local. Then the summarizer isn't used. */
  local?: DoctorLocal;
  prescriptions: DoctorRecordReads["prescriptions"];
  reports: DoctorRecordReads["reports"];
  /* The configured model, recorded in the audit row even when the key is missing. */
  model: string;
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

  async function withCohere(summarizer: Summarizer, record: DoctorRecord) {
    const { input, labels } = buildSummaryInput(record);
    const raw = await summarizer.summarize({ system: SUMMARY_SYSTEM_PROMPT, user: summaryUserMessage(input) });
    return withRecordItems(record, parseSummaryOutput(raw, labels, input.patient.ageYears));
  }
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

      const { local, summarizer } = deps;
      const model = local ? `${local.provider.model} ${SUMMARY_PROMPT_VERSION}` : (summarizer?.model ?? deps.model);
      const auditId = await deps.audit.start({ requestedBy: caller.userId, patientId: record.patientId, model });

      if (!local && !summarizer) {
        await deps.audit.finish(auditId, "unavailable", deps.clock());
        throw new AppError(503, "AI_UNAVAILABLE", "AI summaries aren't available yet");
      }

      let summary: PatientSummary;
      try {
        const sections = local ? await withLocal(local, record) : await withCohere(summarizer!, record);
        summary = assembleSummary({ record, sections, generatedAt: deps.clock(), model });
      } catch (error) {
        await deps.audit.finish(auditId, "failed", deps.clock());
        // Only a code is logged; never the prompt, reply or patient data.
        if (isLlmError(error)) console.error(`[ai-summary] local model failed: ${error.code}`);
        else if ((error as SummarizerError).name !== "SummarizerError") console.error("[ai-summary] reply rejected: bad_output");
        throw new AppError(502, "AI_SUMMARY_FAILED", "The AI summary couldn't be created. Try again.");
      }

      await deps.audit.finish(auditId, "ok", deps.clock());
      return { summary, notice: SUMMARY_NOTICE, questions: local !== undefined };
    },
  };
}

export type PatientSummaryService = ReturnType<typeof createPatientSummaryService>;
