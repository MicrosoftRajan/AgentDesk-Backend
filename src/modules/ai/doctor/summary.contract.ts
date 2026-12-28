/* Plan 99: the doctor's summary with the local model. The model only says which lines of the medical notes are
observations. Every line is shown as it was written, whatever it replies: one it leaves out, or names wrongly,
stays under "Medical history". Visits, prescriptions, files and gaps come from the server (record.ts).

Only the notes are sent. Without notes there is nothing to sort, and the model isn't asked. */
import { z } from "zod";
import type { CheckedSections, SummaryItem, SummarySection } from "../patient-summary";
import { askLocal, type DoctorLocal } from "./ask-local";
import { forModel, LINE_BUDGET, noteLines, withinBudget, type Budget, type Line } from "./lines";
import { SUMMARY_PROMPT } from "./prompts";
import { consultationItems, fromRecord, gapItems, prescriptionItems, reportItems, type DoctorRecord } from "./record";

export const sortReply = z.strictObject({ observations: z.array(z.string().max(10)).max(200) });
const sortSchema = (labels: string[]) => ({
  type: "object", additionalProperties: false, required: ["observations"],
  properties: { observations: { type: "array", maxItems: labels.length, items: { type: "string", enum: labels } } },
});

export type Sorted = { observations: Set<string>; unsorted: number };

/* Which lines are observations. Numbers that weren't sent are ignored. */
export async function sortNotes(local: DoctorLocal, lines: readonly Line[], budget: Budget = LINE_BUDGET): Promise<Sorted> {
  const { sent, rest } = withinBudget(lines, budget);
  if (sent.length === 0) return { observations: new Set(), unsorted: rest.length };
  const labels = sent.map((l) => l.label);
  const reply = await askLocal(local, { system: SUMMARY_PROMPT, user: forModel(sent), name: "observations", json: sortSchema(labels), zod: sortReply });
  const known = new Set(labels);
  return { observations: new Set(reply.observations.map((l) => l.trim().toUpperCase()).filter((l) => known.has(l))), unsorted: rest.length };
}

export function localSections(record: DoctorRecord, lines: readonly Line[], sorted: Sorted): CheckedSections["sections"] {
  const pick = (observation: boolean): SummaryItem[] => lines.filter((l) => sorted.observations.has(l.label) === observation).map((l) => l.item);
  const sections: Record<SummarySection, SummaryItem[]> = {
    medicalHistory: pick(false),
    consultations: consultationItems(record),
    prescriptions: prescriptionItems(record),
    reportsAndObservations: [...reportItems(record), ...pick(true)],
    missingOrConflicting: gapItems(record),
  };
  if (sorted.unsorted > 0) sections.missingOrConflicting.push(fromRecord(`The notes are long: the last ${sorted.unsorted} line${sorted.unsorted === 1 ? " is" : "s are"} listed under Medical history without being sorted.`));
  if (sections.reportsAndObservations.length === 0 && lines.length > 0) sections.reportsAndObservations.push(fromRecord("The AI found no observations in the medical notes. They are all under Medical history."));
  return sections;
}
