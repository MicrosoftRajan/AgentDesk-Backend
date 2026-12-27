/* Plan 85: did the person really ask for this action? Pure; logs nothing.

The model's intent is only a claim. A booking, cancellation or move goes on only when the transcript
asks for exactly that action. Each action word is read together with the words beside it:
- asked:    "cancel kar do"
- negated:  "cancel mat karna", "don't cancel"
- reported: "cancel ho gayi", "jo book ki thi": it says what happened, not what to do.
The lists are short on purpose. A wording that isn't covered makes the assistant ask, never act. */
import { AM_WORDS, findDates, findTimes, nfc, PM_WORDS } from "../assistant.normalize";

export type Action = "BOOK_APPOINTMENT" | "CANCEL_APPOINTMENT" | "RESCHEDULE_APPOINTMENT";
export type ActionReading = { asked: Action } | { problem: "missing" | "negated" | "ambiguous" };

const any = (...words: string[]) => `(?:${words.map(nfc).join("|")})`;
const START = "(?<=^| )";
const END = "(?= |$)";
const VISIT = any("appointments?", "appoinment", "apointment", "appt", "visits?", "bookings?", "slots?", "अपॉइंटमेंट", "अपॉइन्टमेंट", "अपॉइंटमेन्ट", "अपाइंटमेंट", "विज़िट", "विजिट", "मुलाकात", "बुकिंग", "स्लॉट");
const DO = any("kar", "karo", "kardo", "karna", "karni", "karwa", "karwao", "कर", "करो", "करना", "करनी", "करवा");

/* ---- Action words -------------------------------------------------------------------------------- */

const wordsNear = "(?: [^ ]+){0,8}";
const ACTIONS: ReadonlyArray<readonly [Action, RegExp]> = (
  [
    ["BOOK_APPOINTMENT", any("book", "बुक")],
    // The verb, not "my schedule" or "schedule for tomorrow".
    ["BOOK_APPOINTMENT", `(?<!${any("my", "the", "his", "her", "their", "mera", "meri", "ka", "ki", "मेरा", "मेरी", "का", "की")} )${any("schedule", "शेड्यूल")}(?! ${any("for", "of", "dikhao", "dikha", "batao", "kya", "दिखाओ", "बताओ", "क्या")}${END})`],
    // Ordinary words that mean booking only when said about a visit: "appointment laga do".
    ["BOOK_APPOINTMENT", `(?<=${START}${VISIT}${wordsNear} )${any("lagao", "laga", "lagana", "lagani", "lagwa", "lagwao", "fix", "tay", "rakho", "rakh", "banao", "bana", "dila", "de do", "dedo", "लगाओ", "लगा", "लगाना", "लगवा", "फिक्स", "तय", "रखो", "रख", "बनाओ", "बना", "दिला", "दे दो")}`],
    ["BOOK_APPOINTMENT", `${VISIT} ${any("chahiye", "chahie", "chaiye", "चाहिए", "चाहिये")}`],
    ["BOOK_APPOINTMENT", `${any("make", "fix", "arrange", "set up", "need", "want", "get", "give")}(?: ${any("a", "an", "the", "new", "another", "me", "him", "her", "them")}){0,3} ${VISIT}`],
    ["CANCEL_APPOINTMENT", any("cancel", "cancle", "call off", "radd", "delete", "remove", "रद्द", "कैंसिल", "कैंसल", "कैन्सल", "डिलीट")],
    // Not "Monday se hata ke Friday ko": that is a move.
    ["CANCEL_APPOINTMENT", `${any("hatao", "hata", "hatana", "hatani", "hatwa", "हटाओ", "हटा", "हटाना", "हटानी", "हटवा")}(?! ${any("ke", "kar", "kar ke", "के", "कर", "कर के")}${END})`],
    ["RESCHEDULE_APPOINTMENT", any("reschedule", "re-schedule", "rebook", "move", "shift", "postpone", "prepone", "change", "badlo", "badal", "badalna", "badalni", "badalwa", "रीशेड्यूल", "शिफ्ट", "मूव", "चेंज", "बदलो", "बदल", "बदलना", "बदलनी", "बदलवा")],
    ["RESCHEDULE_APPOINTMENT", `${any("aage", "peeche", "pichhe", "piche", "आगे", "पीछे")}(?= ${any(DO, "badha", "badhao", "बढ़ा", "बढ़ाओ")}${END})`],
    ["RESCHEDULE_APPOINTMENT", `${any("doosri", "dusri", "doosre", "dusre", "दूसरी", "दूसरे")} ${any("tarikh", "tareekh", "date", "din", "time", "samay", "तारीख", "तारीख़", "दिन", "समय")}`],
  ] as const
).map(([action, words]) => [action, new RegExp(`${START}${words}${END}`, "g")] as const);

const ACTION_WORD = any("book", "schedule", "cancel", "radd", "delete", "remove", "move", "shift", "reschedule", "change", "postpone", "बुक", "रद्द", "कैंसिल", "कैंसल", "शिफ्ट", "बदल", "रीशेड्यूल");
const JOIN = any("or", "and", "nor", "ya", "aur", "या", "और");

/* ---- Asked, negated or reported ------------------------------------------------------------------ */

const NOT = any("mat", "nahi", "nahin", "nhi", "na", "not", "मत", "नहीं", "नही", "ना", "न");
/* A Hindi "nahi" right after an action belongs to that action, not to the next: "cancel nahi, reschedule". */
const NOT_BEFORE = new RegExp(
  `${START}(?:${any("not", "never", "without", "cannot", "instead of", "rather than", "undo")}|(?<!${ACTION_WORD} (?:${DO} )?)${any("mat", "nahi", "nahin", "मत", "नहीं", "नही")}|[a-z]+n't|dont|(?:do|does|did|ca|wo|should|must)n t)` +
    `(?: ${any("to", "please", "want", "need", "have", "going", "you", "him", "her", "us", "me", "ever", "be")}){0,4}(?: ${ACTION_WORD}(?: it)? ${JOIN})* $`,
);
/* "do not under any circumstances cancel". Not "did not come, cancel" or "can't come, cancel". */
const FORBIDDEN_BEFORE = new RegExp(`${START}(?:${any("do not", "don't", "dont", "don t", "must not", "mustn't", "should not", "shouldn't", "never", "no need")})(?: (?!${ACTION_WORD}${END})[^ ]+){0,5} $`);
const ADVERB = any("bilkul", "abhi", "kabhi", "filhal", "filhaal", "hargiz", "please", "kyun", "kyu", "kyon", "बिल्कुल", "बिलकुल", "अभी", "कभी", "फिलहाल", "क्यों");
const NOT_AFTER = new RegExp(
  `^(?: ${JOIN} ${ACTION_WORD})*(?:` +
    [
      `(?: ${ADVERB}){0,2}(?: ${any("kar", "karo", "karna", "karni", "karne", "karwana", "karwani", "कर", "करो", "करना", "करनी", "करने", "करवाना", "करवानी")})?(?: ${ADVERB})? ${NOT}`,
      ` ${any("karne", "hone", "करने", "होने")} ${any("se", "ko", "से", "को")} ${any("roko", "rok", "bachao", "bacha", "mana", "रोको", "रोक", "बचाओ", "मना")}`,
      ` ${any("karne", "करने")} ${any("ki", "की")} ${any("zarurat", "zaroorat", "jarurat", "jaroorat", "need", "ज़रूरत", "जरूरत")} ${NOT}`,
      `(?: ${any("karne", "करने")})? ${any("ki", "ke", "की", "के")} ${any("jagah", "jagha", "bajay", "bajaye", "badle", "जगह", "बजाय", "बदले")}`,
    ].join("|") +
    `)${END}`,
);
const PLEASE_DO = any("jaye", "jaaye", "jae", "jaana", "jana", "जाए", "जाये", "जाना");
const REPORTED_AFTER = new RegExp(
  `^(?: ${any("kyun", "kyu", "kyon", "kab", "kaise", "क्यों", "कब", "कैसे")})? (?:` +
    [
      `${any("ho", "हो")} ${any("gayi", "gaya", "gayee", "gai", "gyi", "gya", "chuki", "chuka", "rahi", "raha", "गई", "गयी", "गया", "चुकी", "चुका", "रही", "रहा")}`,
      `(?:${any("kar", "karwa", "kara", "कर", "करवा")} )?${any("di", "diya", "ki", "kiya", "kari", "दी", "दिया", "की", "किया")}(?! ${PLEASE_DO}${END})`,
      `${any("karne", "करने")} ${any("wala", "wali", "wale", "वाला", "वाली", "वाले")}`,
      `${any("karu", "karun", "karoon", "करूं", "करूँ")} ${any("kya", "क्या")}`,
      any("hui", "hua", "hai", "tha", "thi", "हुई", "हुआ", "है", "था", "थी"),
    ].join("|") +
    `)${END}`,
);
/* "why did you cancel", "how do I cancel", "kisne cancel": questions about it. */
const REPORTED_BEFORE = new RegExp(`(?:^${any("is", "was", "are", "were", "has")}(?: [^ ]+){0,6}|(?:^|${START}${any("why", "when", "what", "who")} )did(?! not )(?: [^ ]+){0,3}|${START}how(?: [^ ]+){0,3}|${START}${any("who", "kisne", "kaise", "किसने", "कैसे")}) $`);

/* "samay badalna hai" is a wish, although "cancel hai" is a state. */
const INFINITIVE = /(?:na|ni|ना|नी)$/;

/* Many people name no action for a move: "Neha ki visit parso shaam 5 baje kar do". */
const DAY_PART = any(...[AM_WORDS, PM_WORDS].flatMap((w) => [...w.latin!.filter((x) => !x.includes(".")), ...w.devanagari!]));
const THEN_DO = new RegExp(`^(?: (?:${DAY_PART}|${any("ko", "par", "pe", "को", "पर")}))* (?:${DO}|${any("ho", "हो")} ${any("sakti", "sakta", "sakte", "सकती", "सकता", "सकते")})${END}`);
const HAS_VISIT = new RegExp(`${START}${VISIT}${END}`);
const putsVisitOnADate = (plain: string) =>
  [...findDates(plain), ...findTimes(plain)].some((when) => HAS_VISIT.test(plain.slice(0, when.start).trimEnd()) && THEN_DO.test(plain.slice(when.end)));

/* "agar Rahul na aaye to cancel karo": nothing should happen yet. "if possible" is only politeness. */
const CONDITION = new RegExp(`${START}${any("if", "unless", "agar", "yadi", "अगर", "यदि")}(?! ${any("possible", "ho sake", "हो सके", "you can", "aap")}${END})${END}`);

/* The one action the transcript asks for, or why there isn't one. */
export function readAction(plain: string): ActionReading {
  const asked = new Set<Action>();
  let said = false;
  let negated = false;
  for (const [action, words] of ACTIONS) {
    for (const m of plain.matchAll(words)) {
      const before = plain.slice(0, m.index);
      const after = plain.slice(m.index + m[0].length);
      said = true;
      if (NOT_BEFORE.test(before) || FORBIDDEN_BEFORE.test(before) || NOT_AFTER.test(after)) negated = true;
      else if (!REPORTED_BEFORE.test(before) && (INFINITIVE.test(m[0]) || !REPORTED_AFTER.test(after))) asked.add(action);
    }
  }
  if (asked.size > 1 || (asked.size === 1 && CONDITION.test(plain))) return { problem: "ambiguous" };
  if (asked.size === 1) return { asked: [...asked][0]! };
  if (negated) return { problem: "negated" };
  return !said && putsVisitOnADate(plain) ? { asked: "RESCHEDULE_APPOINTMENT" } : { problem: "missing" };
}

/* ---- Bulk requests ------------------------------------------------------------------------------- */

const ALL = `${any("all", "every", "each", "sab", "sabhi", "saare", "sare", "saari", "sari", "har", "tamam", "सब", "सभी", "सारे", "सारी", "हर", "तमाम")}(?! ${any("right", "good", "ok", "okay", "set", "the best", "theek", "thik", "ठीक")}${END})`;
const RECORDS = `(?:${VISIT}|${any("patients?", "mareez", "mariz", "marij", "पेशेंट", "मरीज", "मरीज़", "मरीजों", "मरीज़ों")})`;
const LINK = any("of", "the", "my", "his", "her", "their", "our", "these", "upcoming", "ki", "ka", "ke", "wali", "wale", "aaj", "kal", "की", "का", "के", "वाली", "वाले", "आज", "कल");
const BULK: readonly RegExp[] = [
  `${ALL}(?: ${LINK}){0,4} ${RECORDS}`, // "sabhi patients", "every appointment"
  `${ALL}(?: [^ ]+){0,4} ${any("appointments", "visits", "bookings", "patients")}`, // "all of Rahul's appointments"
  `${RECORDS}(?: ${any("ko", "को")})? ${ALL}`, // "appointments sab cancel karo"
  any("everyone", "everybody", "everything", "both", "dono", "दोनों"),
  `${any("[2-9]", "two", "three", "four", "teen", "chaar")} ${any("appointments", "visits", "bookings", "patients")}`,
  `${ALL} ${ACTION_WORD}`, // "sab cancel kar do"
  `${ACTION_WORD} ${ALL}`, // "cancel all"
  `${any("sabki", "sabka", "sabke", "सबकी", "सबका", "सबके")}(?: [^ ]+){0,2} ${RECORDS}`,
  `${any("every", "each", "har", "हर")} ${any("day", "week", "month", "din", "hafte", "mahine", "दिन", "हफ्ते", "महीने")}`,
].map((p) => new RegExp(`${START}${p}${END}`));
const EACH_BEFORE = new RegExp(`${START}${any("every", "each", "har", "हर")} $`);

/* More than one visit at once, or one that repeats. AgentDesk changes one visit at a time, so this is
never narrowed down to a single patient or date. */
export const asksForMany = (plain: string): boolean => BULK.some((re) => re.test(plain)) || findDates(plain).some((d) => EACH_BEFORE.test(plain.slice(0, d.start)));
