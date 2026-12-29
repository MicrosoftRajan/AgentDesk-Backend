/* Plan 99: POST /api/v1/patients/:id/ai-question. Built but not validated, so it is off:
the route exists only while LOCAL_DOCTOR_QUESTIONS_ENABLED (services/llm/select.ts) is true.

Order: doctor role → per-doctor limit → local model configured (503) → care rule (404) → the server's rules on
the question → audit row → local model → audit outcome. The record is read again for every question. The question
is never stored or logged; the audit row tells a question from a summary by its model text. */
import { AppError } from "../../../common/http";
import { isLlmError } from "../../../services/llm/provider";
import type { Caller } from "../../patients/patients.types";
import { SUMMARY_NOTICE } from "../patient-summary";
import { perDoctorLimit } from "../patient-summary.service";
import type { SummaryAuditRepository } from "../summary-audit.repository";
import type { DoctorLocal } from "./ask-local";
import { QUESTION_PROMPT_VERSION } from "./prompts";
import { answerQuestion, refuse, type Answer } from "./question.contract";
import { readDoctorRecord, type DoctorRecordReads } from "./record";

export const QUESTION_LIMIT = { max: 20, windowMs: 10 * 60_000 };
export type QuestionBody = { question: string; previous?: string[] };
export type DoctorQuestionDeps = DoctorRecordReads & { audit: SummaryAuditRepository; local?: DoctorLocal; clock: () => Date; questionLimit?: { max: number; windowMs: number } };

export function createDoctorQuestionService(deps: DoctorQuestionDeps) {
  const takeSlot = perDoctorLimit(deps.questionLimit ?? QUESTION_LIMIT, deps.clock, "Too many questions. Try again in a few minutes.");
  return {
    async ask(caller: Caller, patientId: string, body: QuestionBody): Promise<{ answer: Answer; notice: string }> {
      if (caller.role !== "doctor") throw new AppError(403, "AUTH_INSUFFICIENT_ROLE", "You do not have access to this");
      takeSlot(caller.userId);
      if (!deps.local) throw new AppError(503, "AI_UNAVAILABLE", "Questions aren't available");
      const record = await readDoctorRecord(deps, caller, patientId);

      const refused = refuse(body.question, record);
      if (refused) return { answer: refused, notice: SUMMARY_NOTICE };

      const auditId = await deps.audit.start({ requestedBy: caller.userId, patientId: record.patientId, model: `${deps.local.provider.model} ${QUESTION_PROMPT_VERSION}` });
      let answer: Answer;
      try {
        answer = await answerQuestion(deps.local, record, body.question, body.previous);
      } catch (error) {
        await deps.audit.finish(auditId, "failed", deps.clock());
        console.error(`[ai-question] local model failed: ${isLlmError(error) ? error.code : "error"}`);
        throw new AppError(502, "AI_QUESTION_FAILED", "The question couldn't be answered. Try again.");
      }
      await deps.audit.finish(auditId, "ok", deps.clock());
      return { answer, notice: SUMMARY_NOTICE };
    },
  };
}
export type DoctorQuestionService = ReturnType<typeof createDoctorQuestionService>;
