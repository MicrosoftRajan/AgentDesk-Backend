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
const TOMORROW_WORDS: WordList = { latin: ["tomorrow", "kal"], devanagari: ["कल"] };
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

const AM_WORDS: WordList = { latin: ["am", "a.m", "morning", "subah", "subha"], devanagari: ["सुबह"] };
const PM_WORDS: WordList = {
  latin: ["pm", "p.m", "afternoon", "evening", "night", "dopahar", "dopehar", "shaam", "sham", "raat"],
  devanagari: ["दोपहर", "शाम", "रात"],
};
const OCLOCK_WORDS = ["baje", "o'clock", "oclock", "बजे"];
const HALF_PAST_WORDS = ["saadhe", "sadhe", "saade", "साढ़े"];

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
  const day = WEEKDAY_WORDS.findIndex((w) => hasAny(plain, w));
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

const OCLOCK = OCLOCK_WORDS.map(nfc).join("|");
const HALF = HALF_PAST_WORDS.map(nfc).join("|");

export function parseTime(plain: string): TimeHint | null {
  if (/(?:^| )(?:noon|midday)(?= |$)/.test(plain)) return { kind: "time", time: "12:00" };
  const explicit = plain.match(/(?:^| |@)(\d{1,2})(?:[:.](\d{2}))? ?(am|pm|a\.m|p\.m)(?= |$)/);
  if (explicit) {
    const h = Number(explicit[1]);
    const m = Number(explicit[2] ?? 0);
    if (m > 59) return { kind: "invalid" };
    return withMeridiem(h, m, explicit[3]!.startsWith("a") ? "am" : "pm");
  }
  const meridiem = meridiemWord(plain);
  const half = plain.match(new RegExp(`(?:^| )(?:${HALF}) (\\d{1,2})(?= |$)`));
  if (half) return fromHour(Number(half[1]), 30, meridiem);
  const colon = plain.match(/(?:^| |@)(\d{1,2}):(\d{2})(?= |$)/);
  if (colon) return fromHour(Number(colon[1]), Number(colon[2]), meridiem, colon[1]!.length === 2 && colon[1]!.startsWith("0"));
  const oclock = plain.match(new RegExp(`(?:^| )(\\d{1,2}) (?:${OCLOCK})(?= |$)`));
  if (oclock) return fromHour(Number(oclock[1]), 0, meridiem);
  const at = plain.match(/(?:^| )(?:at|@) ?(\d{1,2})(?= |$)/);
  if (at) return fromHour(Number(at[1]), 0, meridiem);
  return null;
}

/* The times a hint can mean: one for a definite time, two for an ambiguous hour. */
export const timeOptions = (hint: TimeHint | null): string[] =>
  !hint || hint.kind === "invalid" ? [] : hint.kind === "time" ? [hint.time] : [...hint.options];
