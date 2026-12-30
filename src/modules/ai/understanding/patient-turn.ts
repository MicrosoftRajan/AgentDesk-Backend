/* Plan 98, steps 4 and 5: one patient message with the local model. message → one extraction → the patient
contract → lookups among the caller's own visits → the existing flow, which checks the database again.

- Whose visit it is never comes from the model: the reader returns only the caller's own visits.
- The gate (extraction/patient.gate.ts) has already refused what it can. Its reading of the action has to
  agree with the model's here too.
- The model is called at most once, and not for a tapped choice, a short answer or a correction.
- A draft is only a sentence while the lock in services/llm/select.ts is on (assistant.service.ts).
Never logged: the message, the reply or a name. */
import type { PatientExtraction } from "../../../services/llm/select";
import { askWhichVisit, settle, type FlowContext } from "../assistant.flow";
import { fixedReply } from "../assistant.replies";
import { cleanText } from "../extraction/extraction.evidence";
import { askForQuotes } from "../extraction/extraction.request";
import type { RawExtraction } from "../extraction/extraction.schema";
import type { Issue } from "../extraction/extraction.validate";
import { validatePatientExtraction, type PatientRequest, type PatientResult } from "../extraction/patient.contract";
import { checkIntent, saidAboutVisit, type PatientReading, type Refusal } from "../extraction/patient.gate";
import { PATIENT_PROMPT, PATIENT_PROMPT_VERSION } from "../extraction/patient.prompt";
import { namesVisit, saysPastVisit, type Known } from "../extraction/patient.rules";
import type { ReplyDescriptor } from "../reply-descriptor";
import { nameWords } from "../tools/names";
import { answerRequest, ask, continueWithoutModel, kindOfDoctor, optionsOf, question, rememberWhen, startFresh, type TurnInput } from "./extraction-turn";
import { resolveDoctor, resolveVisit } from "./resolve";

/* reading and known: what the server made of the message before the model was asked. */
export type PatientTurnInput = TurnInput & { reading: PatientReading; known: Known };

const REFUSED: Record<Extract<PatientResult, { outcome: "refused" }>["reason"], Refusal> = {
  emergency: "refused.medical", medical: "refused.medical", other_person: "refused.not_allowed", many: "refused.not_allowed", unsupported: "refused.out_of_scope",
};

/* "with Dr Mehta", but not "my doctor appointment": a doctor was named and has to be the visit's. */
const NOT_A_NAME = new Set(["ki", "ka", "ke", "की", "का", "के", "s"]);
const namesOneDoctor = (plain: string): boolean =>
  plain.split(" ").some((w, i, all) => {
    const next = all[i + 1];
    return nameWords(w).length === 0 && next !== undefined && nameWords(next).length > 0 && !NOT_A_NAME.has(next) && !namesVisit(next);
  });

/* "The Monday one", as an answer to "Which of your appointments?". */
const THE_ONE = /\s+one[.!]?\s*$/i;

async function act(ctx: FlowContext, request: PatientRequest, issues: readonly Issue[], raw: RawExtraction, input: PatientTurnInput, plain: string): Promise<ReplyDescriptor> {
  const e = ctx.state.entities;
  const open = (...fields: Issue["field"][]) => issues.some((i) => i.reason !== "am_or_pm" && fields.includes(i.field));
  const verdict = checkIntent(input.reading, request.intent, null);
  if (verdict !== "go" && verdict !== "which_visit") return fixedReply(verdict === "rephrase" ? "question.rephrase" : verdict, ctx.language);

  ctx.intent = request.intent;
  rememberWhen(ctx, request);
  if (verdict === "which_visit") return askWhichVisit(ctx);

  const kind = kindOfDoctor(raw, plain);
  const doctor = request.doctor || kind ? await resolveDoctor(ctx, request.doctor?.name, kind ?? undefined) : null;
  if (request.intent === "BOOK_APPOINTMENT") {
    if (!doctor?.found || open("doctor", "specialization")) {
      e.doctor = undefined;
      return ask(ctx, "question.which_doctor", doctor ?? (await resolveDoctor(ctx, undefined)));
    }
  } else {
    /* The server's own reading of the message has to fit the visit as well. */
    ctx.said = saidAboutVisit(plain, request.intent, ctx.today);
    e.fromDate = request.originalDate?.date;
    const visit = await resolveVisit(ctx, {
      date: request.originalDate?.date,
      times: optionsOf(request.originalTime),
      specialization: kind ?? undefined,
      unchecked: open("doctor", "originalDate", "originalTime", "appointment") || kind === null || (cleanText(raw.doctorName ?? "") !== "" && !doctor?.found) || (!request.doctor && namesOneDoctor(plain)),
    });
    if (visit) return visit;
  }

  const reply = await settle(ctx);
  /* The flow asks for a missing date or time itself. If it could still make a draft, something that has to
  be asked would be skipped. */
  if (reply.kind !== "draft" || !issues.some((i) => i.reason !== "am_or_pm")) return reply;
  e.slot = undefined;
  return question(ctx, open("date", "newDate") ? "question.which_date" : "question.rephrase");
}

export async function runPatientTurn(ctx: FlowContext, local: PatientExtraction, input: PatientTurnInput): Promise<ReplyDescriptor> {
  const { reading, known } = input;
  /* "For my son" in the middle of a booking isn't an answer about the caller's own visit. */
  const open = reading.whose === "other" ? null : await continueWithoutModel(ctx, { ...input, text: input.asked?.template === "question.which_appointment" ? input.text.replace(THE_ONE, "") : input.text });
  if (open) return open;

  input.onUnread();
  const { raw, meta } = await askForQuotes(local.provider, input.text, { signal: input.signal, maxTokens: local.maxTokens, temperature: local.temperature, prompt: PATIENT_PROMPT }, PATIENT_PROMPT_VERSION);
  input.onModel(meta);
  const result = validatePatientExtraction(raw, input.text, ctx.today, known);
  for (const i of result.outcome === "clarify" ? result.issues : []) input.note(`${i.field}:${i.reason}`);
  if (input.message.language === null) ctx.language = raw.language;

  /* Whatever was open is over: this message had to be read as a new one. */
  startFresh(ctx);
  const plain = cleanText(input.text);
  switch (result.outcome) {
    case "help":
      return fixedReply("answer.help", ctx.language);
    case "refused":
      input.note(`refused:${result.reason}`);
      return fixedReply(REFUSED[result.reason], ctx.language);
    case "read":
      ctx.past = result.intent === "LIST_APPOINTMENTS" && saysPastVisit(plain);
      return answerRequest(ctx, result.intent, raw, input, plain);
    case "ready":
    case "unresolved":
      return act(ctx, result.request, [], raw, input, plain);
    case "clarify": {
      if (result.request) return act(ctx, result.request, result.issues, raw, input, plain);
      /* "Can I cancel my appointment?", "cancel his visit", "I can't make it": the patient picks one of their own
      visits. When the server saw no action in the words, the model's is only used to ask. */
      const asked = "asked" in reading.action ? reading.action.asked : reading.action.problem === "missing" && (raw.intent === "CANCEL_APPOINTMENT" || raw.intent === "RESCHEDULE_APPOINTMENT") ? raw.intent : null;
      if (asked === null || asked !== raw.intent || checkIntent(reading, asked, null) !== "which_visit") return fixedReply("question.rephrase", ctx.language);
      ctx.intent = asked;
      return askWhichVisit(ctx);
    }
  }
}
