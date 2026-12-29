/* Plan 86: one reply, seen three ways.

1. raw       what the model itself returned. The server gives no help.
2. checked   the same quotes, minus those that fail the evidence check. Checking only removes, so this
             layer can be more precise than raw but never finds more.
3. contract  validateExtraction's result. It reads dates and times from the whole sentence, so it can be
             right where the model was silent. Never use it alone to judge a model. */
import { nameWords } from "../../src/modules/ai/tools/names";
import { parseDate, parseTime, timeOptions } from "../../src/modules/ai/assistant.normalize";
import { checkName, cleanText, findQuote } from "../../src/modules/ai/extraction/extraction.evidence";
import { extractionSchema, type RawExtraction } from "../../src/modules/ai/extraction/extraction.schema";
import { validateExtraction, type Field } from "../../src/modules/ai/extraction/extraction.validate";
import { canonicalSpecialization } from "../specializations";
import { FIELDS, isDate, isTime, type ExpectedField, type ExtractionCase, type FieldKey, type Outcome } from "./case.schema";
import type { Reply } from "./sources";

/* ---- Reading the reply text ----------------------------------------------------------------------- */

export type AttemptProblem = "no_reply" | "not_json" | "unknown_field" | "bad_intent" | "bad_shape";
type Attempt = { json: boolean; value: RawExtraction | null; problem: AttemptProblem | null };

export function readAttempt(text: string | null): Attempt {
  if (text === null || text.trim() === "") return { json: false, value: null, problem: "no_reply" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { json: false, value: null, problem: "not_json" };
  }
  const parsed = extractionSchema.safeParse(value);
  if (parsed.success) return { json: true, value: parsed.data, problem: null };
  const issues = parsed.error.issues;
  const problem = issues.some((i) => i.code === "unrecognized_keys") ? "unknown_field" : issues.some((i) => i.path[0] === "intent") ? "bad_intent" : "bad_shape";
  return { json: true, value: null, problem };
}

/* ---- Is one value right? -------------------------------------------------------------------------- */

export type Layer = Partial<Record<FieldKey, string>>;
export type FieldState = "right" | "wrong" | "missing" | "extra";

const sameValues = (a: readonly string[], b: readonly string[]) => [...a].sort().join() === [...b].sort().join();
const sameName = (a: string, b: string) => {
  const bare = (s: string) => nameWords(s).filter((w, i) => !(i === 0 && w === "patient") && w !== "ji" && w !== "जी").join(" ");
  return bare(a) !== "" && bare(a) === bare(b);
};

/* What the words mean on their own, without the rest of the sentence. */
export function readAlone(field: FieldKey, quote: string, today: string): string[] {
  const plain = cleanText(quote);
  if (isTime(field)) return timeOptions(parseTime(plain));
  const hint = parseDate(plain, today);
  return hint && hint.kind !== "invalid" ? [hint.date] : [];
}

/* The expected words come first, so a gap in our own readers doesn't cost the model a right answer. */
export function quoteMatches(field: FieldKey, quote: string, expected: ExpectedField, today: string): boolean {
  if (expected.quotes.some((q) => cleanText(q) === cleanText(quote))) return true;
  if (isDate(field) || isTime(field)) return sameValues(readAlone(field, quote, today), expected.value ?? []);
  if (field === "specialization") {
    const kind = canonicalSpecialization(quote);
    return kind !== undefined && expected.quotes.some((q) => canonicalSpecialization(q) === kind);
  }
  return expected.quotes.some((q) => sameName(q, quote));
}

const said = (raw: RawExtraction, f: FieldKey): string | undefined => (raw[f] !== null && cleanText(raw[f]!) !== "" ? raw[f]! : undefined);

function hasEvidence(plain: string, field: FieldKey, quote: string): boolean {
  if (isDate(field) || isTime(field)) return findQuote(plain, quote).length > 0;
  const role = field === "patientName" ? "patient" : field === "doctorName" ? "doctor" : "specialization";
  return !("problem" in checkName(plain, quote, role));
}

/* ---- One case ------------------------------------------------------------------------------------- */

const CONTRACT_FIELD: Partial<Record<Field, FieldKey | "intent">> = {
  intent: "intent",
  patient: "patientName",
  doctor: "doctorName",
  specialization: "specialization",
  originalDate: "originalDate",
  originalTime: "originalTime",
  date: "newDate",
  newDate: "newDate",
  time: "newTime",
  newTime: "newTime",
};

export type CaseResult = {
  c: ExtractionCase;
  attempts: Attempt[];
  repaired: boolean;
  raw: RawExtraction | null;
  /* Only for cases with labelled fields; empty otherwise. */
  states: Record<"raw" | "checked" | "contract", Partial<Record<FieldKey, FieldState>>>;
  /* Every quote the model gave, whatever the case. */
  quotes: number;
  invented: FieldKey[];
  misplaced: FieldKey[];
  /* An old value given as the new one, or the reverse. */
  swapped: FieldKey[];
  /* Plan 90, moves only: did the model put each date and time it gave on the right side? Judged on the
  raw reply. A value it left out isn't here; the recall of the field shows that. */
  roles: Partial<Record<FieldKey, "right" | "swapped">>;
  /* Plan 90, when a kind of doctor was said ("skin doctor"): is it in specialization, and not in
  doctorName? null when no kind was said. */
  kind: { right: boolean; asName: boolean } | null;
  outcome: Outcome;
  action: string | null;
  asked: Array<FieldKey | "intent">;
  timing: Reply["timing"] | null;
};

const PAIR: Partial<Record<FieldKey, FieldKey>> = { originalDate: "newDate", newDate: "originalDate", originalTime: "newTime", newTime: "originalTime" };
const stateOf = (expected: boolean, given: boolean, right: boolean): FieldState | undefined => (expected ? (given ? (right ? "right" : "wrong") : "missing") : given ? "extra" : undefined);

export function scoreReply(c: ExtractionCase, reply: Reply): CaseResult {
  const plain = cleanText(c.transcript);
  const attempts = reply.attempts.map(readAttempt);
  const used = attempts.findIndex((a) => a.value !== null);
  const raw = used >= 0 ? attempts[used]!.value : null;
  const expected = c.expect.fields;
  /* Without one clear action there is nothing to fill in, so only invented quotes count there. */
  const labelled = c.expect.ask[0] !== "intent" && c.expect.outcome[0] !== "other_task";

  const result: CaseResult = {
    c, attempts, repaired: used === 1, raw, states: { raw: {}, checked: {}, contract: {} }, quotes: 0, invented: [], misplaced: [], swapped: [], roles: {}, kind: null,
    outcome: "clarify", action: null, asked: ["intent"], timing: reply.timing ?? null,
  };
  const put = (layer: keyof CaseResult["states"], f: FieldKey, state: FieldState | undefined) => {
    if (state) result.states[layer][f] = state;
  };

  for (const f of FIELDS) {
    const want = expected[f];
    const quote = raw ? said(raw, f) : undefined;
    const right = quote !== undefined && want !== undefined && quoteMatches(f, quote, want, c.today);
    const kept = quote !== undefined && hasEvidence(plain, f, quote);
    if (quote !== undefined) {
      result.quotes += 1;
      if (findQuote(plain, quote).length === 0 && !kept) result.invented.push(f);
      /* A field to be asked about may be quoted: "3 ya 4 baje" is really there. */
      else if (labelled && !right && !c.expect.ask.includes(f)) result.misplaced.push(f);
      const other = PAIR[f] && expected[PAIR[f]!];
      if (!right && other && quoteMatches(f, quote, other, c.today)) result.swapped.push(f);
    }
    if (!labelled) continue;
    const open = c.expect.ask.includes(f);
    const real = quote !== undefined && findQuote(plain, quote).length > 0;
    if (!(open && real)) {
      put("raw", f, stateOf(want !== undefined, quote !== undefined, right));
      put("checked", f, stateOf(want !== undefined, kept, right));
    }
  }

  const gave = (f: FieldKey, want: ExpectedField) => {
    const quote = raw ? said(raw, f) : undefined;
    return quote !== undefined && quoteMatches(f, quote, want, c.today);
  };
  if (labelled && c.expect.intent[0] === "RESCHEDULE_APPOINTMENT") {
    for (const f of FIELDS) {
      const [want, other] = [expected[f], PAIR[f]];
      if (!want || !other) continue;
      const otherWant = expected[other];
      if (gave(other, want) && !(otherWant && gave(other, otherWant))) result.roles[f] = "swapped";
      else if (gave(f, want)) result.roles[f] = "right";
    }
  }
  if (expected.specialization) {
    const doctor = raw ? said(raw, "doctorName") : undefined;
    const asName = doctor !== undefined && !(expected.doctorName && quoteMatches("doctorName", doctor, expected.doctorName, c.today));
    result.kind = { asName, right: gave("specialization", expected.specialization) && !asName };
  }

  if (!raw) {
    /* No usable reply: the assistant asks to rephrase, as it does today. */
    if (labelled) for (const f of FIELDS) put("contract", f, stateOf(expected[f] !== undefined, false, false));
    return result;
  }
  const out = validateExtraction(raw, c.transcript, c.today);
  result.outcome = out.outcome;
  const request = "request" in out ? out.request : null;
  result.action = request?.intent ?? null;
  result.asked = out.outcome === "clarify" ? out.issues.flatMap((i) => CONTRACT_FIELD[i.field] ?? []) : [];

  const got: Partial<Record<FieldKey, string[]>> = {};
  for (const [key, v] of Object.entries(request ?? {})) {
    const f = CONTRACT_FIELD[key as Field];
    if (typeof v === "string" || !f || f === "intent") continue;
    got[f] = "name" in v ? [v.name] : "date" in v ? [v.date] : v.status === "resolved" ? [v.time] : [...v.options];
  }
  for (const f of FIELDS) {
    const want = expected[f];
    const value = got[f];
    const right = !!want && !!value && (isDate(f) || isTime(f) ? sameValues(value, want.value ?? []) : quoteMatches(f, value[0]!, want, c.today));
    /* Also for unlabelled cases when something was accepted: it must show up as extra. */
    if (labelled || result.outcome === "valid" || result.outcome === "unresolved") put("contract", f, stateOf(!!want, !!value, right));
  }
  return result;
}
