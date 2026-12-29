/* Plan 99: a doctor's question about one patient. The model names lines; the server shows them as written, so an
answer can't hold a word that isn't in the record. */
import { z } from "zod";
import type { SummaryItem } from "../patient-summary";
import { askLocal, type DoctorLocal } from "./ask-local";
import { allLines, forModel, LINE_BUDGET, withinBudget, type Budget, type Line } from "./lines";
import { maskPersonal } from "./mask";
import { QUESTION_PROMPT } from "./prompts";
import { asksAboutPerson, hasWord, mentions, refusalFor, searchWords, topicsOf, wantsPrescriptions, type Refusal, type Topic } from "./question.rules";
import type { DoctorRecord } from "./record";

export const ANSWER_LINES = 8;
/* Lines the server adds itself for an allergy or medicine question. */
const ADDED_LINES = 20;

export const questionReply = z.strictObject({ kind: z.enum(["found", "not_found"]), lines: z.array(z.string().max(10)).max(100) });
const questionSchema = (labels: string[]) => ({
  type: "object", additionalProperties: false, required: ["kind", "lines"],
  properties: { kind: { type: "string", enum: ["found", "not_found"] }, lines: { type: "array", maxItems: ANSWER_LINES, items: { type: "string", enum: labels } } },
});

export type Answer = { kind: "found" | "not_found" | "refused"; message: string; items: SummaryItem[] };
/* For the evaluation: what the model chose, and what was shown. */
export type AnswerTrace = { chosen: string[]; shown: string[] };

export const REFUSALS: Record<Refusal, string> = {
  advice: "I can't diagnose, suggest treatment or judge what is safe. I can only find what is written in this patient's record.",
  change: "I can't change anything. Use the visit screen to edit notes or prescriptions.",
  other_person: "I can only answer about the patient open on this screen. Open the other patient's record to ask about them.",
  not_the_record: "I can only answer questions about this patient's record.",
};
const FOUND = "From the record of the patient on this screen:";
const NOT_FOUND = "I couldn't find this in the record you can see. It may still apply to the patient.";
const NOTES_INSTEAD = "I'm not sure which line answers this. All the notes of the patient on this screen are included:";

export const refuse = (question: string, record: DoctorRecord): Answer | null => {
  const why = refusalFor(question, record.personal);
  return why === null ? null : { kind: "refused", message: REFUSALS[why], items: [] };
};

export async function answerQuestion(local: DoctorLocal, record: DoctorRecord, question: string, previous: readonly string[] = [], options: { budget?: Budget; trace?: (t: AnswerTrace) => void } = {}): Promise<Answer> {
  const lines = allLines(record).filter((l) => l.kind !== "about" || asksAboutPerson(question));
  const { sent, rest } = withinBudget(lines, options.budget ?? LINE_BUDGET);
  const clean = (text: string) => maskPersonal(text.replace(/\s+/g, " ").trim(), record.personal);
  /* An earlier question that was refused never reaches the model either. */
  const earlier = previous.filter((q) => refusalFor(q, record.personal) === null).map(clean);
  const user = [forModel(sent), ...(earlier.length > 0 ? [`Earlier questions: ${earlier.join(" | ")}`] : []), `Question: ${clean(question)}`].join("\n");
  const reply = await askLocal(local, { system: QUESTION_PROMPT, user, name: "answer", json: questionSchema(sent.map((l) => l.label)), zod: questionReply });

  const byLabel = new Map(sent.map((l) => [l.label, l]));
  const chosen = [...new Set(reply.lines.map((l) => l.trim().toUpperCase()))].filter((l) => byLabel.has(l)).slice(0, ANSWER_LINES);
  const show = new Set<Line>(reply.kind === "found" ? chosen.map((l) => byLabel.get(l)!) : []);

  /* The server looks for allergies and medicines itself, in every line, also those that didn't fit. */
  const topics = topicsOf(question);
  const withPrescriptions = wantsPrescriptions(question);
  for (const topic of topics) lines.filter((l) => (l.kind === "note" || (topic === "medicine" && l.kind === "prescription" && (withPrescriptions || mentions("allergy", l.text)))) && mentions(topic, l.text)).slice(0, ADDED_LINES).forEach((l) => show.add(l));
  /* Nothing yet: look for the question's own words. */
  if (show.size === 0) {
    const words = searchWords(clean(question));
    lines.filter((l) => l.kind !== "about" && hasWord(l.masked, words)).slice(0, ANSWER_LINES).forEach((l) => show.add(l));
  }
  /* An allergy can be written in words nobody listed ("Brufen se chehra sooj jata hai"), and the model can name
  the wrong line. Unless a line that is shown says it in so many words, the doctor gets all the notes. For
  medicines, a prescription the model chose is an answer too. */
  const settled = (topic: Topic) =>
    [...show].some((l) => (l.kind === "note" && mentions(topic, l.text)) || (topic === "medicine" && l.kind === "prescription" && reply.kind === "found" && chosen.includes(l.label)));
  const notesInstead = topics.every(settled) ? [] : lines.filter((l) => l.kind === "note" && !show.has(l));
  const uncertain = notesInstead.length > 0;
  notesInstead.slice(0, ADDED_LINES).forEach((l) => show.add(l));

  const items = lines.filter((l) => show.has(l)); // in the record's order
  options.trace?.({ chosen: reply.kind === "found" ? chosen : [], shown: items.map((l) => l.label) });
  const incomplete = rest.length > 0 || notesInstead.length > ADDED_LINES ? " The record is long and wasn't searched completely." : "";
  if (items.length === 0) return { kind: "not_found", message: NOT_FOUND + incomplete, items: [] };
  return { kind: "found", message: (uncertain ? NOTES_INSTEAD : FOUND) + incomplete, items: items.map((l) => l.item) };
}
