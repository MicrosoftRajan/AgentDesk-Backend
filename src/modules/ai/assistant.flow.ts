/* Plan 70d §5: decides the reply once the model has said what it can (docs/09 §9). Deterministic.

Given the intent and the remembered entities (handles only), it asks for what is missing, runs the
read the next step needs (free times, a patient's upcoming visits), and builds a draft only after
checking it against the database again:
- book: the patient exists (front desk), the doctor is active, the slot is still free;
- reschedule: the appointment is scheduled and upcoming, the new slot is the same doctor's, free, and
  not its current time;
- cancel: the appointment is scheduled and upcoming.
Anything that fails becomes a question with fresh choices, never a draft. A tapped choice comes here
directly, with no model call. Every reply is a ReplyDescriptor: no text is built here. */
import type { Intent } from "./assistant.envelope";
import type { Language } from "./assistant.normalize";
import { isFrontDesk, matchSlot, nearestTimes } from "./assistant.decision";
import type { ReplyDescriptor, ReplyTemplateKey } from "./reply-descriptor";
import { REPLY_TEMPLATES } from "./reply-descriptor";
import type { Said } from "./extraction/patient.gate";
import { sameName } from "./extraction/patient.rules";
import { MAX_ROWS, type AppointmentRow } from "./tools/clinic";
import { assignHandle, resolveHandle } from "./tools/handles";
import { resolveDate, type ToolContext } from "./tools/registry";
import type { ToolName } from "./tools/specs";

export type FlowContext = ToolContext & {
  intent: Intent | null;
  language: Language;
  /* Times the user asked for in this message (two for an ambiguous hour). */
  timeOptions: string[];
  /* Plan 98, patients only: what the message says about the visit to cancel or move. */
  said?: Said;
  /* Runs a read the flow needs itself, recording it in the request metrics. */
  track: <T>(name: ToolName, run: () => Promise<T>) => Promise<T>;
};

const MAX_CHOICES = 10;

function reply(ctx: FlowContext, template: ReplyTemplateKey, extra: Partial<Pick<ReplyDescriptor, "args" | "choices" | "draft">> = {}): ReplyDescriptor {
  const args = extra.args ? Object.fromEntries(Object.entries(extra.args).filter(([, v]) => v !== undefined)) : undefined;
  return {
    v: 1,
    kind: REPLY_TEMPLATES[template],
    template,
    language: ctx.language,
    ...(args && Object.keys(args).length ? { args } : {}),
    ...(extra.choices && extra.choices.length ? { choices: extra.choices.slice(0, MAX_CHOICES) } : {}),
    ...(extra.draft ? { draft: extra.draft } : {}),
  };
}

const lastReadOf = (ctx: FlowContext, tool: string) => (ctx.lastRead?.tool === tool ? ctx.lastRead.handles : []);

/* The front desk needs a patient for a booking; with one search result it is taken, with several the
user picks. */
function askPatient(ctx: FlowContext): ReplyDescriptor {
  return reply(ctx, "question.which_patient", { choices: lastReadOf(ctx, "find_patient") });
}

function askDoctor(ctx: FlowContext): ReplyDescriptor {
  return reply(ctx, "question.which_doctor", { choices: lastReadOf(ctx, "search_doctors") });
}

/* The slot already chosen still fits what this message says. A time or day the user says wins over the
slot the model picked: it is only shown part of the day (plan 94). A tapped slot comes with neither. */
function fitsMessage(ctx: FlowContext, slot: { date: string; startTime: string }): boolean {
  if (ctx.timeOptions.length > 0 && !ctx.timeOptions.includes(slot.startTime)) return false;
  const when = ctx.messageDate ? resolveDate(ctx, {}, false) : null;
  return !when || ("date" in when && when.date === slot.date);
}

/* A free slot for the doctor on the remembered date, or the question that gets one. Every free time is
compared with the time asked for; only the choices are limited. */
async function slotFor(ctx: FlowContext, doctorHandle: string, exclude?: { date: string; startTime: string }): Promise<{ slot: string } | { ask: ReplyDescriptor }> {
  const { state } = ctx;
  const doctor = resolveHandle(state, doctorHandle, "doctor")!;
  const current = resolveHandle(state, state.entities.slot, "slot");
  if (current && current.doctorId === doctor.id && fitsMessage(ctx, current) && !(exclude && exclude.date === current.date && exclude.startTime === current.startTime)) {
    return { slot: state.entities.slot! };
  }
  const when = resolveDate(ctx, {}, false);
  if (!when) return { ask: reply(ctx, "question.which_date") };
  if ("outside" in when) return { ask: reply(ctx, "question.which_date", { args: { date: when.outside } }) };
  state.entities.date = when.date;
  state.entities.slot = undefined;

  const times = (await ctx.track("check_free_times", () => ctx.reader.freeSlots(doctor.id, when.date)))
    .filter((t) => !(exclude && exclude.date === when.date && exclude.startTime === t));
  if (times.length === 0) return { ask: reply(ctx, "question.which_date", { args: { doctor: doctorHandle, date: when.date, count: 0 } }) };

  const wanted = ctx.timeOptions.length ? ctx.timeOptions : state.entities.time ? [state.entities.time] : [];
  const hit = matchSlot(times, wanted);
  const slot = (startTime: string) => assignHandle(state, { type: "slot", doctorId: doctor.id, date: when.date, startTime });
  if (hit) {
    state.entities.slot = slot(hit);
    return { slot: state.entities.slot };
  }
  /* "8 baje" with 08:00 and 20:00 both free: only those two. */
  const both = times.filter((t) => wanted.includes(t));
  const asked = wanted.length === 1 ? wanted[0] : undefined;
  return { ask: reply(ctx, "question.which_slot", { args: { doctor: doctorHandle, date: when.date, time: asked }, choices: (both.length > 1 ? both : nearestTimes(times, wanted, MAX_CHOICES)).map(slot) }) };
}

/* ---- A patient's own visits (plan 98) --------------------------------------------------------------- */

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/* Scheduled, and not started yet: the appointment API refuses the others. */
export function notStarted(ctx: FlowContext, row: AppointmentRow): boolean {
  if (row.status !== "scheduled" || row.date < ctx.today) return false;
  return row.date > ctx.today || minutesOf(row.startTime) > ctx.reader.now().minutes;
}

function fitsWhatWasSaid({ said }: FlowContext, row: AppointmentRow): boolean {
  if (!said) return true;
  if (said.date && said.date !== row.date) return false;
  if (said.times.length > 0 && !said.times.includes(row.startTime)) return false;
  return said.doctors.length === 0 || said.doctors.some((d) => row.doctorName.split(" ").some((w) => sameName(w, d)));
}

/* Read as the caller, so only their own visits can be in it. */
async function ownVisits(ctx: FlowContext): Promise<Array<{ handle: string; row: AppointmentRow }>> {
  const rows = await ctx.track("list_appointments", () => ctx.reader.listAppointments({ upcomingOnly: true }));
  return rows.filter((row) => notStarted(ctx, row)).slice(0, MAX_ROWS).map((row) => {
    assignHandle(ctx.state, { type: "doctor", id: row.doctorId });
    return { row, handle: assignHandle(ctx.state, { type: "appointment", id: row.id }) };
  });
}

const askVisit = (ctx: FlowContext, visits: ReadonlyArray<{ handle: string }>) =>
  reply(ctx, "question.which_appointment", visits.length > 0 ? { choices: visits.map((v) => v.handle) } : { args: { count: 0 } });

/* The patient picks the visit, even when there is only one: the message left a doubt. */
export async function askWhichVisit(ctx: FlowContext): Promise<ReplyDescriptor> {
  ctx.state.entities.appointment = undefined;
  return askVisit(ctx, await ownVisits(ctx));
}

/* The remembered visit, or the only one that fits the message. A visit that doesn't fit is offered, never taken. */
async function ownAppointmentFor(ctx: FlowContext): Promise<{ handle: string } | { ask: ReplyDescriptor }> {
  const e = ctx.state.entities;
  const chosen = resolveHandle(ctx.state, e.appointment, "appointment");
  const [row] = chosen ? await ctx.reader.appointments([chosen.id]) : [];
  if (row && notStarted(ctx, row) && fitsWhatWasSaid(ctx, row)) return { handle: e.appointment! };
  e.appointment = undefined;

  const visits = await ownVisits(ctx);
  const fitting = visits.filter((v) => fitsWhatWasSaid(ctx, v.row));
  if (fitting.length !== 1) return { ask: askVisit(ctx, fitting.length > 0 ? fitting : visits) };
  e.appointment = fitting[0]!.handle;
  return { handle: e.appointment };
}

/* The appointment a reschedule or cancel is about: remembered, the only match, or a choice. */
async function appointmentFor(ctx: FlowContext): Promise<{ handle: string } | { ask: ReplyDescriptor }> {
  if (ctx.role === "patient") return ownAppointmentFor(ctx);
  const { state } = ctx;
  const today = ctx.today;
  const usable = async (handle: string | undefined) => {
    const target = resolveHandle(state, handle, "appointment");
    if (!target) return false;
    const [row] = await ctx.reader.appointments([target.id]);
    return !!row && row.status === "scheduled" && row.date >= today;
  };
  if (await usable(state.entities.appointment)) return { handle: state.entities.appointment! };
  state.entities.appointment = undefined;

  let candidates = lastReadOf(ctx, "list_appointments");
  if (candidates.length === 0) {
    const patient = resolveHandle(state, state.entities.patient, "patient");
    if (!patient) return isFrontDesk(ctx.role) ? { ask: askPatient(ctx) } : { ask: reply(ctx, "question.which_appointment") };
    const rows = await ctx.track("list_appointments", () => ctx.reader.listAppointments({ patientId: patient.id, upcomingOnly: true }));
    candidates = rows.slice(0, MAX_ROWS).map((a) => {
      assignHandle(state, { type: "doctor", id: a.doctorId });
      return assignHandle(state, { type: "appointment", id: a.id });
    });
  }
  const checks = await Promise.all(candidates.map(usable));
  const open = candidates.filter((_, i) => checks[i]);
  if (open.length === 1) {
    state.entities.appointment = open[0];
    return { handle: open[0]! };
  }
  if (open.length === 0) return { ask: reply(ctx, "question.which_appointment", { args: { patient: state.entities.patient, count: 0 } }) };
  return { ask: reply(ctx, "question.which_appointment", { choices: open }) };
}

async function book(ctx: FlowContext): Promise<ReplyDescriptor> {
  const { state, reader } = ctx;
  const e = state.entities;
  const frontDesk = isFrontDesk(ctx.role);
  if (frontDesk && !resolveHandle(state, e.patient, "patient")) return askPatient(ctx);
  if (!resolveHandle(state, e.doctor, "doctor")) return askDoctor(ctx);

  const doctor = resolveHandle(state, e.doctor, "doctor")!;
  const [doctorRow] = await reader.doctors([doctor.id]);
  if (!doctorRow?.isActive) {
    e.doctor = undefined;
    return askDoctor(ctx);
  }
  if (frontDesk) {
    const [patientRow] = await reader.patients([resolveHandle(state, e.patient, "patient")!.id]);
    if (!patientRow) {
      e.patient = undefined;
      return askPatient(ctx);
    }
  }
  const found = await slotFor(ctx, e.doctor!);
  if ("ask" in found) return found.ask;
  const verified = await verifySlot(ctx, found.slot);
  if (verified) return verified;
  return reply(ctx, "draft.book", {
    draft: { action: "book", doctor: e.doctor!, slot: found.slot, ...(frontDesk ? { patient: e.patient! } : {}) },
  });
}

/* The slot is still free right now (read again, not from this turn's earlier result). */
async function verifySlot(ctx: FlowContext, slotHandle: string): Promise<ReplyDescriptor | null> {
  const slot = resolveHandle(ctx.state, slotHandle, "slot")!;
  const times = await ctx.track("check_free_times", () => ctx.reader.freeSlots(slot.doctorId, slot.date));
  if (times.includes(slot.startTime)) return null;
  ctx.state.entities.slot = undefined;
  ctx.timeOptions = [];
  const doctorHandle = assignHandle(ctx.state, { type: "doctor", id: slot.doctorId });
  const again = await slotFor(ctx, doctorHandle);
  return "ask" in again ? again.ask : reply(ctx, "question.which_slot", { args: { doctor: doctorHandle, date: slot.date, time: slot.startTime }, choices: [again.slot] });
}

async function reschedule(ctx: FlowContext): Promise<ReplyDescriptor> {
  const { state } = ctx;
  const found = await appointmentFor(ctx);
  if ("ask" in found) return found.ask;
  const [appointment] = await ctx.reader.appointments([resolveHandle(state, found.handle, "appointment")!.id]);
  if (!appointment) return reply(ctx, "question.which_appointment", { args: { count: 0 } });
  const doctorHandle = assignHandle(state, { type: "doctor", id: appointment.doctorId });
  state.entities.doctor = doctorHandle;
  const slot = await slotFor(ctx, doctorHandle, { date: appointment.date, startTime: appointment.startTime });
  if ("ask" in slot) return slot.ask;
  const verified = await verifySlot(ctx, slot.slot);
  if (verified) return verified;
  const patient = appointment.patientId ? assignHandle(state, { type: "patient", id: appointment.patientId }) : undefined;
  return reply(ctx, "draft.reschedule", {
    draft: { action: "reschedule", doctor: doctorHandle, slot: slot.slot, appointment: found.handle, ...(patient && isFrontDesk(ctx.role) ? { patient } : {}) },
  });
}

async function cancel(ctx: FlowContext): Promise<ReplyDescriptor> {
  const { state } = ctx;
  const found = await appointmentFor(ctx);
  if ("ask" in found) return found.ask;
  const [appointment] = await ctx.reader.appointments([resolveHandle(state, found.handle, "appointment")!.id]);
  if (!appointment) return reply(ctx, "question.which_appointment", { args: { count: 0 } });
  const doctorHandle = assignHandle(state, { type: "doctor", id: appointment.doctorId });
  const patient = appointment.patientId ? assignHandle(state, { type: "patient", id: appointment.patientId }) : undefined;
  return reply(ctx, "draft.cancel", {
    draft: { action: "cancel", doctor: doctorHandle, appointment: found.handle, ...(patient && isFrontDesk(ctx.role) ? { patient } : {}) },
  });
}

async function availability(ctx: FlowContext): Promise<ReplyDescriptor> {
  const { state } = ctx;
  if (!resolveHandle(state, state.entities.doctor, "doctor")) return askDoctor(ctx);
  const doctor = resolveHandle(state, state.entities.doctor, "doctor")!;
  const when = resolveDate(ctx, {}, true)!;
  if ("outside" in when) return reply(ctx, "question.which_date", { args: { date: when.outside } });
  state.entities.date = when.date;
  /* Read again even if the model did: its list is cut short. */
  const times = await ctx.track("check_free_times", () => ctx.reader.freeSlots(doctor.id, when.date));
  const choices = nearestTimes(times, ctx.timeOptions, MAX_CHOICES).map((t) => assignHandle(state, { type: "slot", doctorId: doctor.id, date: when.date, startTime: t }));
  return reply(ctx, "answer.slots", { args: { doctor: state.entities.doctor, date: when.date, count: times.length }, choices });
}

async function listAppointments(ctx: FlowContext): Promise<ReplyDescriptor> {
  const { state } = ctx;
  if (ctx.lastRead?.tool === "list_appointments") {
    return reply(ctx, "answer.appointments", {
      args: { patient: ctx.lastRead.patient, date: ctx.lastRead.date, count: ctx.lastRead.handles.length },
      choices: ctx.lastRead.handles,
    });
  }
  const patient = resolveHandle(state, state.entities.patient, "patient");
  const own = ctx.role === "patient"; // no date means every upcoming visit, not only today's
  const when = resolveDate(ctx, {}, !patient && !own);
  const date = when ? ("date" in when ? when.date : when.outside) : undefined;
  const rows = await ctx.track("list_appointments", () =>
    ctx.reader.listAppointments({ patientId: patient?.id, date, upcomingOnly: (!!patient || own) && !date }),
  );
  const handles = rows.slice(0, MAX_ROWS).map((a) => {
    assignHandle(state, { type: "doctor", id: a.doctorId });
    return assignHandle(state, { type: "appointment", id: a.id });
  });
  return reply(ctx, "answer.appointments", { args: { patient: patient ? state.entities.patient : undefined, date, count: handles.length }, choices: handles });
}

async function daySummary(ctx: FlowContext): Promise<ReplyDescriptor> {
  const date = ctx.lastRead?.tool === "day_summary" && ctx.lastRead.date ? ctx.lastRead.date : (() => {
    const when = resolveDate(ctx, {}, true)!;
    return "date" in when ? when.date : when.outside;
  })();
  ctx.state.entities.date = date;
  return reply(ctx, "answer.day_summary", { args: { date } });
}

async function findDoctor(ctx: FlowContext): Promise<ReplyDescriptor> {
  if (ctx.lastRead?.tool === "search_doctors") return reply(ctx, "answer.doctors", { choices: ctx.lastRead.handles, args: { count: ctx.lastRead.handles.length } });
  const rows = (await ctx.track("search_doctors", () => ctx.reader.listDoctors())).slice(0, MAX_ROWS);
  const handles = rows.map((d) => assignHandle(ctx.state, { type: "doctor", id: d.id }));
  return reply(ctx, "answer.doctors", { choices: handles, args: { count: handles.length } });
}

/* The reply for the current state. */
export async function settle(ctx: FlowContext): Promise<ReplyDescriptor> {
  switch (ctx.intent) {
    case "BOOK_APPOINTMENT":
      return book(ctx);
    case "RESCHEDULE_APPOINTMENT":
      return reschedule(ctx);
    case "CANCEL_APPOINTMENT":
      return cancel(ctx);
    case "CHECK_AVAILABILITY":
      return availability(ctx);
    case "LIST_APPOINTMENTS":
      return listAppointments(ctx);
    case "DAY_SUMMARY":
      return daySummary(ctx);
    case "FIND_DOCTOR":
      return findDoctor(ctx);
    case "OUT_OF_SCOPE":
      return reply(ctx, "refused.out_of_scope");
    default:
      return reply(ctx, "answer.help");
  }
}

/* A tapped choice (a handle from the last question) fills the matching entity. */
export function applyChoice(ctx: FlowContext, handle: string): void {
  const e = ctx.state.entities;
  switch (handle[0]) {
    case "P":
      e.patient = handle;
      break;
    case "D":
      e.doctor = handle;
      e.slot = undefined;
      break;
    case "S": {
      const slot = resolveHandle(ctx.state, handle, "slot");
      e.slot = handle;
      if (slot) e.date = slot.date;
      break;
    }
    case "A":
      e.appointment = handle;
      break;
  }
}

/* A propose_* call's handles fill the entities; the flow then verifies them. */
export function applyProposal(ctx: FlowContext, args: Record<string, unknown>): void {
  for (const key of ["patient", "doctor", "slot", "appointment"] as const) {
    const value = args[key];
    if (typeof value === "string") applyChoice(ctx, value);
  }
}
