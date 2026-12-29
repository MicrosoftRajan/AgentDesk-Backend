/* Plan 39e: the doctor's "Ask AI" patient summary: its shape, and putting it together. No I/O.

Since plan 100 the AI writes no sentence: the local model only sorts lines of the medical notes
(doctor/summary.contract.ts), and the server shows the original lines. Visits, prescriptions, uploaded reports,
gaps and open visits come from the server (doctor/record.ts). */
import type { AppointmentStatus } from "../../models/enums";
import type { DoctorRecord } from "./doctor/record";

export const SUMMARY_VISIT_LIMIT = 50;
export const SUMMARY_NOTICE = "AI summary — check against the record";

export const SUMMARY_SECTIONS = [
  "medicalHistory",
  "consultations",
  "prescriptions",
  "reportsAndObservations",
  "missingOrConflicting",
] as const;
export type SummarySection = (typeof SUMMARY_SECTIONS)[number];

/* Where a cited label points, shown to the doctor as a visit date or "Medical notes". */
export type SummaryCitation = { type: "notes" } | { type: "visit"; date: string; startTime: string; status: AppointmentStatus };

export type SummaryItem = { text: string; sources: SummaryCitation[]; origin: "ai" | "record" };

export type PatientSummary = {
  sections: Record<SummarySection, SummaryItem[]>;
  coverage: { visits: number; from: string | null; to: string | null; notesIncluded: boolean };
  generatedAt: string;
  model: string;
};

export function ageOn(dateOfBirth: string, today: string): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = today.split("-").map(Number) as [number, number, number];
  const age = ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
  return Math.max(0, age);
}

export function assembleSummary(args: {
  record: DoctorRecord;
  sections: Record<SummarySection, SummaryItem[]>;
  generatedAt: Date;
  model: string;
}): PatientSummary {
  const { visits, medicalNotes } = args.record; // newest first
  return {
    sections: args.sections,
    coverage: { visits: visits.length, from: visits.at(-1)?.date ?? null, to: visits[0]?.date ?? null, notesIncluded: medicalNotes !== null },
    generatedAt: args.generatedAt.toISOString(),
    model: args.model,
  };
}
