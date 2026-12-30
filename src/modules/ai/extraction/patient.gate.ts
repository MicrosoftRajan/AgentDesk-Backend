/* Plan 98 step 2: the server's own reading of a patient's message, whichever model answers it. Pure; logs nothing.

Used twice in a turn (assistant.service.ts):
1. before the model is asked: what can only be refused is refused, and stays on this server;
2. before a reply that could lead to a change or show visits: the model's intent has to agree with the message.
A conversation also has fragments ("Rao", "tomorrow at 5"), so a missing action word is fine while the same
task is open. Cancelling and moving are stricter than booking: they need a clear request, or the patient picks
the visit. */
import type { Intent } from "../assistant.envelope";
import { readMove } from "../assistant.move";
import { normalizeMessage, timeOptions, type DateHint } from "../assistant.normalize";
import { cleanText } from "./extraction.evidence";
import { asksForMany, asksForOther, readAction, type ActionReading } from "./extraction.intent";
import { asksForVisitTheirWay, asksMedicalQuestion, isEmergency, isOnlyMedical, namesDoctor, namesVisit, says, saysPastVisit, titledNames, whoseVisit, type Known, type Whose } from "./patient.rules";

export type Refusal = "refused.medical" | "refused.not_allowed" | "refused.out_of_scope";
export type PatientReading = { plain: string; whose: Whose; action: ActionReading; refusal: Refusal | null };
/* What the message says about the visit it is about. */
export type Said = { date?: string; times: string[]; doctors: string[] };

const isAsked = (action: ActionReading): action is Extract<ActionReading, { asked: unknown }> => "asked" in action;

export function readPatientMessage(text: string, today: string, open: Intent | null, known: Known = {}): PatientReading {
  const plain = cleanText(text);
  const action: ActionReading = asksForVisitTheirWay(plain) ? { asked: "BOOK_APPOINTMENT" } : readAction(plain);
  const whose = whoseVisit(text, plain, { patient: null, doctor: null }, known);
  const refusal = ((): Refusal | null => {
    if (isEmergency(plain) || asksMedicalQuestion(plain)) return "refused.medical";
    if (asksForOther(plain)) return "refused.out_of_scope";
    /* "I have a fever". Not "a doctor for fever", and not the answer to "Which doctor?". */
    if (open === null && !isAsked(action) && !namesDoctor(plain) && isOnlyMedical(plain, today)) return "refused.medical";
    if (isAsked(action) && asksForMany(plain)) return "refused.not_allowed";
    /* "A child specialist for my son" is only a search, so it isn't refused here. */
    if (whose === "other" && (isAsked(action) || namesVisit(plain))) return "refused.not_allowed";
    return null;
  })();
  return { plain, whose, action, refusal };
}

/* which_visit: the patient has to pick one of their own visits first. */
export type Verdict = "go" | "which_visit" | "rephrase" | Refusal;

export function checkIntent(reading: PatientReading, intent: Intent | null, open: Intent | null): Verdict {
  const { action, whose, plain } = reading;
  const changes = intent === "CANCEL_APPOINTMENT" || intent === "RESCHEDULE_APPOINTMENT";
  if (intent !== "BOOK_APPOINTMENT" && intent !== "LIST_APPOINTMENTS" && !changes) return "go";
  if (whose === "other") return "refused.not_allowed";
  if (intent === "LIST_APPOINTMENTS") return whose === "ask" ? "rephrase" : "go";

  if (!isAsked(action) && action.problem !== "missing") return "rephrase"; // "do not cancel", "cancel or move"
  const continues = open === intent;
  if (isAsked(action) && action.asked !== intent) {
    /* "Change it to 5" while a booking is being prepared. "Cancel" never continues another task. */
    const correction = continues && action.asked !== "CANCEL_APPOINTMENT" && !namesVisit(plain);
    if (!correction) return "rephrase";
  }
  if (!changes) return whose === "ask" || saysPastVisit(plain) ? "rephrase" : "go";
  /* "Cancel my previous appointment" must never become a change to the next one. */
  if (whose === "ask" || saysPastVisit(plain) || says("asksIfPossible", plain)) return "which_visit";
  /* Just "cancel" in the middle of a booking or a move: probably that request, not a visit that exists. */
  if (open !== null && !continues && !namesVisit(plain)) return "which_visit";
  return isAsked(action) || continues ? "go" : "which_visit";
}

/* For a move that names one date only, that is the new one, so nothing is said about the visit itself. */
export function saidAboutVisit(plain: string, intent: Intent | null, today: string): Said {
  const day = (hint: DateHint | null) => (hint && hint.kind !== "invalid" ? { date: hint.date } : {});
  const doctors = titledNames(plain);
  if (intent === "CANCEL_APPOINTMENT") {
    const { date, time } = normalizeMessage(plain, today);
    return { ...day(date), times: timeOptions(time), doctors };
  }
  const move = intent === "RESCHEDULE_APPOINTMENT" ? readMove(plain, today) : null;
  return move?.marked ? { ...day(move.original.date), times: timeOptions(move.original.time), doctors } : { times: [], doctors };
}
