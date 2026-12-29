/* Plans 91 and 93: which patient, doctor or visit a checked name means. The lookup runs with the caller's
own access (tools/clinic.ts). A record is taken only when it is the one clear match; anything else is
returned as choices. The closest match is never taken. */
import { notStarted, type FlowContext } from "../assistant.flow";
import { hasDevanagari } from "../assistant.normalize";
import { fixedReply } from "../assistant.replies";
import type { ReplyDescriptor } from "../reply-descriptor";
import { MAX_ROWS, type AppointmentRow, type PatientRow } from "../tools/clinic";
import { assignHandle, resolveHandle } from "../tools/handles";
import { latinSpellings, matchByName, nameWords } from "../tools/names";
import { matchesSpecialization } from "../tools/registry";

/* found: this is the record. choices: handles to offer instead, best first (may be empty). */
export type Lookup = { found: true } | { found: false; choices: string[] };

/* The start of a word isn't the word ("Shar" for Sharma). */
const sameWord = (word: string, wanted: string) => word === wanted || (!word.startsWith(wanted) && matchByName([word], (w) => w, wanted).length > 0);
const inFull = (fullName: string, wanted: string, same: (word: string, wanted: string) => boolean) => {
  const words = nameWords(fullName);
  return nameWords(wanted).every((w) => words.some((x) => same(x, w)));
};
const exactly = (word: string, wanted: string) => word === wanted;

/* ---- Patients ------------------------------------------------------------------------------------ */

const MAX_SEARCHES = 10;
const OTHER_SPELLING: ReadonlyArray<readonly [RegExp, string]> = [
  [/ee/g, "i"], [/i(?!$)/g, "ee"], [/oo/g, "u"], [/u/g, "oo"], [/aa/g, "a"], [/w/g, "v"], [/v/g, "w"], [/ph/g, "f"], [/f/g, "ph"], [/y$/, "i"], [/i$/, "y"], [/(.)\1/g, "$1"],
];
/* The patient search compares letters. So a Gita is looked up too when Geeta is said, and Rahul when राहुल
is. A name stored in Hindi letters isn't found this way: patientsInHindi() reads those (plan 94). */
function otherSearches(name: string): string[] {
  const words = nameWords(name);
  const spell = (word: string) => {
    const latin = hasDevanagari(word) ? latinSpellings(word) : [word];
    return latin.flatMap((s) => [s, ...OTHER_SPELLING.map(([from, to]) => s.replace(from, to))]);
  };
  return [...new Set(words.slice(0, 1).flatMap((w) => [w, ...spell(w)]))].filter((s) => s.length >= 2 && s !== words.join(" ")).slice(0, MAX_SEARCHES);
}

/* Taken: the only person any spelling finds, with every word said being a whole word of the name. */
export async function resolvePatient(ctx: FlowContext, name: string): Promise<Lookup> {
  const { state, reader } = ctx;
  state.entities.patient = undefined;
  const { exact, found, cut } = await ctx.track("find_patient", async () => {
    const exact = await reader.searchPatients(nameWords(name).join(" "));
    const [hindi, ...pages] = await Promise.all([reader.patientsInHindi(), ...otherSearches(name).map((q) => reader.searchPatients(q))]);
    const others = new Map<string, PatientRow>([...pages.flat(), ...(hindi ?? [])].map((p) => [p.id, p]));
    for (const p of exact) others.delete(p.id);
    return { exact, found: [...exact, ...matchByName([...others.values()], (p) => p.fullName, name)], cut: hindi === null || [exact, ...pages].some((rows) => rows.length >= MAX_ROWS) };
  });
  const choices = found.slice(0, MAX_ROWS).map((p) => assignHandle(state, { type: "patient", id: p.id }));
  if (found.length !== 1 || exact.length !== 1 || cut || !inFull(exact[0]!.fullName, name, exactly)) return { found: false, choices };
  state.entities.patient = choices[0];
  return { found: true };
}

/* ---- Doctors ------------------------------------------------------------------------------------- */

/* A kind of doctor alone never picks one, not even the only one. With nobody found, every doctor is offered. */
export async function resolveDoctor(ctx: FlowContext, name: string | undefined, specialization?: string): Promise<Lookup> {
  const { state, reader } = ctx;
  state.entities.doctor = undefined;
  const all = await ctx.track("search_doctors", () => reader.listDoctors());
  const found = name ? matchByName(all, (d) => d.fullName, name) : specialization ? all.filter((d) => matchesSpecialization(d.specialization, specialization)) : [];
  const choices = (found.length > 0 ? found : all).slice(0, MAX_ROWS).map((d) => assignHandle(state, { type: "doctor", id: d.id }));
  const [only] = found;
  if (!name || !only || found.length !== 1 || !inFull(only.fullName, name, sameWord)) return { found: false, choices };
  if (specialization && !matchesSpecialization(only.specialization, specialization)) return { found: false, choices };
  state.entities.doctor = choices[0];
  return { found: true };
}

/* ---- Visits -------------------------------------------------------------------------------------- */

/* What the message said about the visit that exists. unchecked: something was said that can't be compared,
so the visit is always shown and never taken. */
export type SaidAboutVisit = { date?: string; times?: string[]; specialization?: string; unchecked: boolean };

/* The visit a cancel or a move is about. Null: it is settled, or the patient has none (the flow says so).
Otherwise the question. state.entities.doctor, when set, is the doctor the message named.
A patient has no patient handle: the reader only returns the caller's own visits (plan 98). */
export async function resolveVisit(ctx: FlowContext, said: SaidAboutVisit): Promise<ReplyDescriptor | null> {
  const { state, reader } = ctx;
  state.entities.appointment = undefined;
  const own = ctx.role === "patient";
  const patient = own ? undefined : resolveHandle(state, state.entities.patient, "patient");
  if (!own && !patient) return fixedReply("question.which_patient", ctx.language);
  const doctor = resolveHandle(state, state.entities.doctor, "doctor");
  const listed = await ctx.track("list_appointments", () => reader.listAppointments({ ...(patient ? { patientId: patient.id } : {}), upcomingOnly: true }));
  const open = (a: AppointmentRow) => (patient ? a.patientId === patient.id && a.status === "scheduled" && a.date >= ctx.today : notStarted(ctx, a));
  const rows = listed.filter(open).slice(0, MAX_ROWS);
  if (rows.length === 0) return null;
  const kinds = new Map((said.specialization ? await reader.doctors(rows.map((a) => a.doctorId)) : []).map((d) => [d.id, d.specialization]));
  const fits = (a: AppointmentRow) =>
    (!said.date || a.date === said.date) &&
    (!said.times?.length || said.times.includes(a.startTime)) &&
    (!doctor || a.doctorId === doctor.id) &&
    (!said.specialization || matchesSpecialization(kinds.get(a.doctorId) ?? "", said.specialization));
  const fitting = rows.filter(fits);
  const handles = (fitting.length > 0 ? fitting : rows).map((a) => {
    assignHandle(state, { type: "doctor", id: a.doctorId });
    return assignHandle(state, { type: "appointment", id: a.id });
  });
  /* A full page: there may be more visits than were read. */
  if (fitting.length === 1 && !said.unchecked && listed.length < MAX_ROWS) {
    state.entities.appointment = handles[0];
    return null;
  }
  return { ...fixedReply("question.which_appointment", ctx.language), choices: handles };
}
