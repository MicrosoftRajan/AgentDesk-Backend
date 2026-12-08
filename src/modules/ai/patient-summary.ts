/* Plan 39e: the doctor's "Ask AI" patient summary — pure helpers, no I/O.

What goes to Cohere (and nothing else):
  - age and gender (no date of birth, name, phone, email or address);
  - the patient's medical notes, labelled NOTES;
  - this doctor's visits with the patient (newest 50), relabelled V1…Vn oldest first, with
    date, time, status and reason only. No appointment, patient, doctor or profile IDs;
  - a fixed statement that prescriptions and reports aren't recorded in AgentDesk yet.

What comes back is checked here: JSON in five sections, every item citing labels it was given.
Items citing an unknown label (or none) are dropped. The "missing information" notes the server
can know for certain are added by the server, not the AI. */
import { z } from "zod";
import type { AppointmentStatus, Gender } from "../../models/enums";
import type { PatientAppointmentView } from "../patients/patients.types";

export const SUMMARY_VISIT_LIMIT = 50;
export const NOTES_LABEL = "NOTES";
export const SUMMARY_NOTICE = "AI summary — check against the record";

export const SUMMARY_SECTIONS = [
  "medicalHistory",
  "consultations",
  "prescriptions",
  "reportsAndObservations",
  "missingOrConflicting",
] as const;
export type SummarySection = (typeof SUMMARY_SECTIONS)[number];

/* What the server reads from the record; the only patient fields the summary ever uses. */
export type SummarySource = {
  dateOfBirth: string;
  gender: Gender;
  medicalNotes: string | null;
  visits: PatientAppointmentView[];
  today: string;
};

type InputVisit = { label: string; date: string; time: string; status: AppointmentStatus; reason: string | null };

export type SummaryInput = {
  patient: { ageYears: number; gender: Gender };
  notes: { label: typeof NOTES_LABEL; text: string } | null;
  visits: InputVisit[];
  notRecordedInAgentDesk: string[];
};

/* Where a cited label points, shown to the doctor as a visit date or "Medical notes". */
export type SummaryCitation = { type: "notes" } | { type: "visit"; date: string; startTime: string; status: AppointmentStatus };

export type SummaryItem = { text: string; sources: SummaryCitation[]; origin: "ai" | "record" };

export type PatientSummary = {
  sections: Record<SummarySection, SummaryItem[]>;
  coverage: { visits: number; from: string | null; to: string | null; notesIncluded: boolean };
  generatedAt: string;
  model: string;
};

const NOT_RECORDED = ["prescriptions", "lab and imaging reports"];

export function ageOn(dateOfBirth: string, today: string): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = today.split("-").map(Number) as [number, number, number];
  const age = ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
  return Math.max(0, age);
}

const hhmm = (time: string) => time.slice(0, 5);

/* Builds the exact data sent to Cohere, plus the server-side map from label back to visit. */
export function buildSummaryInput(source: SummarySource): { input: SummaryInput; labels: Map<string, SummaryCitation> } {
  const labels = new Map<string, SummaryCitation>();
  const chronological = [...source.visits]
    .sort((a, b) => (a.date === b.date ? a.startTime.localeCompare(b.startTime) : a.date.localeCompare(b.date)))
    .slice(-SUMMARY_VISIT_LIMIT);
  const visits = chronological.map((v, i): InputVisit => {
    const label = `V${i + 1}`;
    labels.set(label, { type: "visit", date: v.date, startTime: hhmm(v.startTime), status: v.status });
    return { label, date: v.date, time: hhmm(v.startTime), status: v.status, reason: v.reason };
  });
  const notesText = source.medicalNotes?.trim() ? source.medicalNotes.trim() : null;
  if (notesText) labels.set(NOTES_LABEL, { type: "notes" });
  return {
    input: {
      patient: { ageYears: ageOn(source.dateOfBirth, source.today), gender: source.gender },
      notes: notesText ? { label: NOTES_LABEL, text: notesText } : null,
      visits,
      notRecordedInAgentDesk: NOT_RECORDED,
    },
    labels,
  };
}

export const SUMMARY_SYSTEM_PROMPT = [
  "You summarize a clinic patient's record for their doctor. You are read-only.",
  "Use ONLY the JSON data provided by the user message. Do not add facts, assume history, or fill gaps.",
  "Do not diagnose, suggest a diagnosis, recommend treatment, or prescribe or name medication that is not written in the data.",
  "Do not say any record was changed. You cannot change records.",
  "Every item must cite the labels it is based on in \"sources\": visit labels like \"V3\" or \"NOTES\". Never cite a label that is not in the data.",
  "Keep each item to one short, factual sentence.",
  "Reply with a single JSON object and nothing else, with exactly these keys, each an array of {\"text\": string, \"sources\": string[]}:",
  "\"medicalHistory\" (documented history from NOTES),",
  "\"consultations\" (previous visits, their reasons and outcomes as given by status),",
  "\"prescriptions\" (only prescriptions written in the data; usually empty),",
  "\"reportsAndObservations\" (reports or observations written in the data),",
  "\"missingOrConflicting\" (information that is missing, unclear or contradictory in the data).",
  "Use an empty array when a section has nothing grounded in the data.",
].join("\n");

export function summaryUserMessage(input: SummaryInput): string {
  return `Patient record data (JSON):\n${JSON.stringify(input)}`;
}

const MAX_ITEMS = 12;
const MAX_TEXT = 500;

const outputItem = z.object({ text: z.string(), sources: z.array(z.string()).max(10) });
const outputSchema = z.object(
  Object.fromEntries(SUMMARY_SECTIONS.map((s) => [s, z.array(outputItem).max(50).default([])])) as Record<
    SummarySection,
    z.ZodDefault<z.ZodArray<typeof outputItem>>
  >,
);

export class SummaryOutputError extends Error {
  constructor() {
    super("The AI reply was not a valid summary");
    this.name = "SummaryOutputError";
  }
}

/* Pulls the JSON object out of the reply (tolerates a ```json fence). */
function parseJson(raw: string): unknown {
  const fenced = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(fenced);
  } catch {
    throw new SummaryOutputError();
  }
}

/* Checks the AI reply and keeps only grounded items: each must cite at least one label from this
request, and every label it cites must exist. Throws SummaryOutputError for a malformed reply. */
export function parseSummaryOutput(raw: string, labels: Map<string, SummaryCitation>): Record<SummarySection, SummaryItem[]> {
  const parsed = outputSchema.safeParse(parseJson(raw));
  if (!parsed.success) throw new SummaryOutputError();
  const sections = {} as Record<SummarySection, SummaryItem[]>;
  for (const section of SUMMARY_SECTIONS) {
    const kept: SummaryItem[] = [];
    for (const item of parsed.data[section]) {
      const text = item.text.trim().replace(/\s+/g, " ");
      const cited = [...new Set(item.sources.map((s) => s.trim().toUpperCase()))];
      if (!text || cited.length === 0 || cited.some((s) => !labels.has(s))) continue;
      kept.push({
        text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
        sources: cited.map((s) => labels.get(s) as SummaryCitation),
        origin: "ai",
      });
      if (kept.length >= MAX_ITEMS) break;
    }
    sections[section] = kept;
  }
  return sections;
}

/* Facts the server knows for certain about what's missing. Added by the server, never the AI. */
export function recordGaps(input: SummaryInput): SummaryItem[] {
  const gaps: string[] = [];
  if (!input.notes) gaps.push("No medical notes are recorded for this patient.");
  if (input.visits.length === 0) gaps.push("You have no visits with this patient on record.");
  gaps.push("Prescriptions and lab or imaging reports aren't recorded in AgentDesk yet.");
  return gaps.map((text) => ({ text, sources: [], origin: "record" }));
}

export function assembleSummary(args: {
  input: SummaryInput;
  sections: Record<SummarySection, SummaryItem[]>;
  generatedAt: Date;
  model: string;
}): PatientSummary {
  const { input, sections } = args;
  return {
    sections: { ...sections, missingOrConflicting: [...recordGaps(input), ...sections.missingOrConflicting] },
    coverage: {
      visits: input.visits.length,
      from: input.visits[0]?.date ?? null,
      to: input.visits.at(-1)?.date ?? null,
      notesIncluded: input.notes !== null,
    },
    generatedAt: args.generatedAt.toISOString(),
    model: args.model,
  };
}
