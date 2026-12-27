/* Plan 70d: runs the assistant's READ tools (docs/09 §8). Draft tools never run here: their arguments
only fill the conversation's entities, and assistant.flow.ts verifies and builds the draft.

Before anything runs, assistant.service.ts has checked the role allow-list, the zod arguments and that
every handle in the arguments was handed out in this conversation. Results go back to the model as
handle-labelled data only (no IDs, phone numbers, dates of birth, notes or reasons) and are capped. */
import type { UserRole } from "../../../models/enums";
import type { Move } from "../assistant.move";
import { parseDate, type DateHint } from "../assistant.normalize";
import type { ConversationStateValue } from "../conversation.state";
import { ageOn } from "../assistant.replies";
import type { ClinicReader } from "./clinic";
import { MAX_ROWS } from "./clinic";
import { assignHandle, resolveHandle } from "./handles";
import { matchByName } from "./names";
import type { ToolName } from "./specs";

export { matchesName } from "./names";

export const MAX_SLOTS = 12;
/* Booking window: clinic today up to 90 days ahead (doctors.types MAX_DAYS_AHEAD). */
export const WINDOW_DAYS = 90;

export type ReadToolName = Extract<ToolName, "find_patient" | "search_doctors" | "check_free_times" | "list_appointments" | "day_summary">;
export const READ_TOOLS: readonly ReadToolName[] = ["find_patient", "search_doctors", "check_free_times", "list_appointments", "day_summary"];
export const isReadTool = (name: string): name is ReadToolName => (READ_TOOLS as readonly string[]).includes(name);

/* What the last read in this turn found, so the flow can offer those records as choices. */
export type LastRead = { tool: ReadToolName; handles: string[]; date?: string; doctor?: string; patient?: string };

export type ToolContext = {
  role: UserRole;
  reader: ClinicReader;
  state: ConversationStateValue;
  today: string;
  /* The date the server read from the user's own message, which overrides any model date. */
  messageDate: DateHint | null;
  /* Plan 83: set only while a visit is being moved. The message's current and new date, told apart. */
  move?: Move;
  lastRead: LastRead | null;
};

/* ---- Dates ------------------------------------------------------------------------------------- */

const addDaysIso = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export const inWindow = (date: string, today: string) => date >= today && date <= addDaysIso(today, WINDOW_DAYS);

/* The date to use: the user's own words first (normalizer), then the model's hint read by the same
normalizer, then a model ISO date, then the remembered date. Returns the problem date when it is
outside the window.

While a visit is being moved this is the NEW date. If the message names the current date or time, the
model's date is not used (it may be the current one), and today is never assumed: null means ask. */
export function resolveDate(
  ctx: Pick<ToolContext, "messageDate" | "move" | "state" | "today">,
  args: { date?: string; dateHint?: string },
  fallbackToday: boolean,
): { date: string } | { outside: string } | null {
  const marked = ctx.move?.marked === true;
  if (marked && (ctx.move!.unclear || ctx.move!.target.date?.kind === "invalid")) return null;
  const fromMessage = marked ? ctx.move!.target.date : ctx.messageDate;
  const fromHint = args.dateHint && !marked ? parseDate(args.dateHint.toLowerCase(), ctx.today) : null;
  const pick = [fromMessage, fromHint].find((h) => h && h.kind !== "invalid");
  if (pick?.kind === "date") return inWindow(pick.date, ctx.today) ? { date: pick.date } : { outside: pick.date };
  if (pick?.kind === "past") return { outside: pick.date };
  const iso = (marked ? undefined : args.date) ?? ctx.state.entities.date;
  if (iso) return inWindow(iso, ctx.today) ? { date: iso } : { outside: iso };
  return fallbackToday && !ctx.move ? { date: ctx.today } : null;
}

/* ---- Specialization matching ------------------------------------------------------------------- */

const SPECIALIZATION_SYNONYMS: Record<string, readonly string[]> = {
  cardiology: ["cardiologist", "heart", "dil", "दिल", "हृदय"],
  dermatology: ["dermatologist", "skin", "twacha", "त्वचा", "स्किन"],
  paediatrics: ["pediatrics", "paediatrician", "pediatrician", "child", "children", "kids", "bachche", "bachcha", "बच्चे", "बच्चों"],
  "general medicine": ["general physician", "physician", "gp", "general", "fever"],
  orthopaedics: ["orthopedics", "orthopaedic", "orthopedic", "ortho", "bone", "haddi", "हड्डी"],
  gynaecology: ["gynecology", "gynaecologist", "gynecologist", "gynae", "gyno"],
  neurology: ["neurologist", "brain", "nerves"],
  ent: ["ear nose throat", "ear", "kaan", "naak", "gala"],
  ophthalmology: ["ophthalmologist", "eye", "eyes", "aankh", "आँख"],
  dentistry: ["dentist", "dental", "teeth", "daant", "दाँत"],
};

const simplify = (text: string) =>
  text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function canonicalSpecialization(text: string): string {
  const s = simplify(text);
  for (const [canonical, words] of Object.entries(SPECIALIZATION_SYNONYMS)) {
    if (s === canonical || words.some((w) => simplify(w) === s)) return canonical;
  }
  return s;
}

export function matchesSpecialization(doctorSpecialization: string, wanted: string): boolean {
  const a = canonicalSpecialization(doctorSpecialization);
  const b = canonicalSpecialization(wanted);
  return a === b || (b.length >= 4 && a.includes(b)) || (a.length >= 4 && b.includes(a));
}

/* ---- The tools --------------------------------------------------------------------------------- */

export class ToolNotFound extends Error {
  constructor() {
    super("tool target not found");
    this.name = "ToolNotFound";
  }
}

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/* Runs one read tool. Returns the handle-labelled result for the model. Throws ToolNotFound for a
handle that doesn't resolve (the caller turns that into a question); other errors are tool failures. */
export async function runReadTool(ctx: ToolContext, name: ReadToolName, args: Args): Promise<unknown> {
  const { state, reader } = ctx;

  switch (name) {
    case "find_patient": {
      const rows = (await reader.searchPatients(String(args.query))).slice(0, MAX_ROWS);
      const handles = rows.map((p) => assignHandle(state, { type: "patient", id: p.id }));
      ctx.lastRead = { tool: name, handles };
      return {
        patients: rows.map((p, i) => ({ handle: handles[i], name: p.fullName, ...(p.dateOfBirth ? { age: ageOn(p.dateOfBirth, ctx.today) } : {}) })),
      };
    }

    case "search_doctors": {
      const all = await reader.listDoctors();
      const name_ = str(args.name);
      const spec = str(args.specialization);
      const inSpecialization = all.filter((d) => !spec || matchesSpecialization(d.specialization, spec));
      const rows = (name_ ? matchByName(inSpecialization, (d) => d.fullName, name_) : inSpecialization).slice(0, MAX_ROWS);
      const handles = rows.map((d) => assignHandle(state, { type: "doctor", id: d.id }));
      ctx.lastRead = { tool: name, handles };
      return {
        doctors: rows.map((d, i) => ({ handle: handles[i], name: d.fullName, specialization: d.specialization })),
        ...(rows.length === 0 ? { specializations: [...new Set(all.map((d) => d.specialization))].slice(0, 20) } : {}),
      };
    }

    case "check_free_times": {
      const doctor = resolveHandle(state, str(args.doctor), "doctor");
      if (!doctor) throw new ToolNotFound();
      const when = resolveDate(ctx, { date: str(args.date), dateHint: str(args.dateHint) }, true);
      if (!when) return { problem: "date_unclear" };
      if ("outside" in when) return { problem: "date_outside_booking_window", date: when.outside, window: `${ctx.today} to ${addDaysIso(ctx.today, WINDOW_DAYS)}` };
      const times = (await reader.freeSlots(doctor.id, when.date)).slice(0, MAX_SLOTS);
      const handles = times.map((t) => assignHandle(state, { type: "slot", doctorId: doctor.id, date: when.date, startTime: t }));
      state.entities.doctor = str(args.doctor);
      state.entities.date = when.date;
      ctx.lastRead = { tool: name, handles, date: when.date, doctor: str(args.doctor) };
      return { doctor: args.doctor, date: when.date, slots: times.map((t, i) => ({ handle: handles[i], start: t })) };
    }

    case "list_appointments": {
      const patientHandle = str(args.patient);
      const patient = patientHandle ? resolveHandle(state, patientHandle, "patient") : null;
      if (patientHandle && !patient) throw new ToolNotFound();
      let date: string | undefined;
      let upcomingOnly: boolean;
      if (ctx.move) {
        // Finding the visit to move: by its current date, never by the new one.
        const current = ctx.move.original.date;
        date = current && current.kind !== "invalid" ? current.date : undefined;
        upcomingOnly = !date || (args.upcomingOnly === true && date >= ctx.today);
      } else {
        const when = resolveDate(ctx, { date: str(args.date), dateHint: str(args.dateHint) }, false);
        date = when && "date" in when ? when.date : when && "outside" in when ? when.outside : undefined;
        upcomingOnly = args.upcomingOnly === true || (!date && !!patient);
      }
      const rows = await reader.listAppointments({ patientId: patient?.id, date, upcomingOnly });
      const handles = rows.map((a) => assignHandle(state, { type: "appointment", id: a.id }));
      const doctorHandles = rows.map((a) => assignHandle(state, { type: "doctor", id: a.doctorId }));
      ctx.lastRead = { tool: name, handles, date, patient: patientHandle };
      return {
        appointments: rows.map((a, i) => ({ handle: handles[i], date: a.date, start: a.startTime, doctor: doctorHandles[i], status: a.status })),
      };
    }

    case "day_summary": {
      const when = resolveDate(ctx, { date: str(args.date), dateHint: str(args.dateHint) }, true);
      if (!when) return { problem: "date_unclear" };
      const date = "date" in when ? when.date : when.outside;
      const summary = await reader.daySummary(date);
      state.entities.date = date;
      ctx.lastRead = { tool: name, handles: [], date };
      return { date, total: summary.total, byStatus: summary.byStatus };
    }
  }
}
