/* Plans 91 and 93: one staff message with the local model. message → one extraction → the contract → record
lookups → the existing flow (assistant.flow.ts), which checks everything against the database again.

- The model is called at most once, and not at all for a tapped choice or a short answer.
- Every message with a request of its own starts fresh: nothing remembered can fill a gap in it.
- While the contract has something to ask, the result is never a draft.
- Nothing is changed here. A draft is only a proposal, and select.ts decides whether it can be sent.
Never logged: the message, the reply or a name. */
import type { StaffExtraction } from "../../../services/llm/select";
import { settle, type FlowContext } from "../assistant.flow";
import { timeOptions, type NormalizedMessage } from "../assistant.normalize";
import { fixedReply } from "../assistant.replies";
import { checkName, cleanText } from "../extraction/extraction.evidence";
import { readAction } from "../extraction/extraction.intent";
import { extract, type ExtractionMeta } from "../extraction/extraction.request";
import type { RawExtraction } from "../extraction/extraction.schema";
import type { AppointmentRequest, ExtractionResult, Issue, TimeField } from "../extraction/extraction.validate";
import type { ReplyDescriptor, ReplyTemplateKey } from "../reply-descriptor";
import { nameWords } from "../tools/names";
import { readAnswer, type Answer } from "./answer";
import { resolveDoctor, resolvePatient, resolveVisit, type Lookup } from "./resolve";

export type TurnInput = {
  text: string;
  message: NormalizedMessage;
  /* The question the user is answering, if the last reply was one. */
  asked: ReplyDescriptor | undefined;
  signal: AbortSignal;
  onModel: (meta: ExtractionMeta) => void;
};

const changesVisit = (ctx: FlowContext) => ctx.intent === "CANCEL_APPOINTMENT" || ctx.intent === "RESCHEDULE_APPOINTMENT";
const question = (ctx: FlowContext, template: ReplyTemplateKey, choices: string[] = []): ReplyDescriptor => ({ ...fixedReply(template, ctx.language), ...(choices.length ? { choices } : {}) });
const ask = (ctx: FlowContext, template: ReplyTemplateKey, lookup: Lookup): ReplyDescriptor => question(ctx, template, lookup.found ? [] : lookup.choices);

function startFresh(ctx: FlowContext): void {
  ctx.state.entities = {};
  ctx.state.draft = undefined;
  ctx.intent = null;
  ctx.messageDate = null;
  ctx.move = undefined;
  ctx.timeOptions = [];
}

/* After the patient became known by a tap or a short answer. What the first message said about the visit may
not all have been remembered (a time, a kind of doctor), so the visit is always shown, even a single one. */
async function continueWithPatient(ctx: FlowContext): Promise<ReplyDescriptor> {
  if (!changesVisit(ctx)) return settle(ctx);
  return (await resolveVisit(ctx, { date: ctx.state.entities.fromDate, unchecked: true })) ?? settle(ctx);
}

/* A tapped choice, already filled in by applyChoice. */
export const continueAfterChoice = (ctx: FlowContext, handle: string): Promise<ReplyDescriptor> => (handle.startsWith("P") ? continueWithPatient(ctx) : settle(ctx));

async function continueWithAnswer(ctx: FlowContext, answer: Answer, asked: ReplyTemplateKey | undefined): Promise<ReplyDescriptor> {
  const e = ctx.state.entities;
  if (answer.kind === "patient") {
    const lookup = await resolvePatient(ctx, answer.name);
    return lookup.found ? continueWithPatient(ctx) : ask(ctx, "question.which_patient", lookup);
  }
  if (answer.kind === "doctor") {
    e.slot = undefined;
    const lookup = await resolveDoctor(ctx, answer.name);
    return lookup.found ? settle(ctx) : ask(ctx, "question.which_doctor", lookup);
  }
  if (asked === "question.which_appointment") {
    const lookup = await resolveVisit(ctx, { date: answer.date, times: answer.times, unchecked: false });
    return lookup ?? settle(ctx);
  }
  e.slot = undefined;
  if (answer.date) {
    e.date = answer.date;
    if (answer.times.length === 0 && asked === "question.which_slot") e.time = undefined;
  }
  if (answer.times.length > 0) e.time = answer.times.length === 1 ? answer.times[0] : undefined;
  ctx.timeOptions = answer.times;
  return settle(ctx);
}

const optionsOf = (time: TimeField | undefined): string[] | undefined => (!time ? undefined : time.status === "resolved" ? [time.time] : [...time.options]);

/* Someone wrote "Dr ..." and the model gave no doctor: which visit is meant isn't fully known. */
const mentionsDoctor = (plain: string) => plain.split(" ").some((w) => nameWords(w).length === 0);

/* Whoever fits the name is shown and has to be tapped, also when it is only one person. */
async function offerPatient(ctx: FlowContext, name: string | null): Promise<ReplyDescriptor> {
  const likely = await resolvePatient(ctx, cleanText(name ?? ""));
  const choices = likely.found ? [ctx.state.entities.patient!] : likely.choices;
  ctx.state.entities.patient = undefined;
  return question(ctx, "question.which_patient", choices);
}

async function act(ctx: FlowContext, request: AppointmentRequest, issues: readonly Issue[], raw: RawExtraction, plain: string): Promise<ReplyDescriptor> {
  const e = ctx.state.entities;
  const open = (...fields: Issue["field"][]) => issues.some((i) => i.reason !== "am_or_pm" && fields.includes(i.field));
  ctx.intent = request.intent;

  const when = request.intent === "BOOK_APPOINTMENT" ? { date: request.date, time: request.time } : request.intent === "RESCHEDULE_APPOINTMENT" ? { date: request.newDate, time: request.newTime } : {};
  e.date = when.date?.date;
  e.time = when.time?.status === "resolved" ? when.time.time : undefined;
  ctx.timeOptions = optionsOf(when.time) ?? [];

  const kind = (() => {
    if (raw.specialization === null || cleanText(raw.specialization) === "") return undefined;
    const checked = checkName(plain, raw.specialization, "specialization");
    return "problem" in checked ? null : checked.name;
  })();
  const doctor = request.doctor || kind ? await resolveDoctor(ctx, request.doctor?.name, kind ?? undefined) : null;

  const patient = request.patient ? await resolvePatient(ctx, request.patient.name) : null;
  if (request.intent !== "BOOK_APPOINTMENT") e.fromDate = request.originalDate?.date;
  if (!patient) {
    /* Plan 94: probably the person named. Offered to tap, even when nobody else has the name. */
    if (!issues.some((i) => i.field === "patient" && i.reason === "unconfirmed")) return question(ctx, "question.which_patient");
    return offerPatient(ctx, raw.patientName);
  }
  if (!patient.found) return ask(ctx, "question.which_patient", patient);

  if (request.intent === "BOOK_APPOINTMENT") {
    if (!doctor?.found || open("doctor", "specialization")) {
      e.doctor = undefined;
      return ask(ctx, "question.which_doctor", doctor ?? (await resolveDoctor(ctx, undefined)));
    }
  } else {
    const visit = await resolveVisit(ctx, {
      date: request.originalDate?.date,
      times: optionsOf(request.originalTime),
      specialization: kind ?? undefined,
      unchecked: open("doctor", "originalDate", "originalTime", "appointment") || kind === null || (cleanText(raw.doctorName ?? "") !== "" && !doctor?.found) || (!request.doctor && mentionsDoctor(plain)),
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

/* Free times, lists and the day summary: they change nothing, but a name still has to be checked and found. */
async function answerRequest(ctx: FlowContext, intent: Extract<ExtractionResult, { outcome: "other_task" }>["intent"], raw: RawExtraction, input: TurnInput, plain: string): Promise<ReplyDescriptor> {
  ctx.intent = intent;
  ctx.messageDate = input.message.date;
  ctx.timeOptions = timeOptions(input.message.time);
  const named = (quote: string | null, role: "patient" | "doctor" | "specialization") => {
    if (quote === null || cleanText(quote) === "") return undefined;
    const checked = checkName(plain, quote, role);
    return "problem" in checked ? null : checked.name;
  };
  if (intent === "CHECK_AVAILABILITY" || intent === "FIND_DOCTOR") {
    const lookup = await resolveDoctor(ctx, named(raw.doctorName, "doctor") ?? undefined, named(raw.specialization, "specialization") ?? undefined);
    if (intent === "FIND_DOCTOR") {
      const choices = lookup.found ? [ctx.state.entities.doctor!] : lookup.choices;
      return { ...fixedReply("answer.doctors", ctx.language, { count: choices.length }), ...(choices.length ? { choices } : {}) };
    }
    if (!lookup.found) return ask(ctx, "question.which_doctor", lookup);
  }
  if (intent === "LIST_APPOINTMENTS") {
    const patient = named(raw.patientName, "patient");
    if (patient === null) {
      const checked = checkName(plain, raw.patientName ?? "", "patient");
      return "problem" in checked && checked.problem === "unconfirmed" ? offerPatient(ctx, raw.patientName) : question(ctx, "question.which_patient");
    }
    if (patient !== undefined) {
      const lookup = await resolvePatient(ctx, patient);
      if (!lookup.found) return ask(ctx, "question.which_patient", lookup);
    }
  }
  return settle(ctx);
}

export async function runExtractionTurn(ctx: FlowContext, staff: StaffExtraction, input: TurnInput): Promise<ReplyDescriptor> {
  const plain = cleanText(input.text);
  const pending = ctx.intent !== null && input.asked !== undefined;
  const answer = pending ? readAnswer(input.asked!.template, input.text, ctx.today) : null;
  if (answer) {
    ctx.messageDate = null;
    return continueWithAnswer(ctx, answer, input.asked!.template);
  }

  const { result, raw, meta } = await extract(staff.provider, input.text, ctx.today, { signal: input.signal, maxTokens: staff.maxTokens, temperature: staff.temperature });
  input.onModel(meta);
  if (input.message.language === null) ctx.language = raw.language;

  if (result.outcome === "clarify" && result.request === null) {
    /* Not understood. A question that is still open is asked again, unless the message refused or asked
    for something that isn't clear. */
    const action = readAction(plain);
    if (pending && !input.message.help && raw.intent === "UNCLEAR" && "problem" in action && action.problem === "missing") return { ...input.asked!, language: ctx.language };
    startFresh(ctx);
    return fixedReply(input.message.help ? "answer.help" : "question.rephrase", ctx.language);
  }
  startFresh(ctx);
  if (result.outcome === "unsupported") return fixedReply(input.message.medical ? "refused.medical" : "refused.out_of_scope", ctx.language);
  if (result.outcome === "other_task") return answerRequest(ctx, result.intent, raw, input, plain);
  if (result.request === null) return fixedReply("question.rephrase", ctx.language);
  return act(ctx, result.request, result.outcome === "valid" ? [] : result.issues, raw, plain);
}
