/* Plan 70d: what the assistant's read steps share: the date a message means, and which doctors fit a kind of
doctor. The model runs no tool itself; the flow and understanding/resolve.ts read through ClinicReader. */
import type { UserRole } from "../../../models/enums";
import type { Move } from "../assistant.move";
import type { DateHint } from "../assistant.normalize";
import type { ConversationStateValue } from "../conversation.state";
import type { ClinicReader } from "./clinic";

export { matchesName } from "./names";

/* Booking window: clinic today up to 90 days ahead (doctors.types MAX_DAYS_AHEAD). */
export const WINDOW_DAYS = 90;

export type ToolContext = {
  role: UserRole;
  reader: ClinicReader;
  state: ConversationStateValue;
  today: string;
  /* The date the server read from the user's own message. */
  messageDate: DateHint | null;
  /* Plan 83: set only while a visit is being moved. The message's current and new date, told apart. */
  move?: Move;
};

/* ---- Dates ------------------------------------------------------------------------------------- */

const addDaysIso = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export const inWindow = (date: string, today: string) => date >= today && date <= addDaysIso(today, WINDOW_DAYS);

/* The date to use: the one read from the user's own words, then the remembered one. Returns the problem date when it
is outside the window.

While a visit is being moved this is the NEW date, and today is never assumed: null means ask. */
export function resolveDate(ctx: Pick<ToolContext, "messageDate" | "move" | "state" | "today">, fallbackToday: boolean): { date: string } | { outside: string } | null {
  const marked = ctx.move?.marked === true;
  if (marked && (ctx.move!.unclear || ctx.move!.target.date?.kind === "invalid")) return null;
  const said = marked ? ctx.move!.target.date : ctx.messageDate;
  if (said?.kind === "date") return inWindow(said.date, ctx.today) ? { date: said.date } : { outside: said.date };
  if (said?.kind === "past") return { outside: said.date };
  const remembered = ctx.state.entities.date;
  if (remembered) return inWindow(remembered, ctx.today) ? { date: remembered } : { outside: remembered };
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
