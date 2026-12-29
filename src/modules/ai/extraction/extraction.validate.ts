/* Plan 84: turns a model's extraction into a request that is complete and grounded, or into the list of
what to ask. Pure and deterministic: no database, no provider, no logging. "valid" is not permission
to act: record lookup, the draft and a person's confirmation still follow.

- The action must be asked for in the transcript, for one visit (extraction.intent.ts, plans 85 and 87).
- Names must be found in the transcript (extraction.evidence.ts).
- Dates and times are read by the server from the whole transcript, with the same readers as the
  assistant. The model's quote can agree or raise a doubt, never supply a value. Reading only its quote
  would be unsafe: "paanch baje" can be quoted out of "chaar paanch baje".
- Required fields depend on the intent, for the front desk. Patients come later (plan 84 §K). */
import type { Intent } from "../assistant.envelope";
import { readMove } from "../assistant.move";
import { AM_WORDS, findDates, findTimes, nfc, parseDate, parseTime, PM_WORDS, timeOptions, type DateHint, type Span } from "../assistant.normalize";
import type { ReplyTemplateKey } from "../reply-descriptor";
import { correctedSpans, settle as settled } from "./extraction.correct";
import { checkName, cleanText, findQuote, overlaps, type Evidence, type NameField } from "./extraction.evidence";
import { asksForMany, asksForOther, asksWho, asMove, readAction, type Action } from "./extraction.intent";
import type { RawExtraction } from "./extraction.schema";

export type DateField = { date: string; evidence: Evidence };
/* A single time, or both readings of an unclear hour ("3 baje"). Only one of them can be meant, so
nothing may use an unresolved time as if it were settled. */
export type TimeField =
  | { status: "resolved"; time: string; evidence: Evidence }
  | { status: "unresolved"; options: [string, string]; evidence: Evidence };

/* Names as spoken, not records: nobody has looked them up or checked access to them yet. */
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
  /* Probably this patient: they may be offered, never taken (plan 94). */
  | "unconfirmed"
  | "conflict"
  | "negated"
  | "am_or_pm"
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
  /* Complete and grounded, and every value is single. */
  | { outcome: "valid"; request: AppointmentRequest; dropped: Issue[] }
  /* Everything was said, but an hour has two readings (issues: am_or_pm). The caller may settle it with
  free slots or the patient's own visits only when exactly one reading fits; otherwise it asks. */
  | { outcome: "unresolved"; request: AppointmentRequest; issues: Issue[]; dropped: Issue[] }
  /* issues: what to ask. An hour with two readings isn't listed, but stays unresolved in the request. */
  | { outcome: "clarify"; request: AppointmentRequest | null; issues: Issue[]; dropped: Issue[] }
  /* Clear, but nothing this assistant does. */
  | { outcome: "unsupported" }
  /* Something the assistant does, but not through this contract (free times, lists, summaries). */
  | { outcome: "other_task"; intent: Intent };

/* ---- Intent -------------------------------------------------------------------------------------- */

const isAction = (intent: RawExtraction["intent"]): intent is Action => intent === "BOOK_APPOINTMENT" || intent === "CANCEL_APPOINTMENT" || intent === "RESCHEDULE_APPOINTMENT";

/* ---- Dates and times ----------------------------------------------------------------------------- */

const any = (words: readonly string[]) => `(?:${words.map(nfc).join("|")})`;
const OR = any(["or", "ya", "या"]);
/* Limits, ranges and refusals: "by 3 pm", "3 se 5 baje", "4 baje ke baad", "Monday ko nahi". There is no
field for them, so the value next to them is never taken as the exact one. */
const NOT_THIS_BEFORE = new RegExp(
  `(?:^| )(?:${OR}|past|quarter to|after|before|by|until|till|around|about|approximately|not|except|between|lagbhag|kareeb|karib|${any(["लगभग", "करीब", "क़रीब"])}|` +
    `\\d{1,2}(?::\\d{2})? ${any(["to", "se", "and", "aur", "से", "और"])}) (?:at )?$`,
);
const NOT_THIS_AFTER = new RegExp(
  `^(?: ${any(["ko", "को"])})? (?:${OR}|onwards?|${any(["nahi", "nahin", "mat", "नहीं", "मत", "tak", "तक"])}|` +
    `${any(["ke", "के"])} ${any(["baad", "bad", "aas", "aaspaas", "kareeb", "karib", "beech", "बाद", "आस", "आसपास", "करीब", "क़रीब", "बीच"])}|` +
    `${any(["se", "से"])} ${any(["pehle", "pahle", "phle", "पहले"])})(?= |$)`,
);
/* "Monday ko nahi aa payegi, uski visit cancel karo": Monday is the visit's day. Only for a cancellation. */
const CANT_COME_AFTER = new RegExp(`^ ${any(["ko", "को"])} ${any(["nahi", "nahin", "nhi", "नहीं", "नही"])} ${any(["aa", "aayega", "aayegi", "aayenge", "aaega", "aaegi", "आ", "आएगा", "आएगी", "आएंगे", "आयेगा", "आयेगी"])}(?= |$)`);
const DAY_PART_ONLY = new RegExp(`^(?:${any([AM_WORDS, PM_WORDS].flatMap((w) => [...w.latin!, ...w.devanagari!]))}| |ko|को)+$`);

/* One date or time in the transcript. unsure: the words around it say it isn't simply that value. */
type Mention = { values: string[]; past: boolean; readable: boolean; unsure: boolean; evidence: Evidence };

function mentionsOf(plain: string, kind: "date" | "time", today: string, action: Action): Mention[] {
  const corrected = correctedSpans(plain);
  const spans = (kind === "date" ? findDates(plain) : findTimes(plain)).filter((s) => !corrected.some((c) => c.start === s.start));
  return spans.map((span: Span) => {
    const text = plain.slice(span.start, span.end);
    const hint = kind === "date" ? parseDate(text, today) : null;
    const values = kind === "date" ? dateValue(hint) : timeOptions(parseTime(text));
    return {
      values,
      past: hint?.kind === "past",
      readable: values.length > 0,
      unsure: NOT_THIS_BEFORE.test(plain.slice(0, span.start)) || (NOT_THIS_AFTER.test(plain.slice(span.end)) && !(action === "CANCEL_APPOINTMENT" && kind === "date" && CANT_COME_AFTER.test(plain.slice(span.end)))),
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
  const askIntent = (reason: Reason): ExtractionResult => ({ outcome: "clarify", request: null, issues: [{ field: "intent", reason }], dropped: [] });
  if (asksForMany(plain) || asksForOther(plain)) return { outcome: "unsupported" };
  /* What was meant, without a corrected day or time. Names and quotes are still checked in the full text. */
  const meant = settled(plain);
  const action = readAction(meant);
  /* Plan 100: "cancel the visit of Rahul or Rohan" is often UNCLEAR to the model, although only the person is.
  When the words name one action and the person really is what's missing, the question is about the person. If the
  person is known, something else is unclear and the whole message is asked again. */
  const unclear = raw.intent === "UNCLEAR";
  if ("problem" in action) return askIntent(unclear ? "missing" : action.problem);
  if (!unclear && action.asked !== raw.intent) return askIntent("conflict");
  const asked: Action = action.asked;

  const issues: Issue[] = [];
  const dropped: Issue[] = [];

  /* People */
  const name = (field: "patient" | "doctor" | "specialization", quote: string | null, required: boolean): NameField | undefined => {
    const said = quote !== null && cleanText(quote) !== "";
    const checked = said ? checkName(plain, quote, field) : null;
    if (checked && !("problem" in checked)) return checked;
    const reason = checked?.problem;
    if (reason === "ambiguous" || reason === "unconfirmed" || (reason === "wrong_role" && required)) issues.push({ field, reason });
    else {
      if (reason) dropped.push({ field, reason });
      if (required) issues.push({ field, reason: "missing" });
    }
    return undefined;
  };
  let patient = name("patient", raw.patientName, true);
  let doctor = name("doctor", raw.doctorName, asked === "BOOK_APPOINTMENT");
  if (patient && doctor && overlaps(patient.evidence, doctor.evidence)) {
    issues.push({ field: "patient", reason: "ambiguous" }, { field: "doctor", reason: "ambiguous" });
    patient = doctor = undefined;
  }
  if (asksWho(plain)) {
    if (!issues.some((i) => i.field === "patient")) issues.push({ field: "patient", reason: "ambiguous" });
    patient = undefined;
  }
  if (unclear && patient) return askIntent("missing");
  const people = { ...(patient ? { patient } : {}), ...(doctor ? { doctor } : {}) };

  /* When */
  const dates = mentionsOf(plain, "date", today, action.asked);
  const times = mentionsOf(plain, "time", today, action.asked);
  const settle = (field: Field, required: boolean, result: ReturnType<typeof decide>): { value: string[]; evidence: Evidence } | undefined => {
    if (result.invented) dropped.push({ field, reason: "not_in_transcript" });
    if ("value" in result.reading) return result.reading;
    if (required || result.reading.reason !== "missing") issues.push({ field, reason: result.reading.reason });
    return undefined;
  };
  const asDate = (r: ReturnType<typeof settle>): DateField | undefined => r && { date: r.value[0]!, evidence: r.evidence };
  const twoReadings: Issue[] = [];
  const asTime = (field: Field, r: ReturnType<typeof settle>): TimeField | undefined => {
    if (!r) return undefined;
    const [first, second] = r.value;
    if (second === undefined) return { status: "resolved", time: first!, evidence: r.evidence };
    twoReadings.push({ field, reason: "am_or_pm" });
    return { status: "unresolved", options: [first!, second], evidence: r.evidence };
  };
  const put = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

  let request: AppointmentRequest;
  if (asked === "RESCHEDULE_APPOINTMENT") {
    const move = readMove(asMove(meant), today);
    const [fromDate, toDate] = [dateValue(move.original.date), dateValue(move.target.date)];
    const [fromTime, toTime] = [timeOptions(move.original.time), timeOptions(move.target.time)];
    /* Dates or times in the message that got neither role. */
    const spare = (mentions: Mention[], ...placed: string[][]) => mentions.some((m) => !placed.some((v) => fits(m, v)));
    /* "Move it to Wednesday": the model sometimes gives the one day for both sides. The server's reading says
    which side it is, so the copy on the other side is no doubt about it. */
    const original = (quote: string | null, other: string | null, value: string[]) => (value.length === 0 && quote !== null && other !== null && cleanText(quote) === cleanText(other) ? null : quote);
    request = {
      intent: asked,
      ...people,
      ...put("originalDate", asDate(settle("originalDate", false, decide(plain, dates, fromDate, false, [original(raw.originalDate, raw.newDate, fromDate)], "first")))),
      ...put("originalTime", asTime("originalTime", settle("originalTime", false, decide(plain, times, fromTime, false, [original(raw.originalTime, raw.newTime, fromTime)], "first")))),
      ...put("newDate", asDate(settle("newDate", true, decide(plain, dates, toDate, spare(dates, fromDate), [raw.newDate], "last")))),
      ...put("newTime", asTime("newTime", settle("newTime", true, decide(plain, times, toTime, spare(times, fromTime), [raw.newTime], "last")))),
    };
  } else {
    /* One visit, so one date and one time in the whole message. readMove isn't used: it would call
    "kal saadhe teen baje appointment book karo" an existing visit. */
    const whole = (mentions: Mention[], value: string[]) => (distinct(mentions) === 1 && mentions[0]!.readable ? value : []);
    const date = decide(plain, dates, whole(dates, dateValue(parseDate(meant, today))), dates.length > 0, [raw.newDate, raw.originalDate], "first");
    const time = decide(plain, times, whole(times, timeOptions(parseTime(meant))), times.length > 0, [raw.newTime, raw.originalTime], "first");
    if (asked === "BOOK_APPOINTMENT") {
      request = {
        intent: asked,
        ...people,
        ...put("specialization", name("specialization", raw.specialization, false)),
        ...put("date", asDate(settle("date", true, date))),
        ...put("time", asTime("time", settle("time", true, time))),
      };
    } else {
      request = {
        intent: asked,
        ...people,
        ...put("originalDate", asDate(settle("originalDate", false, date))),
        ...put("originalTime", asTime("originalTime", settle("originalTime", false, time))),
      };
    }
  }

  if (issues.length > 0) return { outcome: "clarify", request, issues: issues.sort(byOrder), dropped };
  if (twoReadings.length > 0) return { outcome: "unresolved", request, issues: twoReadings.sort(byOrder), dropped };
  return { outcome: "valid", request, dropped };
}

/* ---- After the records were looked up ------------------------------------------------------------ */

/* What an authorized lookup found. partial: only part of a name matched ("Ram" and Ramesh). */
export type Match = "one" | "partial" | "several" | "none";
export type Matches = { patient?: Match; doctor?: Match; appointment?: Match };
const MATCH_REASON = { partial: "partial_match", several: "several_matches", none: "no_match" } as const;

/* Anything but exactly one full match becomes a question; the closest one is never taken. */
export function checkMatches(result: ExtractionResult, found: Matches): ExtractionResult {
  if (result.outcome === "unsupported" || result.outcome === "other_task") return result;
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
