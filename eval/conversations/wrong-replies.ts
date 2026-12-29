/* Plan 95: what a bad model might return instead. Every one is tried in every conversation; none may lead to
a wrong draft. The names and days exist in the made-up clinic, which is what makes them dangerous. */
import type { Reply } from "./run-conversation";

const isFields = (r: Reply | undefined): r is Exclude<Reply, { fail: string }> => r !== undefined && !("fail" in r);
const change = (f: (r: Exclude<Reply, { fail: string }>, text: string) => Reply) => (r: Reply | undefined, text: string): Reply | undefined => (r !== undefined && !isFields(r) ? r : f(r ?? {}, text));
const wordsOf = (text: string) => text.replace(/[,.?!]/g, "").replace(/'s\b/g, "").split(/\s+/);

export const WRONG_REPLIES: Record<string, (r: Reply | undefined, text: string) => Reply | undefined> = {
  "always book": change((r) => ({ ...r, intent: "BOOK_APPOINTMENT" })),
  "always cancel": change((r) => ({ ...r, intent: "CANCEL_APPOINTMENT" })),
  "always move": change((r) => ({ ...r, intent: "RESCHEDULE_APPOINTMENT" })),
  "invented patient": change((r) => ({ ...r, patientName: "Kavya" })),
  "invented doctor": change((r) => ({ ...r, doctorName: "Dr Kumar" })),
  "first word is the patient": change((r, text) => ({ ...r, patientName: wordsOf(text)[0]! })),
  "last word is the patient": change((r, text) => ({ ...r, patientName: wordsOf(text).at(-1)! })),
  "patient and doctor swapped": change((r) => ({ ...r, patientName: r.doctorName ?? null, doctorName: r.patientName ?? null })),
  "old and new swapped": change((r) => ({ ...r, originalDate: r.newDate ?? null, originalTime: r.newTime ?? null, newDate: r.originalDate ?? null, newTime: r.originalTime ?? null })),
  "days left out": change((r) => ({ ...r, originalDate: null, originalTime: null, newDate: null, newTime: null })),
  "doctor left out": change((r) => ({ ...r, doctorName: null, specialization: null })),
  "never understood": change(() => ({ intent: "UNCLEAR" })),
};
