/* Plan 84: turns a model's extraction into a request that is complete and grounded, or into the list of
what to ask. Pure and deterministic: no database, no provider, no logging. "valid" is not permission
to act: record lookup, the draft and a person's confirmation still follow.

- Names must be found in the transcript (extraction.evidence.ts).
- Dates and times are read by the server from the whole transcript, with the same readers as the
  assistant. The model's quote can agree or raise a doubt, never supply a value. Reading only its quote
  would be unsafe: "paanch baje" can be quoted out of "chaar paanch baje".
- Required fields depend on the intent, for the front desk. Patients come later (plan 84 §K). */
import type { Intent } from "../assistant.envelope";
import { readMove } from "../assistant.move";
import { AM_WORDS, findDates, findTimes, nfc, parseDate, parseTime, PM_WORDS, timeOptions, type DateHint, type Span } from "../assistant.normalize";
import type { ReplyTemplateKey } from "../reply-descriptor";
import { checkName, cleanText, findQuote, overlaps, type Evidence, type NameField } from "./extraction.evidence";
import type { RawExtraction } from "./extraction.schema";

export type DateField = { date: string; evidence: Evidence };
/* One time, or both readings of an unclear hour ("3 baje"), which free slots settle later. */
export type TimeField = { options: string[]; evidence: Evidence };

type People = { patient?: NameField; doctor?: NameField };
export type BookRequest = People & { intent: "BOOK_APPOINTMENT"; specialization?: NameField; date?: DateField; time?: TimeField };
export type CancelRequest = People & { intent: "CANCEL_APPOINTMENT"; originalDate?: DateField; originalTime?: TimeField };
export type RescheduleRequest = People & {
  intent: "RESCHEDULE_APPOINTMENT";
  originalDate?: DateField;
  originalTime?: TimeField;
  newDate?: DateField;
  newTime?: TimeField;
};
export type AppointmentRequest = BookRequest | CancelRequest | RescheduleRequest;

/* In the order the front desk is asked today. */
const FIELD_ORDER = ["intent", "patient", "doctor", "specialization", "appointment", "originalDate", "originalTime", "date", "newDate", "time", "newTime"] as const;
export type Field = (typeof FIELD_ORDER)[number];
export type Reason =
  | "missing"
  | "ambiguous"
  | "conflict"
  | "unreadable"
  | "past"
  | "wrong_role"
  | "not_in_transcript"
  | "not_a_name"
  | "no_match"
  | "partial_match"
  | "several_matches";
/* Never carries a value, so it is safe to count. */
export type Issue = { field: Field; reason: Reason };

export type ExtractionResult =
  | { outcome: "valid"; request: AppointmentRequest; dropped: Issue[] }
  | { outcome: "clarify"; request: AppointmentRequest | null; issues: Issue[]; dropped: Issue[] }
  /* Clear, but nothing this assistant does. */
  | { outcome: "unsupported" }
  /* Something the assistant does, but not through this contract (free times, lists, summaries). */
  | { outcome: "other_task"; intent: Intent };

/* ---- Intent -------------------------------------------------------------------------------------- */

type Action = AppointmentRequest["intent"];
const isAction = (intent: RawExtraction["intent"]): intent is Action => intent === "BOOK_APPOINTMENT" || intent === "CANCEL_APPOINTMENT" || intent === "RESCHEDULE_APPOINTMENT";

const ACTION_WORDS: Record<Action, string> = {
  BOOK_APPOINTMENT: "book बुक",
  CANCEL_APPOINTMENT: "cancel cancle radd रद्द कैंसिल कैंसल",
  RESCHEDULE_APPOINTMENT: "reschedule move shift postpone prepone change badlo badal badalna badalni शिफ्ट मूव रीशेड्यूल चेंज बदल बदलो बदलना बदलनी",
};

/* The transcript names exactly one action, and it isn't the one the model chose. */
function intentConflicts(plain: string, intent: Action): boolean {
  const words = new Set(plain.split(" "));
  const said = (Object.keys(ACTION_WORDS) as Action[]).filter((a) => ACTION_WORDS[a].split(" ").some((w) => words.has(nfc(w))));
  return said.length === 1 && said[0] !== intent;
}

/* ---- Dates and times ----------------------------------------------------------------------------- */

const any = (words: readonly string[]) => `(?:${words.map(nfc).join("|")})`;
const OR = any(["or", "ya", "या"]);
const NOT_THIS_BEFORE = new RegExp(`(?:^| )(?:${OR}|past|quarter to|after|before|\\d{1,2} ${any(["to", "se", "से"])}) $`);
const NOT_THIS_AFTER = new RegExp(`^(?: ${any(["ko", "को"])})? (?:${OR}|${any(["nahi", "nahin", "नहीं", "tak", "तक"])}|${any(["ke", "के"])} ${any(["baad", "बाद"])}|${any(["se", "से"])} ${any(["pehle", "pahle", "पहले"])})(?= |$)`);
const HALF_PAST = new RegExp(`^(?:at )?${any(["saadhe", "sadhe", "saade", "साढ़े", "साढे"])} `);
const DAY_PART_ONLY = new RegExp(`^(?:${any([AM_WORDS, PM_WORDS].flatMap((w) => [...w.latin!, ...w.devanagari!]))}| |ko|को)+$`);

/* One date or time in the transcript. unsure: the words around it say it isn't simply that value. */
type Mention = { values: string[]; past: boolean; readable: boolean; unsure: boolean; evidence: Evidence };

function mentionsOf(plain: string, kind: "date" | "time", today: string): Mention[] {
  const spans = kind === "date" ? findDates(plain) : findTimes(plain);
  return spans.map((span: Span) => {
    const text = plain.slice(span.start, span.end);
    const hint = kind === "date" ? parseDate(text, today) : null;
    const values = kind === "date" ? dateValue(hint) : timeOptions(parseTime(text));
    const misread = kind === "time" && HALF_PAST.test(text) && !values.every((t) => t.endsWith(":30"));
    return {
      values,
      past: hint?.kind === "past",
      readable: values.length > 0,
      unsure: misread || NOT_THIS_BEFORE.test(plain.slice(0, span.start)) || NOT_THIS_AFTER.test(plain.slice(span.end)),
      evidence: { text, start: span.start, end: span.end },
    };
  });
}

const dateValue = (hint: DateHint | null): string[] => (hint && hint.kind !== "invalid" ? [hint.date] : []);
/* A whole-message reading can be narrower than its words alone ("shaam ko … 5 baje"). */
const fits = (mention: Mention, value: string[]) => value.length > 0 && value.every((v) => mention.values.includes(v));
const distinct = (mentions: Mention[]) => new Set(mentions.map((m) => m.values.join("/"))).size;

type Reading = { value: string[]; evidence: Evidence } | { reason: Reason };

/* Compares the server's reading of one field with what the model quoted for it. value is empty when the
server has none; others says whether the transcript has dates or times it couldn't place. */
function decide(plain: string, mentions: Mention[], value: string[], others: boolean, quotes: Array<string | null>, pick: "first" | "last"): { reading: Reading; invented: boolean } {
  let invented = false;
  let doubt: Reason | null = null;
  for (const quote of quotes) {
    if (!quote || !cleanText(quote)) continue;
    const places = findQuote(plain, quote);
    if (places.length === 0) {
      invented = true;
      continue;
    }
    if (value.length > 0 && DAY_PART_ONLY.test(cleanText(quote))) continue;
    const quoted = mentions.filter((m) => places.some((p) => overlaps(p, m.evidence)));
    if (quoted.length === 0) doubt ??= "unreadable"; // real words the server can't read: "agle hafte"
    else if (!quoted.some((m) => fits(m, value))) doubt ??= quoted.some((m) => !m.readable) ? "unreadable" : "conflict";
  }

  const matching = mentions.filter((m) => fits(m, value));
  const mention = pick === "first" ? matching[0] : matching.at(-1);
  if (value.length > 0 && matching.some((m) => m.unsure)) return { reading: { reason: "ambiguous" }, invented };
  if (value.length === 0 && others) return { reading: { reason: mentions.length === 1 && !mentions[0]!.readable ? "unreadable" : "ambiguous" }, invented };
  if (doubt) return { reading: { reason: doubt }, invented };
  if (!mention) return { reading: { reason: "missing" }, invented };
  if (mention.past) return { reading: { reason: "past" }, invented };
  return { reading: { value, evidence: mention.evidence }, invented };
}

/* ---- The whole extraction ------------------------------------------------------------------------ */

const byOrder = (a: Issue, b: Issue) => FIELD_ORDER.indexOf(a.field) - FIELD_ORDER.indexOf(b.field);

export function validateExtraction(raw: RawExtraction, transcript: string, today: string): ExtractionResult {
  if (raw.intent === "OUT_OF_SCOPE") return { outcome: "unsupported" };
  if (raw.intent !== "UNCLEAR" && !isAction(raw.intent)) return { outcome: "other_task", intent: raw.intent };

  const plain = cleanText(transcript);
  if (raw.intent === "UNCLEAR") return { outcome: "clarify", request: null, issues: [{ field: "intent", reason: "missing" }], dropped: [] };
  if (intentConflicts(plain, raw.intent)) return { outcome: "clarify", request: null, issues: [{ field: "intent", reason: "conflict" }], dropped: [] };

  const issues: Issue[] = [];
  const dropped: Issue[] = [];

  /* People */
  const name = (field: "patient" | "doctor" | "specialization", quote: string | null, required: boolean): NameField | undefined => {
    const said = quote !== null && cleanText(quote) !== "";
    const checked = said ? checkName(plain, quote, field) : null;
    if (checked && !("problem" in checked)) return checked;
    const reason = checked?.problem;
    if (reason === "ambiguous" || (reason === "wrong_role" && required)) issues.push({ field, reason });
    else {
      if (reason) dropped.push({ field, reason });
      if (required) issues.push({ field, reason: "missing" });
    }
    return undefined;
  };
  let patient = name("patient", raw.patientName, true);
  let doctor = name("doctor", raw.doctorName, raw.intent === "BOOK_APPOINTMENT");
  if (patient && doctor && overlaps(patient.evidence, doctor.evidence)) {
    issues.push({ field: "patient", reason: "ambiguous" }, { field: "doctor", reason: "ambiguous" });
    patient = doctor = undefined;
  }
  const people = { ...(patient ? { patient } : {}), ...(doctor ? { doctor } : {}) };

  /* When */
  const dates = mentionsOf(plain, "date", today);
  const times = mentionsOf(plain, "time", today);
  const settle = (field: Field, required: boolean, result: ReturnType<typeof decide>): { value: string[]; evidence: Evidence } | undefined => {
    if (result.invented) dropped.push({ field, reason: "not_in_transcript" });
    if ("value" in result.reading) return result.reading;
    if (required || result.reading.reason !== "missing") issues.push({ field, reason: result.reading.reason });
    return undefined;
  };
  const asDate = (r: ReturnType<typeof settle>): DateField | undefined => r && { date: r.value[0]!, evidence: r.evidence };
  const asTime = (r: ReturnType<typeof settle>): TimeField | undefined => r && { options: r.value, evidence: r.evidence };
  const put = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

  let request: AppointmentRequest;
  if (raw.intent === "RESCHEDULE_APPOINTMENT") {
    const move = readMove(plain, today);
    const [fromDate, toDate] = [dateValue(move.original.date), dateValue(move.target.date)];
    const [fromTime, toTime] = [timeOptions(move.original.time), timeOptions(move.target.time)];
    /* Dates or times in the message that got neither role. */
    const spare = (mentions: Mention[], ...placed: string[][]) => mentions.some((m) => !placed.some((v) => fits(m, v)));
    request = {
      intent: raw.intent,
      ...people,
      ...put("originalDate", asDate(settle("originalDate", false, decide(plain, dates, fromDate, false, [raw.originalDate], "first")))),
      ...put("originalTime", asTime(settle("originalTime", false, decide(plain, times, fromTime, false, [raw.originalTime], "first")))),
      ...put("newDate", asDate(settle("newDate", true, decide(plain, dates, toDate, spare(dates, fromDate), [raw.newDate], "last")))),
      ...put("newTime", asTime(settle("newTime", true, decide(plain, times, toTime, spare(times, fromTime), [raw.newTime], "last")))),
    };
  } else {
    /* One visit, so one date and one time in the whole message. readMove isn't used: it would call
    "kal saadhe teen baje appointment book karo" an existing visit. */
    const whole = (mentions: Mention[], value: string[]) => (distinct(mentions) === 1 && mentions[0]!.readable ? value : []);
    const date = decide(plain, dates, whole(dates, dateValue(parseDate(plain, today))), dates.length > 0, [raw.newDate, raw.originalDate], "first");
    const time = decide(plain, times, whole(times, timeOptions(parseTime(plain))), times.length > 0, [raw.newTime, raw.originalTime], "first");
    if (raw.intent === "BOOK_APPOINTMENT") {
      request = {
        intent: raw.intent,
        ...people,
        ...put("specialization", name("specialization", raw.specialization, false)),
        ...put("date", asDate(settle("date", true, date))),
        ...put("time", asTime(settle("time", true, time))),
      };
    } else {
      request = {
        intent: raw.intent,
        ...people,
        ...put("originalDate", asDate(settle("originalDate", false, date))),
        ...put("originalTime", asTime(settle("originalTime", false, time))),
      };
    }
  }

  return issues.length === 0 ? { outcome: "valid", request, dropped } : { outcome: "clarify", request, issues: issues.sort(byOrder), dropped };
}

/* ---- After the records were looked up ------------------------------------------------------------ */

/* What an authorized lookup found. partial: only part of a name matched ("Ram" and Ramesh). */
export type Match = "one" | "partial" | "several" | "none";
export type Matches = { patient?: Match; doctor?: Match; appointment?: Match };
const MATCH_REASON = { partial: "partial_match", several: "several_matches", none: "no_match" } as const;

/* Anything but exactly one full match becomes a question; the closest one is never taken. */
export function checkMatches(result: ExtractionResult, found: Matches): ExtractionResult {
  if (result.outcome !== "valid" && result.outcome !== "clarify") return result;
  const more = (["patient", "doctor", "appointment"] as const).flatMap((field): Issue[] => {
    const match = found[field];
    return match === undefined || match === "one" ? [] : [{ field, reason: MATCH_REASON[match] }];
  });
  if (more.length === 0) return result;
  const issues = [...(result.outcome === "clarify" ? result.issues : []), ...more].sort(byOrder);
  return { outcome: "clarify", request: result.request, issues, dropped: result.dropped };
}

const QUESTION: Record<Field, ReplyTemplateKey> = {
  intent: "question.rephrase",
  patient: "question.which_patient",
  doctor: "question.which_doctor",
  specialization: "question.which_doctor",
  appointment: "question.which_appointment",
  originalDate: "question.which_appointment",
  originalTime: "question.which_appointment",
  date: "question.which_date",
  newDate: "question.which_date",
  time: "question.which_slot",
  newTime: "question.which_slot",
};
/* The existing question that asks for this. The first issue is the one to ask about. */
export const questionFor = (issue: Issue): ReplyTemplateKey => QUESTION[issue.field];
