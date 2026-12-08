/* Plan 39e: the doctor's "Ask AI" summary of one patient.

Order: doctor role → per-doctor limit → care rule (404 if not this doctor's patient; no audit, no
Cohere) → audit row → Cohere (or 503 when no key) → check the reply → audit outcome.
Read-only: the only write is the audit row. The summary is returned, never saved. */
import { AppError } from "../../common/http";
import type { SummarizerError, Summarizer } from "../../services/cohere";
import type { PatientsService } from "../patients/patients.service";
import type { Caller } from "../patients/patients.types";
import {
  assembleSummary,
  buildSummaryInput,
  parseSummaryOutput,
  SUMMARY_NOTICE,
  SUMMARY_SYSTEM_PROMPT,
  summaryUserMessage,
  type PatientSummary,
} from "./patient-summary";
import type { SummaryAuditRepository } from "./summary-audit.repository";

export const SUMMARY_LIMIT = { max: 10, windowMs: 10 * 60_000 };

export type PatientSummaryDeps = {
  audit: SummaryAuditRepository;
  /* Undefined when COHERE_API_KEY isn't set: the route answers 503 and the app shows "pending". */
  summarizer: Summarizer | undefined;
  /* The configured model, recorded in the audit row even when the key is missing. */
  model: string;
  clock: () => Date;
  limit?: { max: number; windowMs: number };
};

export function createPatientSummaryService(deps: PatientSummaryDeps & { patients: PatientsService }) {
  const limit = deps.limit ?? SUMMARY_LIMIT;
  const recent = new Map<string, number[]>();

  /* In memory, per doctor (token user). Counts every authorized-role attempt in the window. */
  function takeSlot(userId: string) {
    const now = deps.clock().getTime();
    const kept = (recent.get(userId) ?? []).filter((t) => now - t < limit.windowMs);
    if (kept.length >= limit.max) {
      recent.set(userId, kept);
      throw new AppError(429, "RATE_LIMITED", "Too many AI summaries. Try again in a few minutes.");
    }
    kept.push(now);
    recent.set(userId, kept);
  }

  return {
    async summarize(caller: Caller, patientId: string): Promise<{ summary: PatientSummary; notice: string }> {
      if (caller.role !== "doctor") throw new AppError(403, "AUTH_INSUFFICIENT_ROLE", "You do not have access to this");
      takeSlot(caller.userId);

      // Throws 404 PATIENT_NOT_FOUND unless this doctor cares for the patient.
      const source = await deps.patients.summarySource(caller, patientId);
      const { input, labels } = buildSummaryInput({
        dateOfBirth: source.record.dateOfBirth,
        gender: source.record.gender,
        medicalNotes: source.record.medicalNotes,
        visits: source.visits,
        today: source.today,
      });

      const model = deps.summarizer?.model ?? deps.model;
      const auditId = await deps.audit.start({ requestedBy: caller.userId, patientId: source.record.id, model });

      if (!deps.summarizer) {
        await deps.audit.finish(auditId, "unavailable", deps.clock());
        throw new AppError(503, "AI_UNAVAILABLE", "AI summaries aren't available yet");
      }

      let summary: PatientSummary;
      try {
        const raw = await deps.summarizer.summarize({ system: SUMMARY_SYSTEM_PROMPT, user: summaryUserMessage(input) });
        const sections = parseSummaryOutput(raw, labels);
        summary = assembleSummary({ input, sections, generatedAt: deps.clock(), model });
      } catch (error) {
        await deps.audit.finish(auditId, "failed", deps.clock());
        // Only a code is logged (by the client); never the prompt, reply or patient data.
        if ((error as SummarizerError).name !== "SummarizerError") console.error("[ai-summary] reply rejected: bad_output");
        throw new AppError(502, "AI_SUMMARY_FAILED", "The AI summary couldn't be created. Try again.");
      }

      await deps.audit.finish(auditId, "ok", deps.clock());
      return { summary, notice: SUMMARY_NOTICE };
    },
  };
}

export type PatientSummaryService = ReturnType<typeof createPatientSummaryService>;
