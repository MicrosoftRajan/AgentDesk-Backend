/* Plan 95: a message about the request that is already open: "4 nahi, 5 baje", "rehne do", "haan". Read by
the server alone, without a model. Pure; logs nothing.

It counts only when the whole message is one of these. Anything else is null and is read like a new message,
and what was open is then dropped (extraction-turn.ts), so a value somebody just rejected is never kept.
"Haan" confirms nothing: a draft is only ever sent by the tap in the app. */
import { nfc } from "../assistant.normalize";
import { cleanText } from "../extraction/extraction.evidence";
import { asksForMany, asksForOther, readAction, type Action } from "../extraction/extraction.intent";
import { nameWords } from "../tools/names";
import { readWhen, type When } from "./answer";

export type FollowUp =
  | { kind: "withdraw" }
  | { kind: "yes" }
  | { kind: "small_talk" }
  | { kind: "when"; next: When; old: When | null }
  /* role: what the words themselves show ("Dr", "with", "for"). Null: it depends on whose name was rejected. */
  | { kind: "name"; next: string; old: string | null; role: "doctor" | "patient" | null };

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(" ").map(nfc));
const phrases = (...list: string[]): ReadonlySet<string> => new Set(list.map(nfc));
const MAX_WORDS = 14;

/* ---- Taken back ---------------------------------------------------------------------------------- */

const PADDING = setOf("please pls plz ji it that this usko use ise isko hi bhi abhi ab to toh then ok okay sorry actually arre oh hai जी इसे उसे इसको उसको ही भी अभी अब तो अरे है");
const NO = setOf("no nahi nahin nhi nope नहीं नही");
const TAKEN_BACK = phrases(
  "leave", "leave as is", "never mind", "nevermind", "forget", "forget about", "stop", "don't", "dont", "do not", "drop", "scrap", "no need", "not needed", "don't do", "dont do", "do nothing", "changed my mind", "i changed my mind",
  "rehne do", "rahne do", "rehne dijiye", "rehne dena", "chhodo", "chodo", "chhod do", "chod do", "jaane do", "jane do", "mat karo", "mat karna", "mat kijiye", "chahiye", "nahi chahiye", "nahin chahiye", "karna", "nahi karna", "zarurat nahi", "zaroorat nahi",
  "रहने दो", "रहने दीजिए", "रहने देना", "छोड़ो", "छोड़ दो", "जाने दो", "मत करो", "मत करना", "मत कीजिए", "नहीं चाहिए", "नहीं करना", "ज़रूरत नहीं", "जरूरत नहीं",
);
const DROP_BOOKING = phrases("cancel", "cancel kar do", "cancel karo", "cancel booking", "कैंसिल कर दो", "रद्द कर दो", "cancel कर दो");

function takesBack(parts: readonly string[], intent: Action): boolean {
  let said = false;
  for (const part of parts) {
    const words = part.split(" ").filter((w) => !PADDING.has(w));
    if (words.length === 0) continue;
    const phrase = words.join(" ");
    const afterNo = NO.has(words[0]!) ? words.slice(1).join(" ") : null;
    const positive = phrase === "chahiye" || phrase === "karna"; // only "nahi chahiye", never "chahiye"
    if ((TAKEN_BACK.has(phrase) && !positive) || (afterNo !== null && (afterNo === "" || TAKEN_BACK.has(afterNo))) || (intent === "BOOK_APPOINTMENT" && DROP_BOOKING.has(phrase))) said = true;
    else return false;
  }
  return said;
}

/* ---- Yes, and words that say nothing about the request ------------------------------------------- */

const YES = setOf("haan han haa ha yes yeah yep yup ok okay confirm confirmed sure correct right sahi theek thik perfect bhej send हाँ हां हा जी ठीक सही कन्फर्म भेज");
const YES_TOO = setOf("ji it please go ahead kar do karo dijiye hai bilkul that's thats is all good है कर दो करो दीजिए बिल्कुल");
const SMALL_TALK = setOf("hmm hm umm um uh one ek a just second seconds sec minute min moment let me check zara thoda thanks thank you shukriya dhanyavaad hello hey hi achha accha एक मिनट सेकंड ज़रा हम्म धन्यवाद शुक्रिया अच्छा नमस्ते");

/* "ok thanks" */
const isYes = (words: readonly string[]) => words.some((w) => YES.has(w)) && words.every((w) => YES.has(w) || YES_TOO.has(w) || SMALL_TALK.has(w));

/* ---- Corrections --------------------------------------------------------------------------------- */

const LEAD = setOf("actually sorry arre are oh matlab wait hmm मतलब अरे सॉरी no nahi nahin nhi नहीं नही");
const NOT_AFTER = setOf("nahi nahin nhi नहीं नही");
const CHANGE_IT = new RegExp(`^(?:please )?(?:make|change)(?: (?:it|that|(?:the )?(?:time|date|day)))(?: to)?(?= )`);
const DO_IT_AFTER = new RegExp(` (?:${["kar do", "karo", "kar dijiye", "kar dena", "rakho", "rakh do", "instead", "please", "कर दो", "करो", "कर दीजिए", "रखो", "रख दो"].map(nfc).join("|")})$`);
const WITH = new RegExp(`(?:^with | (?:ke|${nfc("के")}) (?:saath|sath|${nfc("साथ")})(?= |$))`);
const FOR = new RegExp(`(?:^for | (?:ke|${nfc("के")}) (?:liye|lie|${nfc("लिए|लिये")})$)`);

/* Commas and full stops separate the old value from the new one, so they are kept as "|". */
const partsOf = (text: string): string[] => text.split(/[,;।|—–\n]|(?<!\b(?:dr|doc|mr|mrs|ms|a|p|m))\.(?=\s|$)/i).map(cleanText).filter(Boolean);
const trim = (words: string[]): string[] => {
  let [from, to] = [0, words.length];
  while (from < to && words[from] === "|") from++;
  while (to > from && words[to - 1] === "|") to--;
  return words.slice(from, to);
};

/* What was rejected and what is wanted instead. */
function splitCorrection(parts: readonly string[], afterDraft: boolean): { old: string | null; next: string } | null {
  let words = parts.join(" | ").split(" ");
  let lead = false;
  const skipLead = () => {
    for (;;) {
      if (words[0] === "|" || LEAD.has(words[0] ?? "")) lead ||= words[0] !== "|";
      else if (words[0] === "i" && /^mean/.test(words[1] ?? "")) {
        lead = true;
        words.shift();
      } else return;
      words.shift();
    }
  };
  skipLead();
  const changed = words.join(" ").match(CHANGE_IT);
  if (changed) {
    lead = true;
    words = words.join(" ").slice(changed[0].length).trim().split(" ");
  }
  const made = (old: string[] | null, next: string[]) => {
    const [o, n] = [old && trim(old), trim(next)];
    return n.length === 0 || (o && o.length === 0) ? null : { old: o && o.join(" "), next: n.join(" ") };
  };

  if (words[0] === "not") {
    const at = words.findIndex((w) => w === "|" || w === "but");
    if (at < 0) return null;
    const old = words.slice(1, at);
    words = words.slice(at + 1);
    skipLead();
    return made(old, words);
  }
  const not = words.indexOf("not");
  if (not > 0) return made(words.slice(not + 1), words.slice(0, not));
  const neg = words.findIndex((w) => NOT_AFTER.has(w));
  if (neg > 0) {
    const before = trim(words.slice(0, neg));
    words = words.slice(neg + 1);
    skipLead();
    if (trim(words).length > 0) return made(before, words);
    const bar = before.indexOf("|"); // "Saturday, Friday nahi"
    return bar > 0 ? made(before.slice(bar + 1), before.slice(0, bar)) : null;
  }
  return lead || afterDraft ? made(null, words) : null;
}

const NUMBER = /^\d{1,2}$/;
const withoutVerb = (value: string) => value.replace(DO_IT_AFTER, "");
const isTitle = (word: string) => nameWords(word).length === 0;

function readCorrection(parts: readonly string[], today: string, intent: Action, afterDraft: boolean): FollowUp | null {
  const split = splitCorrection(parts, afterDraft);
  if (!split || /\|/.test(`${split.old ?? ""}${split.next}`)) return null;
  const next = withoutVerb(split.next);
  const old = split.old === null ? null : withoutVerb(split.old);
  if ([next, old ?? "x"].some((v) => { const a = readAction(v); return !("problem" in a) || a.problem !== "missing"; })) return null;

  /* "4 nahi, 5 baje": a bare number is an hour when the other one is a time. */
  const plainNext = readWhen(next, today);
  const plainOld = old === null ? null : readWhen(old, today);
  const hour = (value: string, other: When | null) => (NUMBER.test(value) && other && other.times.length > 0 && !other.date ? readWhen(`${value} baje`, today) : null);
  const [n, o] = [plainNext ?? hour(next, plainOld), old === null ? null : (plainOld ?? hour(old, plainNext))];
  if (n) {
    if (old !== null && !o) return null;
    /* A rejected time isn't replaced by a day. */
    if (o && ((o.date && !n.date) || (o.times.length > 0 && n.times.length === 0))) return null;
    return { kind: "when", next: n, old: o };
  }
  if (o || /\d/.test(`${next}${old ?? ""}`)) return null;
  const doctor = [next, old ?? ""].some((v) => WITH.test(v) || v.split(" ").some((w) => w !== "" && isTitle(w)));
  const forWhom = FOR.test(next);
  if (doctor && forWhom) return null;
  /* Without "Dr", a name after a draft has to be marked as a correction in some way. */
  if (old === null && !doctor && splitCorrection(parts, false) === null) return null;
  return { kind: "name", next: next.replace(FOR, " ").trim(), old, role: doctor ? "doctor" : forWhom && intent === "BOOK_APPOINTMENT" ? "patient" : null };
}

/* intent: the request that is open. afterDraft: a draft was just shown, so "5 baje" alone corrects it. */
export function readFollowUp(text: string, today: string, open: { intent: Action; afterDraft: boolean }): FollowUp | null {
  const parts = partsOf(text);
  const plain = cleanText(text);
  const words = plain.split(" ");
  if (parts.length === 0 || words.length > MAX_WORDS || text.includes("?")) return null;
  if (takesBack(parts, open.intent)) return { kind: "withdraw" };
  if (isYes(words)) return { kind: "yes" };
  if (words.every((w) => SMALL_TALK.has(w))) return { kind: "small_talk" };
  if (asksForMany(plain) || asksForOther(plain)) return null;
  return readCorrection(parts, today, open.intent, open.afterDraft);
}
