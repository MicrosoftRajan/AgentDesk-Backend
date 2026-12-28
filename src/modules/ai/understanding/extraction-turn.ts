/* Plans 91 and 93: one staff message with the local model. message → one extraction → the contract → record
lookups → the existing flow (assistant.flow.ts), which checks everything against the database again.

- The model is called at most once, and not at all for a tapped choice, a short answer or a follow-up.
- Every message with a request of its own starts fresh: nothing remembered can fill a gap in it.
- While the contract has something to ask, the result is never a draft.
- A message about the open request (a correction, "rehne do", "haan") is read by follow-up.ts, without the
  model. When it isn't one of those, what was open is dropped (plan 95).
- Nothing is changed here. A draft is only a proposal, and select.ts decides whether it can be sent.
Plan 98: patient-turn.ts uses the parts that don't depend on who is asking.
Never logged: the message, the reply or a name. */
import type { StaffExtraction } from "../../../services/llm/select";
import { settle, type FlowContext } from "../assistant.flow";
import { timeOptions, type NormalizedMessage } from "../assistant.normalize";
import { fixedReply } from "../assistant.replies";
import { checkName, cleanText } from "../extraction/extraction.evidence";
import { readAction, type Action } from "../extraction/extraction.intent";
import { extract, type ExtractionMeta } from "../extraction/extraction.request";
import type { RawExtraction } from "../extraction/extraction.schema";
import type { AppointmentRequest, DateField, ExtractionResult, Issue, TimeField } from "../extraction/extraction.validate";
import type { ReplyDescriptor, ReplyTemplateKey } from "../reply-descriptor";
import { resolveHandle } from "../tools/handles";
import { matchByName, nameWords } from "../tools/names";
import { readAnswer, readName, type Answer, type When } from "./answer";
import { readFollowUp, type FollowUp } from "./follow-up";
import { resolveDoctor, resolvePatient, resolveVisit, type Lookup } from "./resolve";

export type TurnInput = {
  text: string;
  message: NormalizedMessage;
  /* The question the user is answering, if the last reply was one. */
  asked: ReplyDescriptor | undefined;
  /* The draft on the screen, if the last reply was one. */
  shown: ReplyDescriptor["draft"];
  signal: AbortSignal;
  /* Just before the model is asked: from here on, what was open can't be relied on. */
  onUnread: () => void;
  /* Codes for the log line, never text. */
  note: (code: string) => void;
  onModel: (meta: ExtractionMeta) => void;
};

const changesVisit = (ctx: FlowContext) => ctx.intent === "CANCEL_APPOINTMENT" || ctx.intent === "RESCHEDULE_APPOINTMENT";
export const question = (ctx: FlowContext, template: ReplyTemplateKey, choices: string[] = []): ReplyDescriptor => ({ ...fixedReply(template, ctx.language), ...(choices.length ? { choices } : {}) });
export const ask = (ctx: FlowContext, template: ReplyTemplateKey, lookup: Lookup): ReplyDescriptor => question(ctx, template, lookup.found ? [] : lookup.choices);

export function startFresh(ctx: FlowContext): void {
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

/* ---- Follow-ups (plan 95) ------------------------------------------------------------------------ */

const INTENT_OF = { book: "BOOK_APPOINTMENT", reschedule: "RESCHEDULE_APPOINTMENT", cancel: "CANCEL_APPOINTMENT" } as const satisfies Record<string, Action>;
const isAction = (intent: FlowContext["intent"]): intent is Action => intent === "BOOK_APPOINTMENT" || changesVisit({ intent } as FlowContext);

/* The request behind the draft on the screen. A locked draft isn't saved as one, but its handles are known. */
function reopen(ctx: FlowContext, draft: NonNullable<ReplyDescriptor["draft"]>): void {
  startFresh(ctx);
  const slot = resolveHandle(ctx.state, draft.slot, "slot");
  ctx.intent = INTENT_OF[draft.action];
  ctx.state.entities = {
    ...(draft.patient ? { patient: draft.patient } : {}), doctor: draft.doctor,
    ...(draft.appointment ? { appointment: draft.appointment } : {}), ...(slot ? { slot: draft.slot, date: slot.date, time: slot.startTime } : {}),
  };
}

/* Null: there was nothing yet to compare with. */
const sameWhen = (said: When, is: { date?: string; time?: string }): boolean | null => {
  const checks = [said.date && is.date ? said.date === is.date : null, said.times.length > 0 && is.time ? said.times.includes(is.time) : null].filter((x) => x !== null);
  return checks.length === 0 ? null : checks.every(Boolean);
};

async function correctWhen(ctx: FlowContext, f: Extract<FollowUp, { kind: "when" }>, asked: ReplyTemplateKey | undefined): Promise<ReplyDescriptor> {
  const e = ctx.state.entities;
  const slot = resolveHandle(ctx.state, e.slot, "slot");
  const wanted = { date: slot?.date ?? e.date, time: slot?.startTime ?? e.time };
  /* The new day or time; without `next` it is asked for again. */
  const setNew = (next: When | null) => {
    e.slot = undefined;
    e.date = next && !next.date ? wanted.date : next?.date;
    e.time = next && next.times.length === 0 ? wanted.time : next?.times.length === 1 ? next.times[0] : undefined;
    ctx.timeOptions = next?.times ?? [];
    return settle(ctx);
  };
  const showVisits = (said: { date?: string; times?: string[] }) => {
    e.doctor = undefined; // the old visit's doctor
    e.fromDate = said.date;
    return resolveVisit(ctx, { ...said, unchecked: true });
  };

  if (ctx.intent === "CANCEL_APPOINTMENT") return (await showVisits(f.next)) ?? settle(ctx);
  if (ctx.intent === "BOOK_APPOINTMENT") return setNew(f.old && sameWhen(f.old, wanted) === false ? null : f.next);

  /* A move has two sides. The one that holds the rejected value is changed. */
  const visit = resolveHandle(ctx.state, e.appointment, "appointment");
  const [row] = visit ? await ctx.reader.appointments([visit.id]) : [];
  const [isOld, isNew] = f.old ? [sameWhen(f.old, { date: row?.date ?? e.fromDate, time: row?.startTime }) === true, sameWhen(f.old, wanted) === true] : [asked === "question.which_appointment", asked === "question.which_date" || asked === "question.which_slot"];
  if (isNew && !isOld) return setNew(f.next);
  if (isOld && !isNew) {
    Object.assign(e, { slot: undefined, ...wanted });
    return (await showVisits(f.next)) ?? settle(ctx);
  }
  /* Neither or both: nothing of it is kept. */
  Object.assign(e, { slot: undefined, date: undefined, time: undefined });
  return f.old ? ((await showVisits({})) ?? settle(ctx)) : settle(ctx);
}

/* Null: it can't be told who is meant. */
async function correctName(ctx: FlowContext, f: Extract<FollowUp, { kind: "name" }>, asked: ReplyTemplateKey | undefined): Promise<ReplyDescriptor | null> {
  const e = ctx.state.entities;
  const [patient, doctor] = [resolveHandle(ctx.state, e.patient, "patient"), resolveHandle(ctx.state, e.doctor, "doctor")];
  const [[patientRow], [doctorRow]] = await Promise.all([patient ? ctx.reader.patients([patient.id]) : [], doctor ? ctx.reader.doctors([doctor.id]) : []]);
  const was = (row: { fullName: string } | undefined) => f.old !== null && row !== undefined && matchByName([row], (r) => r.fullName, f.old).length > 0;
  const [wasPatient, wasDoctor] = [was(patientRow), was(doctorRow)];
  const role = f.role ?? (wasPatient !== wasDoctor ? (wasPatient ? "patient" : "doctor") : wasPatient ? null : asked === "question.which_patient" ? "patient" : asked === "question.which_doctor" ? "doctor" : null);
  const name = role && readName(f.next, role);
  /* A patient only acts on their own visits, so there is no other person to change to (plan 98). */
  if (ctx.role === "patient" && role === "patient") {
    startFresh(ctx);
    return fixedReply("refused.not_allowed", ctx.language);
  }
  if (!role || !name || name.kind === "when") return null;

  const slot = resolveHandle(ctx.state, e.slot, "slot");
  if (role === "patient") {
    e.fromDate = undefined;
    e.appointment = undefined;
    if (changesVisit(ctx)) e.doctor = undefined;
    return offerPatient(ctx, name.name);
  }
  if (slot) Object.assign(e, { slot: undefined, date: slot.date, time: slot.startTime });
  const lookup = await resolveDoctor(ctx, name.name);
  /* For a visit that exists, the doctor only says which one. */
  if (changesVisit(ctx)) return (await resolveVisit(ctx, { unchecked: true })) ?? settle(ctx);
  if (lookup.found && (f.old === null || !doctorRow || wasDoctor)) return settle(ctx);
  const choices = lookup.found ? [e.doctor!] : lookup.choices;
  e.doctor = undefined;
  return question(ctx, "question.which_doctor", choices);
}

/* The reply to a message about the open request, or null when it is something else. */
async function continueOpen(ctx: FlowContext, input: TurnInput): Promise<ReplyDescriptor | null> {
  const intent = input.shown ? INTENT_OF[input.shown.action] : ctx.intent;
  const asked = input.shown ? undefined : input.asked?.template;
  if (!isAction(intent) || (!input.shown && !asked)) return null;
  const f = readFollowUp(input.text, ctx.today, { intent, afterDraft: input.shown !== undefined });
  if (f?.kind === "withdraw") {
    input.note("withdrawn");
    startFresh(ctx);
    return fixedReply("answer.help", ctx.language);
  }
  const answer = f || input.shown ? null : readAnswer(asked, input.text, ctx.today);
  if (answer) {
    input.note("answer");
    ctx.messageDate = null;
    return continueWithAnswer(ctx, answer, asked);
  }
  if (!f) return null;
  if (input.shown) reopen(ctx, input.shown);
  ctx.messageDate = null;
  ctx.timeOptions = [];
  if (f.kind === "yes" || f.kind === "small_talk") {
    input.note(f.kind);
    /* The draft is checked against the database again and shown again. It isn't sent. */
    return input.shown ? settle(ctx) : { ...input.asked!, language: ctx.language };
  }
  const reply = f.kind === "when" ? await correctWhen(ctx, f, asked) : await correctName(ctx, f, asked);
  if (reply) input.note(f.kind === "when" ? "corrected_when" : "corrected_name");
  return reply;
}

export const optionsOf = (time: TimeField | undefined): string[] | undefined => (!time ? undefined : time.status === "resolved" ? [time.time] : [...time.options]);

/* Someone wrote "Dr ..." and the model gave no doctor: which visit is meant isn't fully known. */
const mentionsDoctor = (plain: string) => plain.split(" ").some((w) => nameWords(w).length === 0);

/* Whoever fits the name is shown and has to be tapped, also when it is only one person. */
async function offerPatient(ctx: FlowContext, name: string | null): Promise<ReplyDescriptor> {
  const likely = await resolvePatient(ctx, cleanText(name ?? ""));
  const choices = likely.found ? [ctx.state.entities.patient!] : likely.choices;
  ctx.state.entities.patient = undefined;
  return question(ctx, "question.which_patient", choices);
}

/* The kind of doctor the message really names. Null: the model gave one that isn't there. */
export const kindOfDoctor = (raw: RawExtraction, plain: string): string | null | undefined => {
  if (raw.specialization === null || cleanText(raw.specialization) === "") return undefined;
  const checked = checkName(plain, raw.specialization, "specialization");
  return "problem" in checked ? null : checked.name;
};

/* The day and time the person wants to come. For a cancel there is none. */
type Wanted = { intent: "BOOK_APPOINTMENT"; date?: DateField; time?: TimeField } | { intent: "RESCHEDULE_APPOINTMENT"; newDate?: DateField; newTime?: TimeField } | { intent: "CANCEL_APPOINTMENT" };
export function rememberWhen(ctx: FlowContext, request: Wanted): void {
  const when = request.intent === "BOOK_APPOINTMENT" ? { date: request.date, time: request.time } : request.intent === "RESCHEDULE_APPOINTMENT" ? { date: request.newDate, time: request.newTime } : {};
  ctx.state.entities.date = when.date?.date;
  ctx.state.entities.time = when.time?.status === "resolved" ? when.time.time : undefined;
  ctx.timeOptions = optionsOf(when.time) ?? [];
}

async function act(ctx: FlowContext, request: AppointmentRequest, issues: readonly Issue[], raw: RawExtraction, plain: string): Promise<ReplyDescriptor> {
  const e = ctx.state.entities;
  const open = (...fields: Issue["field"][]) => issues.some((i) => i.reason !== "am_or_pm" && fields.includes(i.field));
  ctx.intent = request.intent;

  rememberWhen(ctx, request);

  const kind = kindOfDoctor(raw, plain);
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
export async function answerRequest(ctx: FlowContext, intent: Extract<ExtractionResult, { outcome: "other_task" }>["intent"], raw: RawExtraction, input: Pick<TurnInput, "message">, plain: string): Promise<ReplyDescriptor> {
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
  if (intent === "LIST_APPOINTMENTS" && ctx.role !== "patient") {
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

/* A follow-up or a short answer. Null: the message has to be read like a new one. */
export async function continueWithoutModel(ctx: FlowContext, input: TurnInput): Promise<ReplyDescriptor | null> {
  const open = await continueOpen(ctx, input);
  if (open || isAction(ctx.intent) || ctx.intent === null || !input.asked) return open;
  /* Free times or a list: a short answer goes on. */
  const answer = readAnswer(input.asked.template, input.text, ctx.today);
  if (!answer) return null;
  ctx.messageDate = null;
  return continueWithAnswer(ctx, answer, input.asked.template);
}

export async function runExtractionTurn(ctx: FlowContext, staff: StaffExtraction, input: TurnInput): Promise<ReplyDescriptor> {
  const plain = cleanText(input.text);
  const open = await continueWithoutModel(ctx, input);
  if (open) return open;

  input.onUnread();
  const { result, raw, meta } = await extract(staff.provider, input.text, ctx.today, { signal: input.signal, maxTokens: staff.maxTokens, temperature: staff.temperature });
  input.onModel(meta);
  for (const i of result.outcome === "clarify" ? result.issues : []) input.note(`${i.field}:${i.reason}`);
  if (input.message.language === null) ctx.language = raw.language;

  if (result.outcome === "clarify" && result.request === null) {
    /* Not understood, and it may have taken something back: nothing stays open. */
    startFresh(ctx);
    return fixedReply(input.message.help ? "answer.help" : "question.rephrase", ctx.language);
  }
  startFresh(ctx);
  if (result.outcome === "unsupported") return fixedReply(input.message.medical ? "refused.medical" : "refused.out_of_scope", ctx.language);
  if (result.outcome === "other_task") return answerRequest(ctx, result.intent, raw, input, plain);
  if (result.request === null) return fixedReply("question.rephrase", ctx.language);
  return act(ctx, result.request, result.outcome === "valid" ? [] : result.issues, raw, plain);
}
