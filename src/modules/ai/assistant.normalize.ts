/* Plan 70d: reads one assistant message before the model sees it (docs/09 §6 stage 1).

Copied from the staff AI preview's demo engine (frontend/src/features/staff/assistant/normalize.ts,
parse.ts and lexicon.ts, plan 36d), which stays unchanged and demo-only. This server copy is the
reference from now on. Pure and deterministic; the text is never logged or stored.

- language: any Devanagari → hi; a Hinglish marker word → hinglish; an English function word → en.
- dates: ISO, day-first "5/12", "14 Dec", today/tomorrow/aaj/कल/parso, weekdays. In a scheduling
  assistant "kal" and "parso" are read forwards (tomorrow, the day after): the booking window never
  contains a past date, and the server shows the resolved date in every question and draft.
- times: "4pm", "शाम 4 बजे" and "16:00" are definite; "4 baje" is ambiguous (both readings kept for
  this turn only, and matched against real free slots).
- number words (plan 83): one to twelve in English, Hinglish and Hindi, read only as a clock time
  next to a time word ("chaar baje", "saadhe teen baje"). The message itself is never rewritten, so a
  name such as "Dr Das" stays a name. Anything unclear gives no time, and the flow asks.
- half hours (plan 85): "saadhe 4 pm" and "half past 4 pm" are 16:30, not 16:00.
- medical: words that mark a medical question, used only to pick the refusal wording. */

import { addDays, weekdayOf } from "../../utils/clinic-time";

export type Language = "en" | "hi" | "hinglish";

export const MESSAGE_MAX = 500;

type WordList = { latin?: readonly string[]; devanagari?: readonly string[] };

const DEVANAGARI = /[ऀ-ॿ]/;
const DEVANAGARI_DIGIT = /[०-९]/g;

export const nfc = (word: string) => word.normalize("NFC");
export const hasDevanagari = (text: string) => DEVANAGARI.test(text);
export const asciiDigits = (text: string) => text.replace(DEVANAGARI_DIGIT, (d) => String(d.charCodeAt(0) - 0x0966));

export function tokenize(text: string): string[] {
  return text
    .split(/[\s,;!?()"“”‘’|।]+/u)
    .map((t) => t.replace(/^[.'-]+|[.\-]+$/g, ""))
    .map((t) => t.replace(/'s$/, ""))
    .filter((t) => t.length > 0);
}

export function hasAny(plain: string, words: WordList, devanagariInside = false): boolean {
  const padded = ` ${plain} `;
  if (words.latin?.some((w) => padded.includes(` ${w} `))) return true;
  return (words.devanagari ?? []).some((word) => {
    const w = nfc(word);
    return devanagariInside ? plain.includes(w) : padded.includes(` ${w} `);
  });
}

/* ---- Word lists ---------------------------------------------------------------------------------- */

const HINGLISH_MARKERS: ReadonlySet<string> = new Set([
  "karo", "kar", "karna", "kijiye", "hai", "hain", "kal", "aaj", "parso", "baje", "ka", "ki", "ke", "ko", "mein", "wala",
  "wali", "dhundo", "dhoondo", "dhundho", "khojo", "khali", "khaali", "batao", "badlo", "badal", "radd", "lagao", "subah",
  "shaam", "sham", "dopahar", "raat", "kya", "kab", "agle", "naya", "nayi", "chahiye", "mujhe", "unka", "unki", "saadhe",
  "sadhe", "aage", "milega", "milenge", "rakho", "mat", "bhi", "aur", "liye", "dikhao", "saath",
]);

const ENGLISH_MARKERS: ReadonlySet<string> = new Set([
  "the", "with", "for", "please", "at", "on", "is", "are", "can", "could", "tomorrow", "today", "appointment", "visit",
  "patient", "doctor", "find", "book", "cancel", "move", "when", "what", "who", "show", "free", "available", "time", "to",
  "a", "an", "my", "his", "her", "of", "in",
]);

const TODAY_WORDS: WordList = { latin: ["today", "aaj"], devanagari: ["आज"] };
const TOMORROW_WORDS: WordList = { latin: ["tomorrow", "tmrw", "kal"], devanagari: ["कल"] };
const DAY_AFTER_WORDS: WordList = { latin: ["day after tomorrow", "parso", "parson"], devanagari: ["परसों"] };

const WEEKDAY_WORDS: readonly WordList[] = [
  { latin: ["sunday", "sun", "ravivar", "raviwar", "itvaar", "itwar"], devanagari: ["रविवार", "इतवार"] },
  { latin: ["monday", "mon", "somvar", "somwar"], devanagari: ["सोमवार"] },
  { latin: ["tuesday", "tue", "tues", "mangalvar", "mangalwar"], devanagari: ["मंगलवार"] },
  { latin: ["wednesday", "wed", "budhvar", "budhwar"], devanagari: ["बुधवार"] },
  { latin: ["thursday", "thu", "thurs", "guruvar", "guruwar", "brihaspativar"], devanagari: ["गुरुवार", "बृहस्पतिवार"] },
  { latin: ["friday", "fri", "shukravar", "shukrawar"], devanagari: ["शुक्रवार"] },
  { latin: ["saturday", "sat", "shanivar", "shaniwar"], devanagari: ["शनिवार"] },
];

const MONTH_WORDS: readonly (readonly string[])[] = [
  ["jan", "january", "जनवरी"],
  ["feb", "february", "फरवरी"],
  ["mar", "march", "मार्च"],
  ["apr", "april", "अप्रैल"],
  ["may", "मई"],
  ["jun", "june", "जून"],
  ["jul", "july", "जुलाई"],
  ["aug", "august", "अगस्त"],
  ["sep", "sept", "september", "सितंबर", "सितम्बर"],
  ["oct", "october", "अक्टूबर"],
  ["nov", "november", "नवंबर", "नवम्बर"],
  ["dec", "december", "दिसंबर", "दिसम्बर"],
];

export const AM_WORDS: WordList = { latin: ["am", "a.m", "morning", "subah", "subha"], devanagari: ["सुबह"] };
export const PM_WORDS: WordList = {
  latin: ["pm", "p.m", "afternoon", "evening", "night", "dopahar", "dopehar", "shaam", "sham", "raat"],
  devanagari: ["दोपहर", "शाम", "रात"],
};
const OCLOCK_WORDS = ["baje", "o'clock", "oclock", "बजे"];
const HALF_PAST_WORDS = ["saadhe", "sadhe", "saade", "साढ़े", "साढे"];

/* Plan 83. The only number words that are read; everything else stays unread. "sat" is also Saturday, so
it counts as seven only directly before "baje". */
const NUMBER_WORDS: ReadonlyMap<string, number> = new Map(
  (
    [
      [1, ["one", "ek", "एक"]],
      [2, ["two", "do", "दो"]],
      [3, ["three", "teen", "tin", "तीन"]],
      [4, ["four", "chaar", "char", "चार"]],
      [5, ["five", "paanch", "panch", "pach", "पाँच", "पांच", "पाच"]],
      [6, ["six", "chhe", "chhah", "chah", "che", "छह", "छः", "छ:", "छे"]],
      [7, ["seven", "saat", "sat", "सात"]],
      [8, ["eight", "aath", "ath", "आठ"]],
      [9, ["nine", "nau", "नौ"]],
      [10, ["ten", "das", "dus", "दस"]],
      [11, ["eleven", "gyarah", "gyaarah", "ग्यारह"]],
      [12, ["twelve", "barah", "baarah", "बारह"]],
    ] as const
  ).flatMap(([n, words]) => words.map((w) => [nfc(w), n] as const)),
);

type Quarter = "sava" | "saadhe" | "paune";
const QUARTER_WORDS: ReadonlyMap<string, Quarter> = new Map([
  ...["sava", "sawa", "सवा"].map((w) => [nfc(w), "sava"] as const),
  ...HALF_PAST_WORDS.map((w) => [nfc(w), "saadhe"] as const),
  ...["paune", "पौने"].map((w) => [nfc(w), "paune"] as const),
]);

const setOf = (...words: string[]): ReadonlySet<string> => new Set(words.map(nfc));
/* A number word straight after one of these is part of something this reader doesn't support. */
const UNSUPPORTED_BEFORE = setOf(
  "twenty", "thirty", "forty", "fifty", "bees", "tees", "chalis", "chaalis", "pachas", "pachaas", "बीस", "तीस", "चालीस", "पचास",
  "past", "half", "quarter", "dedh", "dhai", "डेढ़", "ढाई",
);
/* "teen baje pandrah minute": the hour alone would be wrong. */
const MINUTES_AFTER = setOf("fifteen", "twenty", "thirty", "forty", "fifty", "pandrah", "bees", "tees", "chalis", "chaalis", "pachas", "pachaas", "पंद्रह", "पन्द्रह", "बीस", "तीस", "चालीस", "पचास");
/* A length or an amount, not a time. */
const UNIT_WORDS = setOf(
  "ghanta", "ghante", "hour", "hours", "minute", "minutes", "min", "mins", "din", "day", "days", "hafte", "mahine", "saal", "sau", "hazaar", "hazar", "lakh", "rupaye", "rs",
  "घंटा", "घंटे", "घण्टे", "मिनट", "दिन", "हफ्ते", "महीने", "साल", "सौ", "हज़ार", "हजार", "लाख", "रुपये",
);
const BETWEEN_NUMBERS = setOf("to", "or", "ya", "se", "या", "से");
const TITLE_WORDS = setOf("dr", "doctor", "doc", "डॉ", "डॉक्टर", "डाक्टर");
const DO_IT = setOf("kar", "kara", "karwa", "कर", "करा", "करवा"); // "kar do" is "do it", not two

/* Only used to choose between the two refusal wordings, never to refuse on its own. */
const MEDICAL_WORDS: WordList = {
  latin: [
    "medicine", "medicines", "tablet", "tablets", "dose", "dosage", "prescribe", "prescription", "diagnose", "diagnosis",
    "symptom", "symptoms", "treatment", "dawai", "dawa", "goli", "ilaaj", "ilaj", "side effect", "side effects",
  ],
  devanagari: ["दवाई", "दवा", "गोली", "इलाज", "लक्षण", "खुराक"],
};

const HELP_WORDS: WordList = {
  latin: ["help", "what can you do", "madad", "kya kar sakte", "hello", "hi", "namaste", "hey"],
  devanagari: ["मदद", "नमस्ते"],
};

/* ---- Normalize --------------------------------------------------------------------------------- */

export type DateHint =
  | { kind: "date"; date: string }
  /* A written date that has already gone. Never moved to next year. */
  | { kind: "past"; date: string }
  | { kind: "invalid" };

export type TimeHint =
  | { kind: "time"; time: string }
  /* An hour without morning or evening: both readings, morning first. */
  | { kind: "ambiguous"; options: [string, string] }
  | { kind: "invalid" };

export type NormalizedMessage = {
  /* Lower case, NFC, ASCII digits, single spaces. In memory for this request only. */
  plain: string;
  language: Language | null;
  date: DateHint | null;
  time: TimeHint | null;
  medical: boolean;
  help: boolean;
};

export function detectLanguage(text: string): Language | null {
  if (hasDevanagari(text)) return "hi";
  const tokens = tokenize(text.toLowerCase());
  if (tokens.some((t) => HINGLISH_MARKERS.has(t))) return "hinglish";
  if (tokens.some((t) => ENGLISH_MARKERS.has(t))) return "en";
  return null;
}

export function normalizeMessage(input: string, today: string): NormalizedMessage {
  const raw = asciiDigits(input.normalize("NFC")).replace(/\s+/g, " ").trim();
  const plain = tokenize(raw.toLowerCase()).join(" ");
  return {
    plain,
    language: detectLanguage(raw),
    date: parseDate(plain, today),
    time: parseTime(plain),
    medical: hasAny(plain, MEDICAL_WORDS, true),
    help: hasAny(plain, HELP_WORDS),
  };
}

/* ---- Dates ------------------------------------------------------------------------------------- */

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

const MONTH_ALTERNATION = MONTH_WORDS.flat()
  .map(nfc)
  .sort((a, b) => b.length - a.length)
  .join("|");
const DAY_MONTH_RE = new RegExp(`(?:^| )(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH_ALTERNATION})(?: (\\d{4}))?(?= |$)`);
const MONTH_DAY_RE = new RegExp(`(?:^| )(${MONTH_ALTERNATION}) (\\d{1,2})(?:st|nd|rd|th)?(?: (\\d{4}))?(?= |$)`);
const monthIndex = (word: string) => MONTH_WORDS.findIndex((names) => names.map(nfc).includes(word)) + 1;

function written(y: number, m: number, d: number, today: string): DateHint {
  const date = validDate(y, m, d);
  if (!date) return { kind: "invalid" };
  return date < today ? { kind: "past", date } : { kind: "date", date };
}

const OCLOCK = OCLOCK_WORDS.map(nfc).join("|");
const SAT_OCLOCK_RE = new RegExp(`(^| )sat(?= (?:${OCLOCK})(?: |$))`, "g");

/* Every date in the message, in reading order (plan 83). Each span is read by parseDate. */
const DAY_WORDS = [DAY_AFTER_WORDS, TOMORROW_WORDS, TODAY_WORDS, ...WEEKDAY_WORDS]
  .flatMap((w) => [...(w.latin ?? []), ...(w.devanagari ?? [])])
  .map(nfc)
  .sort((a, b) => b.length - a.length)
  .join("|");
const ANY_DATE_RE = new RegExp(
  "(?<=^| )(?:" +
    [
      "\\d{4}-\\d{1,2}-\\d{1,2}",
      "\\d{1,2}\\/\\d{1,2}(?:\\/(?:\\d{4}|\\d{2}))?",
      `\\d{1,2}(?:st|nd|rd|th)? (?:of )?(?:${MONTH_ALTERNATION})(?: \\d{4})?`,
      `(?:${MONTH_ALTERNATION}) \\d{1,2}(?:st|nd|rd|th)?(?: \\d{4})?`,
      `(?!sat (?:${OCLOCK})(?: |$))(?:${DAY_WORDS})`,
    ].join("|") +
    ")(?= |$)",
  "g",
);
export const findDates = (plain: string): Span[] => [...plain.matchAll(ANY_DATE_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));

/* The date in a message (or in a model's dateHint), relative to the clinic's today. */
export function parseDate(plain: string, today: string): DateHint | null {
  const year = Number(today.slice(0, 4));
  const iso = plain.match(/(?:^| )(\d{4})-(\d{1,2})-(\d{1,2})(?= |$)/);
  if (iso) return written(Number(iso[1]), Number(iso[2]), Number(iso[3]), today);

  // Day first, as written in India: 5/12 is 5 December.
  const dm = plain.match(/(?:^| )(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?= |$)/);
  if (dm) {
    const y = dm[3] ? (dm[3].length === 2 ? 2000 + Number(dm[3]) : Number(dm[3])) : year;
    return written(y, Number(dm[2]), Number(dm[1]), today);
  }
  const dayMonth = plain.match(DAY_MONTH_RE);
  if (dayMonth) return written(dayMonth[3] ? Number(dayMonth[3]) : year, monthIndex(dayMonth[2]!), Number(dayMonth[1]), today);
  const monthDay = plain.match(MONTH_DAY_RE);
  if (monthDay) return written(monthDay[3] ? Number(monthDay[3]) : year, monthIndex(monthDay[1]!), Number(monthDay[2]), today);

  if (hasAny(plain, DAY_AFTER_WORDS)) return { kind: "date", date: addDays(today, 2) };
  if (hasAny(plain, TOMORROW_WORDS)) return { kind: "date", date: addDays(today, 1) };
  if (hasAny(plain, TODAY_WORDS)) return { kind: "date", date: today };

  // A weekday means its next occurrence after today ("Monday" said on a Monday is next week).
  // "sat baje" is seven o'clock, not Saturday.
  const days = plain.replace(SAT_OCLOCK_RE, "$1saat");
  const day = WEEKDAY_WORDS.findIndex((w) => hasAny(days, w));
  if (day >= 0) {
    const ahead = (day - weekdayOf(today) + 7) % 7 || 7;
    return { kind: "date", date: addDays(today, ahead) };
  }
  return null;
}

/* ---- Times ------------------------------------------------------------------------------------- */

const hhmm = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

function withMeridiem(h: number, m: number, meridiem: "am" | "pm"): TimeHint {
  if (h < 1 || h > 12) return h >= 13 && h <= 23 && meridiem === "pm" ? { kind: "time", time: hhmm(h, m) } : { kind: "invalid" };
  const hour = meridiem === "am" ? h % 12 : (h % 12) + 12;
  return { kind: "time", time: hhmm(hour, m) };
}

function fromHour(h: number, m: number, meridiem: "am" | "pm" | null, padded = false): TimeHint {
  if (h > 23 || m > 59) return { kind: "invalid" };
  if (meridiem) return withMeridiem(h, m, meridiem);
  if (h >= 13 || h === 0 || padded) return { kind: "time", time: hhmm(h, m) };
  return { kind: "ambiguous", options: [hhmm(h % 12, m), hhmm((h % 12) + 12, m)] };
}

function meridiemWord(plain: string): "am" | "pm" | null {
  if (hasAny(plain, PM_WORDS)) return "pm";
  if (hasAny(plain, AM_WORDS)) return "am";
  return null;
}

const HALF = HALF_PAST_WORDS.map(nfc).join("|");
/* Plan 85: "saadhe 4 pm" and "half past 4 pm", read before the plain "4 pm" inside them. */
const HALF_RE = new RegExp(`(?:^| )(?:${HALF}|half past) (\\d{1,2})(?: ?(am|pm|a\\.m|p\\.m))?(?= |$)`);
const QUARTER = [...QUARTER_WORDS.keys()].join("|");
const SAVA_PAUNE = [...QUARTER_WORDS].flatMap(([w, q]) => (q === "saadhe" ? [] : [w])).join("|");
const SAVA_PAUNE_RE = new RegExp(`(?:^| )(${SAVA_PAUNE}) (\\d{1,2}) ?(${OCLOCK}|am|pm|a\\.m|p\\.m)?(?: ([^ ]+))?(?= |$)`);

const LATE_MORNING: WordList = { latin: [...AM_WORDS.latin!, "afternoon", "dopahar", "dopehar"], devanagari: [...AM_WORDS.devanagari!, "दोपहर"] };
const LATE_NIGHT: WordList = { latin: ["night", "raat"], devanagari: ["रात"] };

/* sava +15, saadhe +30, paune -15 minutes. */
function quarterTime(quarter: Quarter, h: number, plain: string): TimeHint {
  if (h < 1 || h > 23) return { kind: "invalid" };
  if (quarter !== "paune") return fromHour(h, quarter === "sava" ? 15 : 30, meridiemWord(plain));
  // 11:45 falls in the other half of the day than twelve does: "dopahar paune barah" is 11:45 in the morning.
  if (h === 12) return fromHour(11, 45, hasAny(plain, LATE_NIGHT) ? "pm" : hasAny(plain, LATE_MORNING) && !hasAny(plain, { latin: ["am"] }) ? "am" : null);
  return fromHour(h === 1 ? 12 : h - 1, 45, meridiemWord(plain));
}

/* Where something was found in the plain message. */
export type Span = { start: number; end: number };

const isOclock = (w: string | undefined) => w !== undefined && OCLOCK_WORDS.some((o) => nfc(o) === w);
const isAmPm = (w: string | undefined) => w !== undefined && /^(?:am|pm|a\.m|p\.m)$/.test(w);

/* Clock times written with a number word. Each check errs towards finding nothing. */
function wordTimes(plain: string): Array<Span & { hour: number; quarter: Quarter | null }> {
  const words = [...plain.matchAll(/[^ ]+/g)].map((m) => ({ w: m[0], start: m.index, end: m.index + m[0].length }));
  const dates = findDates(plain);
  const inDate = (i: number) => words[i] !== undefined && dates.some((d) => words[i]!.start >= d.start && words[i]!.end <= d.end);
  const at = (i: number) => (inDate(i) ? undefined : words[i]?.w);
  const isNumber = (i: number) => {
    const w = at(i);
    if (w === undefined || TITLE_WORDS.has(at(i - 1) ?? "")) return false; // "Dr Das"
    if (w === "do" || w === nfc("दो")) return !DO_IT.has(at(i - 1) ?? "");
    return NUMBER_WORDS.has(w) || /^\d{1,2}$/.test(w);
  };

  const found: Array<Span & { hour: number; quarter: Quarter | null }> = [];
  for (let i = 0; i < words.length; i++) {
    const word = at(i);
    const hour = word === undefined ? undefined : NUMBER_WORDS.get(word);
    if (hour === undefined) continue;
    const quarter = QUARTER_WORDS.get(at(i - 1) ?? "") ?? null;
    const next = at(i + 1);
    const before = quarter ? i - 2 : i - 1;

    // What stands before it: a name, another number, or a form that isn't supported.
    const previous = at(before) ?? "";
    if (TITLE_WORDS.has(previous) || UNSUPPORTED_BEFORE.has(previous) || isNumber(before)) continue;
    if (BETWEEN_NUMBERS.has(previous) && (isNumber(before - 1) || UNSUPPORTED_BEFORE.has(at(before - 1) ?? "") || UNIT_WORDS.has(at(before - 1) ?? ""))) continue;

    // What makes it a time.
    const marked = isOclock(next) || (word !== "sat" && isAmPm(next));
    if (marked) {
      const after = at(i + 2) ?? "";
      if (MINUTES_AFTER.has(after) || (/^\d{1,2}$/.test(after) && UNIT_WORDS.has(at(i + 3) ?? ""))) continue;
      found.push({ start: words[quarter ? i - 1 : i]!.start, end: words[i + 1]!.end, hour, quarter });
      continue;
    }
    if (word === "sat") continue;
    if (quarter) {
      if (meridiemWord(plain) && !UNIT_WORDS.has(next ?? "") && !isNumber(i + 1)) found.push({ start: words[i - 1]!.start, end: words[i]!.end, hour, quarter });
      continue;
    }
    if (previous === "at") {
      const rest = plain.slice(words[i]!.end);
      const then = next === "on" ? i + 2 : i + 1;
      if (then >= words.length ? next === undefined : inDate(then) || /^ in the (?:morning|afternoon|evening)(?= |$)/.test(rest)) {
        found.push({ start: words[i - 1]!.start, end: words[i]!.end, hour, quarter: null });
      }
    }
  }
  return found;
}

export function parseTime(plain: string): TimeHint | null {
  if (/(?:^| )(?:noon|midday)(?= |$)/.test(plain)) return { kind: "time", time: "12:00" };
  const shifted = plain.match(SAVA_PAUNE_RE);
  if (shifted && (shifted[3] || (meridiemWord(plain) && !UNIT_WORDS.has(shifted[4] ?? "")))) {
    return quarterTime(QUARTER_WORDS.get(shifted[1]!)!, Number(shifted[2]), plain);
  }
  const half = plain.match(HALF_RE);
  if (half?.[2]) return fromHour(Number(half[1]), 30, half[2].startsWith("a") ? "am" : "pm");
  const explicit = plain.match(/(?:^| |@)(\d{1,2})(?:[:.](\d{2}))? ?(am|pm|a\.m|p\.m)(?= |$)/);
  if (explicit) {
    const h = Number(explicit[1]);
    const m = Number(explicit[2] ?? 0);
    if (m > 59) return { kind: "invalid" };
    return withMeridiem(h, m, explicit[3]!.startsWith("a") ? "am" : "pm");
  }
  const meridiem = meridiemWord(plain);
  if (half) return fromHour(Number(half[1]), 30, meridiem);
  const colon = plain.match(/(?:^| |@)(\d{1,2}):(\d{2})(?= |$)/);
  if (colon) return fromHour(Number(colon[1]), Number(colon[2]), meridiem, colon[1]!.length === 2 && colon[1]!.startsWith("0"));
  const oclock = plain.match(new RegExp(`(?:^| )(\\d{1,2}) (?:${OCLOCK})(?= |$)`));
  if (oclock) return fromHour(Number(oclock[1]), 0, meridiem);
  const at = plain.match(/(?:^| )(?:at|@) ?(\d{1,2})(?= |$)/);
  if (at) return fromHour(Number(at[1]), 0, meridiem);
  const word = wordTimes(plain)[0];
  if (word) return word.quarter ? quarterTime(word.quarter, word.hour, plain) : fromHour(word.hour, 0, meridiem);
  return null;
}

const DIGIT_TIME_RE = new RegExp(
  "(?<=^| |@)(?:" +
    [
      `(?:at )?(?:(?:${QUARTER}|half past) )?\\d{1,2}(?:[:.]\\d{2})? ?(?:am|pm|a\\.m|p\\.m|${OCLOCK})`,
      `(?:at )?(?:${QUARTER}|half past) \\d{1,2}`,
      "(?:at )?\\d{1,2}:\\d{2}",
      "at \\d{1,2}",
      "noon|midday",
    ].join("|") +
    ")(?= |$)",
  "g",
);

/* Every clock time in the message, in reading order (plan 83). Each span is read by parseTime. */
export function findTimes(plain: string): Span[] {
  const digits = [...plain.matchAll(DIGIT_TIME_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const dates = findDates(plain);
  const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
  return [...digits, ...wordTimes(plain).map(({ start, end }) => ({ start, end }))]
    .filter((t) => !dates.some((d) => overlaps(d, t)))
    .sort((a, b) => a.start - b.start);
}

/* The times a hint can mean: one for a definite time, two for an ambiguous hour. */
export const timeOptions = (hint: TimeHint | null): string[] =>
  !hint || hint.kind === "invalid" ? [] : hint.kind === "time" ? [hint.time] : [...hint.options];
