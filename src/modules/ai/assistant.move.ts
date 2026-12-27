/* Plan 83: in a message about moving a visit, tells the visit's current date and time from the new
ones ("Tuesday ki 10 baje wali appointment Thursday ko 3 baje kar do"). Used only when the intent is
a reschedule; every other task keeps reading one date per message.

1. Find every date and time (assistant.normalize) and group the ones that belong together.
2. Give each group a role from the words around it: from X, X se, X wali, X ki appointment and
   "my X visit" mark the current one; "to Y", or being the only one left, marks the new one.
3. Read each group with the same parseDate and parseTime as everything else.
Two possible new dates, a range, or words that disagree are "unclear": the flow then asks. The first
date in a message is never taken as the new one just because it comes first. Pure; nothing is logged. */
import { AM_WORDS, findDates, findTimes, nfc, parseDate, parseTime, PM_WORDS, type DateHint, type Span, type TimeHint } from "./assistant.normalize";

export type When = { date: DateHint | null; time: TimeHint | null };
export type Move = {
  /* False: at most one date and time and no sign of a current one, so the message is read as usual. */
  marked: boolean;
  original: When;
  target: When;
  /* The new date can't be told apart: ask, and use no other source for it. */
  unclear: boolean;
};

/* The message names both the visit's current date or time and a new one. */
export const namesBoth = ({ original, target }: Move) => !!(original.date || original.time) && !!(target.date || target.time);

const NOTHING: When = { date: null, time: null };

const any = (...words: string[]) => `(?:${words.map(nfc).join("|")})`;
const END = "(?= |$)";
const VISIT = any("appointments?", "appoinment", "apointment", "appt", "visits?", "booking", "meeting", "अपॉइंटमेंट", "अपॉइन्टमेंट", "अपॉइंटमेन्ट", "अपॉइन्टमेन्ट", "अपाइंटमेंट", "अपोइंटमेंट", "विज़िट", "विजिट", "मुलाकात", "बुकिंग");
const MY = any("my", "mera", "meri", "mere", "मेरा", "मेरी", "मेरे");
const DO = any("kar", "karo", "kardo", "कर", "करो");
const DAY_PART = any(...[AM_WORDS, PM_WORDS].flatMap((w) => [...w.latin!.filter((x) => !/^[ap]\.?m$/.test(x)), ...w.devanagari!]));
const LINK = any("ko", "ki", "ka", "ke", "at", "on", "in", "the", "mein", "me", "sharp", "को", "की", "का", "के", "में");

/* Words between a date and a time that keep them together. */
const JOINED = new RegExp(`^(?: (?:${LINK}|${MY}|${DAY_PART}))* @?$`);
/* "my 4 pm appointment today", "my Tuesday visit at 10 am" */
const JOINED_BY_VISIT = new RegExp(`^ ${any("appointment", "visit", "booking", "meeting")}(?: (?:at|on))? $`);

const ORIGINAL_BEFORE = new RegExp(`(?:^| )(?:from|instead of)(?: ${any("my", "the", "this", "next", "on")})* $`);
const POSSESSIVE_BEFORE = /(?:^| )(?:my|his|her|their) $/;
const ORIGINAL_AFTER = [
  // "Monday wali", but not "kal wale slot mein"
  new RegExp(`^ ${any("wali", "wala", "wale", "vali", "vala", "vale", "वाली", "वाला", "वाले")}(?! ${any("slot", "time", "din", "samay", "स्लॉट", "समय", "दिन")}${END})${END}`),
  new RegExp(`^(?: ${any("ka", "ki", "ke", "का", "की", "के")})?(?: ${MY})* ${VISIT}${END}`),
  // "aaj ka Dr Rao wala appointment"
  new RegExp(`^ ${any("ka", "ki", "का", "की")}(?:(?! ${DO} ).)* ${VISIT}${END}`),
  new RegExp(`^ ${any("ko", "को")} ${any("jo", "जो")}${END}`),
  new RegExp(`^ ${any("ki", "ke", "की", "के")} ${any("jagah", "jagha", "bajay", "bajaye", "badle", "जगह", "बजाय", "बदले")}${END}`),
];
const HAS_VISIT = new RegExp(` ${VISIT}${END}`);
const VISIT_LATER = new RegExp(`^(?:(?! ${any("to", "kar")} ).)* ${VISIT}${END}`);
const SE_AFTER = new RegExp(`^ ${any("se", "से")}(?! ${any("pehle", "pahle", "baad", "पहले", "बाद")}${END})${END}`);
const TARGET_BEFORE = new RegExp(`(?:^| )to(?: ${any("the", "this", "next", "coming")})* $`);
const EITHER_OR = new RegExp(`^(?: ${any("ko", "को")})? ${any("or", "ya", "and", "aur", "या", "और")}(?: |$)`);
const RANGE_AFTER = new RegExp(`^ (?:${any("tak", "तक")}|${any("ke", "के")} ${any("beech", "बीच")})${END}`);
const RANGE_WORDS = new RegExp(`(?:^| )${any("between", "any day", "anyday", "any time", "anytime", "koi bhi", "kabhi bhi", "कोई भी", "कभी भी")}${END}`);

type Mention = Span & { kind: "date" | "time" };
type Group = Span & { date: Span | null; time: Span | null };

/* A time keeps the part of the day said next to it: "shaam 5 baje", "10 baje subah". */
function withDayPart(plain: string, times: Span[]): Span[] {
  const before = new RegExp(`(?:^| )(${DAY_PART})(?: ${any("ko", "ke", "mein", "me", "को", "के", "में")})* $`);
  const after = new RegExp(`^(?: ${any("in the", "ko", "को")})? ${DAY_PART}${END}`);
  const lefts = times.map((t, i) => {
    const from = i > 0 ? times[i - 1]!.end : 0;
    const m = plain.slice(from, t.start).match(before);
    return m ? from + m.index! + m[0].indexOf(m[1]!) : t.start;
  });
  return times.map((t, i) => {
    const m = plain.slice(t.end, lefts[i + 1] ?? plain.length).match(after);
    return { start: lefts[i]!, end: t.end + (m ? m[0].length : 0) };
  });
}

function groupsIn(plain: string): Group[] {
  const mentions: Mention[] = [
    ...findDates(plain).map((s) => ({ ...s, kind: "date" as const })),
    ...withDayPart(plain, findTimes(plain)).map((s) => ({ ...s, kind: "time" as const })),
  ].sort((a, b) => a.start - b.start);
  const groups: Group[] = [];
  for (const m of mentions) {
    const last = groups[groups.length - 1];
    const span = { start: m.start, end: m.end };
    const between = last ? plain.slice(last.end, m.start) : "";
    if (last && !last[m.kind] && (JOINED.test(between) || JOINED_BY_VISIT.test(between))) {
      last[m.kind] = span;
      last.end = m.end;
    } else groups.push({ ...span, date: null, time: null, [m.kind]: span });
  }
  return groups;
}

/* The one date and one time these groups agree on. */
function agree(plain: string, groups: Group[], today: string): When & { severalDates: boolean } {
  const read = <T extends object>(spans: Array<Span | null>, parse: (text: string) => T | null): T[] => {
    const distinct = new Map<string, T>();
    for (const span of spans) {
      const value = span && parse(plain.slice(span.start, span.end));
      if (value) distinct.set(JSON.stringify(value), value);
    }
    return [...distinct.values()];
  };
  const dates = read(groups.map((g) => g.date), (text) => parseDate(text, today));
  const times = read(groups.map((g) => g.time), parseTime);
  return { date: dates.length === 1 ? dates[0]! : null, time: times.length === 1 ? times[0]! : null, severalDates: dates.length > 1 };
}

export function readMove(plain: string, today: string): Move {
  const groups = groupsIn(plain);
  const before = (i: number) => plain.slice(i > 0 ? groups[i - 1]!.end : 0, groups[i]!.start);
  const after = (i: number) => plain.slice(groups[i]!.end, groups[i + 1]?.start ?? plain.length);
  const usual: Move = { marked: false, original: NOTHING, target: { date: parseDate(plain, today), time: parseTime(plain) }, unclear: false };
  const ask: Move = { marked: true, original: NOTHING, target: NOTHING, unclear: true };

  if (groups.length > 1 && (RANGE_WORDS.test(plain) || groups.some((_, i) => i > 0 && RANGE_AFTER.test(after(i))))) return ask;

  const original = groups.map(
    (g, i) =>
      ORIGINAL_BEFORE.test(before(i)) ||
      ORIGINAL_AFTER.some((re) => re.test(after(i))) ||
      (POSSESSIVE_BEFORE.test(before(i)) && VISIT_LATER.test(after(i))) ||
      (i + 1 < groups.length && SE_AFTER.test(after(i))) ||
      HAS_VISIT.test(plain.slice(g.start, g.end)),
  );
  const target = groups.map((_, i) => TARGET_BEFORE.test(before(i)));
  if (groups.some((_, i) => original[i] && target[i])) return ask;
  // "my appointment on Monday to Friday": what stands before the new one is the current one.
  if (groups.length === 2 && !original[0] && !original[1] && !target[0] && target[1] && !EITHER_OR.test(after(0))) original[0] = true;

  const from = agree(plain, groups.filter((_, i) => original[i]), today);
  const to = agree(plain, groups.filter((_, i) => !original[i]), today);
  const marked = original.some(Boolean) || to.severalDates || groups.filter((g) => g.time).length > 1;
  if (!marked) return usual;
  return { marked, original: { date: from.date, time: from.time }, target: { date: to.date, time: to.time }, unclear: to.severalDates };
}
