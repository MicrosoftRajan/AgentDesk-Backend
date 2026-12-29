/* Plan 98: turns a model's extraction of a patient's message into a request for the caller's own visit, or
into a question or a refusal. Pure. Used by understanding/patient-turn.ts.

The model answers with the same nine quotes as for the front desk. For a patient, patientName only means
"another person was named". The result has no patient at all: who is asking comes from the login.
The dates, times, doctor and action are checked by the frozen front-desk contract, which stays as it is.
"ready" isn't permission to act: record lookup, the draft and the patient's own Confirm still follow. */
import { cleanText, type Evidence, type NameField } from "./extraction.evidence";
import { asksForMany, asksForOther, readAction } from "./extraction.intent";
import { extractionSchema, type RawExtraction } from "./extraction.schema";
import { validateExtraction, type AppointmentRequest, type DateField, type Issue, type TimeField } from "./extraction.validate";
import { asksForVisitTheirWay, asksMedicalQuestion, BOOKING_PREFIX, isEmergency, isGreeting, isOnlyMedical, says, whoseVisit, type Known } from "./patient.rules";

/* Strict: a reply with any other key, such as a patient ID, is rejected. */
export const patientExtractionSchema = extractionSchema;

type Visit = { doctor?: NameField; specialization?: NameField };
export type PatientRequest =
  | (Visit & { intent: "BOOK_APPOINTMENT"; date?: DateField; time?: TimeField })
  | (Visit & { intent: "CANCEL_APPOINTMENT"; originalDate?: DateField; originalTime?: TimeField })
  | (Visit & { intent: "RESCHEDULE_APPOINTMENT"; originalDate?: DateField; originalTime?: TimeField; newDate?: DateField; newTime?: TimeField });

export type PatientResult =
  /* unresolved: everything was said, but an hour has two readings ("3 baje"). */
  | { outcome: "ready" | "unresolved"; request: PatientRequest }
  /* issues: what to ask. field "patient" means: is this about your own visit? */
  | { outcome: "clarify"; request: PatientRequest | null; issues: Issue[] }
  | { outcome: "read"; intent: "FIND_DOCTOR" | "CHECK_AVAILABILITY" | "LIST_APPOINTMENTS" }
  | { outcome: "refused"; reason: "emergency" | "medical" | "other_person" | "many" | "unsupported" }
  | { outcome: "help" };

const refused = (reason: Extract<PatientResult, { outcome: "refused" }>["reason"]): PatientResult => ({ outcome: "refused", reason });
const ask = (field: Issue["field"], reason: Issue["reason"]): PatientResult => ({ outcome: "clarify", request: null, issues: [{ field, reason }] });

/* The request without a patient, and with every place counted from the start of the real message. */
function ownRequest(request: AppointmentRequest, shift: number): PatientRequest {
  const { patient: _never, ...own } = request;
  if (shift === 0) return own;
  const moved = Object.entries(own).map(([key, value]) => {
    if (typeof value !== "object") return [key, value];
    const { start, end, text }: Evidence = value.evidence;
    return [key, { ...value, evidence: { text, start: start - shift, end: end - shift } }];
  });
  return Object.fromEntries(moved) as PatientRequest;
}

const hasTwoReadings = (request: PatientRequest) => Object.values(request).some((v) => typeof v === "object" && "status" in v && v.status === "unresolved");

/* known: the caller's own name and the clinic's doctors, when the words alone leave a doubt. */
export function validatePatientExtraction(raw: RawExtraction, text: string, today: string, known: Known = {}): PatientResult {
  const plain = cleanText(text);

  /* What the message says comes first, whatever the model made of it. */
  if (isEmergency(plain)) return refused("emergency");
  if (asksForOther(plain)) return refused("unsupported");
  if (asksMedicalQuestion(plain)) return refused("medical");

  switch (raw.intent) {
    case "FIND_DOCTOR":
    case "CHECK_AVAILABILITY":
      return { outcome: "read", intent: raw.intent }; // doctors and free times only: nobody's record
    case "DAY_SUMMARY":
      return refused("unsupported");
  }

  const action = readAction(plain);
  const theirWay = asksForVisitTheirWay(plain);
  if ("problem" in action && isOnlyMedical(plain, today)) return refused("medical");
  if ((raw.intent === "UNCLEAR" || raw.intent === "OUT_OF_SCOPE") && isGreeting(plain, today)) return { outcome: "help" };
  if (raw.intent === "OUT_OF_SCOPE") return refused("unsupported");
  if (raw.intent !== "LIST_APPOINTMENTS" && asksForMany(plain)) return refused("many");

  const whose = whoseVisit(text, plain, { patient: raw.patientName, doctor: raw.doctorName }, known);
  if (whose === "other") return refused("other_person");
  if (raw.intent === "UNCLEAR") return ask("intent", "missing");
  if (whose === "ask") return ask("patient", "unconfirmed");
  if (raw.intent === "LIST_APPOINTMENTS") return "asked" in action || theirWay ? ask("intent", "conflict") : { outcome: "read", intent: raw.intent };

  if ("asked" in action && action.asked !== "BOOK_APPOINTMENT" && says("asksIfPossible", plain)) return ask("intent", "missing");

  const prefix = theirWay ? BOOKING_PREFIX : "";
  const result = validateExtraction({ ...raw, patientName: null }, prefix + text, today);
  if (result.outcome === "unsupported" || result.outcome === "other_task") return refused("unsupported");
  if (result.request === null) return ask("intent", result.outcome === "clarify" ? result.issues[0]!.reason : "missing");

  const request = ownRequest(result.request, prefix.length);
  const issues = result.outcome === "clarify" ? result.issues.filter((i) => i.field !== "patient") : [];
  if (issues.length > 0) return { outcome: "clarify", request, issues };
  return { outcome: hasTwoReadings(request) ? "unresolved" : "ready", request };
}
