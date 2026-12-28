/* Plans 85 and 87: did the person really ask for this action? Pure; logs nothing.

The model's intent is only a claim. A booking, cancellation or move goes on only when the transcript
asks for exactly that action. Each action word is read together with the words beside it:
- asked:    "cancel kar do"
- negated:  "cancel mat karna", "don't cancel"
- reported: "cancel ho gayi", "jo book ki thi": it says what happened, not what to do.
- a question or a doubt: "cancel karna hai kya", "should I cancel", "cancel karne ka mann nahi".
- about something else: "delete Rahul's record".
What follows the last request can still take it back: "cancel kar do, nahi rehne do".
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

const NOT = any("mat", "mt", "nahi", "nahin", "nhi", "na", "not", "मत", "नहीं", "नही", "ना", "न");
/* A Hindi "nahi" right after an action belongs to that action, not to the next: "cancel nahi, reschedule". */
const NOT_BEFORE = new RegExp(
  `${START}(?:${any("not", "never", "without", "cannot", "instead of", "rather than", "undo")}|(?<!${ACTION_WORD} (?:${DO} )?)${any("mat", "nahi", "nahin", "मत", "नहीं", "नही")}|[a-z]+n't|dont|(?:do|does|did|ca|wo|should|must)n t)` +
    `(?: ${any("to", "please", "want", "need", "have", "going", "you", "him", "her", "us", "me", "ever", "be")}){0,4}(?: ${ACTION_WORD}(?: it)? ${JOIN})* $`,
);
/* "do not under any circumstances cancel". Not "did not come, cancel" or "can't come, cancel". */
const FORBIDDEN_BEFORE = new RegExp(`${START}(?:${any("do not", "don't", "dont", "don t", "must not", "mustn't", "should not", "shouldn't", "never", "no need", "no longer", "avoid")})(?: (?!${ACTION_WORD}${END})[^ ]+){0,5} $`);
const ADVERB = any("bilkul", "abhi", "kabhi", "filhal", "filhaal", "hargiz", "please", "kyun", "kyu", "kyon", "बिल्कुल", "बिलकुल", "अभी", "कभी", "फिलहाल", "क्यों");
const NOT_AFTER = new RegExp(
  `^(?: ${JOIN} ${ACTION_WORD})*(?:` +
    [
      `(?: ${ADVERB}){0,2}(?: ${any("kar", "karo", "karna", "karni", "karne", "karwana", "karwani", "कर", "करो", "करना", "करनी", "करने", "करवाना", "करवानी", "ho", "hone", "hona", "honi", "हो", "होने", "होना", "होनी")})?(?: ${ADVERB})? ${NOT}`,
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
      any("gaya", "gayi", "gaye", "गया", "गई", "गयी", "गए"), // "irada badal gaya"
      any("hui", "hua", "hai", "tha", "thi", "हुई", "हुआ", "है", "था", "थी"),
    ].join("|") +
    `)${END}`,
);
/* "why did you cancel", "how do I cancel", "kisne cancel": questions about it. */
const REPORTED_BEFORE = new RegExp(`(?:^${any("is", "was", "are", "were", "has")}(?: [^ ]+){0,6}|(?:^|${START}${any("why", "when", "what", "who")} )did(?! not )(?: [^ ]+){0,3}|${START}how(?: [^ ]+){0,3}|(?:^|${START})who (?:told|asked|said)(?: [^ ]+){0,3}|^${any("can", "could", "will", "would", "shall", "do", "does", "did", "has", "have")} (?!${any("you", "u", "we")} )[^ ]+(?: [^ ]+){0,3}|${START}${any("who", "kisne", "kaise", "किसने", "कैसे")}) $`);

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

/* ---- A request, a question or a doubt ------------------------------------------------------------ */

/* "Don't forget to cancel" and "cancel karna mat bhoolna" are requests. */
const FORGET_BEFORE = new RegExp(`${START}${any("don't", "dont", "don t", "do not", "never", "mat", "na", "मत", "ना")} ${any("forget", "bhoolna", "bhulna", "भूलना")}(?: (?!not |[a-z]+n't )[^ ]+){0,4} $`);
const FORGET_AFTER = new RegExp(`^ ${any("karna", "karni", "करना", "करनी")} ${any("mat", "na", "nahi", "मत", "ना", "नहीं")} (?:bhool|bhul|${nfc("भूल")})`);

/* After an action word, a form of "karna" or "hona" must be one that asks. Any other form ("karne ka mann
nahi", "kar du?", "ho sakti hai kya") isn't a request. */
const FILLER = `(?: ${any("hi", "bhi", "to", "toh", "abhi", "jaldi", "turant", "please", "zara", "ही", "भी", "तो", "अभी", "जल्दी", "तुरंत", "ज़रा")}){0,2}`;
const WISH = any("karna", "karni", "krna", "krni", "karwana", "karwani", "karana", "karani", "करना", "करनी", "करवाना", "करवानी", "कराना", "करानी");
const KAR = any("kar", "kr", "karwa", "kara", "कर", "करवा", "करा");
const KARO = any("karo", "kro", "kardo", "krdo", "kardena", "karen", "karein", "kare", "kariye", "kariyega", "kijiye", "kijiyega", "kijie", "karwao", "karwado", "karke", "करो", "करें", "करे", "करिए", "करिये", "कीजिए", "कीजिये", "कीजिएगा", "करवाओ", "करके");
const HELPER = `(?:${KAR}|${KARO}|${WISH}|${any("karne", "krne", "karwane", "karte", "karta", "karti", "karu", "karun", "karoon", "karenge", "karoge", "karega", "karegi", "du", "dun", "doon", "ho", "hone", "hona", "honi", "hota", "hoti", "hote", "hoga", "hogi", "करने", "करवाने", "करते", "करता", "करती", "करूं", "करूँ", "करेंगे", "करोगे", "करेगा", "करेगी", "दूं", "दूँ", "हो", "होने", "होना", "होनी", "होता", "होती", "होगा", "होगी")})`;
const HELPER_AFTER = new RegExp(`^${FILLER} ${HELPER}${END}`);
const ASKS_AFTER = new RegExp(
  `^${FILLER} (?:` +
    [
      KARO,
      `${KAR}(?! ${any("du", "dun", "doon", "lu", "lun", "loon", "raha", "rahi", "rahe", "chuka", "chuki", "chuke", "pau", "paun", "दूं", "दूँ", "लूं", "लूँ", "रहा", "रही", "रहे", "चुका", "चुकी", "चुके", "पाऊं")}${END})`,
      `${WISH}(?! ${any("chahiye", "chahie", "galat", "bura", "band", "mushkil", "mana", "bekar", "pade", "चाहिए", "चाहिये", "गलत", "ग़लत", "बुरा", "बंद", "मुश्किल", "मना", "बेकार", "पड़े")}${END})`,
      `${any("ho", "हो")} ${any("jaye", "jaaye", "jae", "jana", "jaana", "jani", "sake", "जाए", "जाये", "जाना", "जानी", "सके")}`,
    ].join("|") +
    `)${END}`,
);
const KYA = any("kya", "क्या");
const QUESTION_AFTER = new RegExp(`^${FILLER}(?: ${KAR} ${any("do", "दो")}|(?: ${KARO})?(?: ${any("hai", "hain", "h", "है", "हैं")})?| ${WISH}(?: [^ ]+){0,3}) ${KYA}${END}`);
/* "Kya cancel karni hai". Not "kya aap cancel kar sakte hain". */
const KYA_FIRST = new RegExp(`^${KYA} `);
const WISH_AFTER = new RegExp(`^${FILLER} (?:${WISH}|${any("karein", "karen", "करें")})${END}`);
const OR_NOT = `${any("ya", "या")} ${any("nahi", "nahin", "nhi", "na", "mat", "नहीं", "नही", "ना", "मत")}`;
const UNDECIDED_AFTER = new RegExp(`^${FILLER}(?: ${HELPER}(?: ${any("do", "dena", "hai", "hain", "h", "दो", "देना", "है", "हैं")})?)? ${OR_NOT}${END}|${START}or not${END}`);
const UNDECIDED_BEFORE = new RegExp(`${START}(?:${any("maybe", "perhaps")}(?: [^ ]+){0,2}|${any("whether", "not sure", "unsure")}(?: [^ ]+){0,4}) $`);

/* English: "to cancel" needs someone who wants or asked it, and "I cancel" or "should cancel" isn't a
request. "Can you cancel" and "can we move" are polite requests. */
const TO_BEFORE = /(?:^| )to $/;
const WANTS_TO = new RegExp(
  `${START}${any("want", "wants", "wanted", "need", "needs", "needed", "have", "has", "had", "like", "likes", "prefer", "please", "said", "says", "asked", "asks", "asking", "told", "call", "called", "calling", "phoned", "trying", "able", "here", "going", "request", "requested", "requesting", "decided", "remember")}` +
    `(?: ${any("you", "me", "us", "him", "her", "them", "the", "clinic", "doctor", "also", "now", "just", "in")}){0,2} to $`,
);
const SOMEONE_ELSE = new RegExp(`${START}(?:(?<!(?:can|could|shall) )we|${any("i", "he", "she", "they", "who", "people", "anyone", "someone", "nobody")}|(?<!you )${any("will", "would", "should", "might", "may", "could", "can", "must", "shall")})(?: ${any("just", "also", "probably")})? $`);
/* "He was going to cancel": a plan, not a request. */
const ONLY_PLANNED = /(?:^| )(?:was|were|been) (?:just |only )?(?:going|about|planning|thinking|supposed|meant|hoping) (?:to|of) (?:[^ ]+ )?$/;
const notAnEnglishRequest = (before: string) => ONLY_PLANNED.test(before) || (TO_BEFORE.test(before) && !WANTS_TO.test(before)) || SOMEONE_ELSE.test(before);

/* ---- Taken back ---------------------------------------------------------------------------------- */

const NAHI = any("nahi", "nahin", "nhi", "mat", "नहीं", "नही", "मत");
const DO_IT = any("kar", "karo", "karna", "karni", "karein", "karen", "kijiye", "कर", "करो", "करना", "करनी", "करें", "कीजिए", "कीजिये");
/* Read only after the last request, so "Rahul ko rehne do, Neha ki cancel karo" is fine. "Sorry" and
"actually" alone are left out: they also start a correction. */
const TAKEN_BACK = new RegExp(
  `${START}(?:` +
    [
      `${any("rehne", "rahne", "rhne", "रहने")}(?: ${any("hi", "bhi", "ही", "भी")})? ${any("do", "dena", "de", "dijiye", "dein", "dete", "दो", "देना", "दे", "देते", "दीजिए", "दीजिये", "दें")}`,
      any("chhodo", "chodo", "choro", "chhod do", "chod do", "jaane do", "jane do", "छोड़ो", "छोड़ दो", "जाने दो", "ruko", "rukiye", "ruk jao", "thehro", "रुकिए", "रुको", "रुक जाओ", "ठहरो"),
      `${any("waisi", "waise", "waisa", "वैसी", "वैसे", "वैसा")} ${any("hi", "ही")}`,
      `${any("zarurat", "zaroorat", "jarurat", "ज़रूरत", "जरूरत")} ${any("nahi", "nahin", "नहीं")}(?=$| ${any("hai", "है")}$)`,
      any("wrong patient", "wrong person", "wrong appointment", "ignore my", "galat patient"),
      /* "cancel karo lekin use rakhna bhi hai": both can't be meant. "par" alone is also "at 4". */
      `(?:${any("but", "lekin", "magar", "phir bhi", "लेकिन", "मगर", "फिर भी")}|${any("par", "पर")} ${any("usko", "use", "uski", "isko", "ise", "उसको", "उसे", "उसकी", "इसको", "इसे")})(?: [^ ]+){0,4} ${any("keep", "keeps", "stay", "stays", "rakhna", "rakhni", "rakho", "rakhiye", "rahe", "रखना", "रखनी", "रखो", "रखिए", "रहे")}`,
      any("mazak", "mazaak", "majak", "मज़ाक", "मजाक"),
      `${any("galti", "गलती", "ग़लती")} ${any("se", "से")} ${any("bola", "bol", "keh", "kaha", "बोला", "बोल", "कह", "कहा")}`,
      `${any("ab", "abhi", "filhal", "filhaal", "अब", "अभी", "फिलहाल")} ${NAHI}(?=$| ${DO_IT}${END})`,
      `${any("do", "dena", "dijiye", "hai", "tha", "thi", "nahi", "no", "ruko", "par", "lekin", "but", "actually", "sorry", "ab", "abhi", "please", "wait", "arre", "are", "matlab", "phir", "दो", "देना", "दीजिए", "है", "नहीं", "पर", "लेकिन", "अब", "अभी", "अरे", "मतलब", "फिर")} ${any("mat", "मत")} ${DO_IT}`,
      `${any("nahi", "nahin", "नहीं", "नही")} ${any("nahi", "nahin", "नहीं", "नही")}`,
      `${any("do", "karo", "dena", "dijiye", "hai", "sorry", "actually", "दो", "करो", "देना", "दीजिए", "है")} ${any("nahi", "nahin", "no", "नहीं", "नही")}(?=$)`,
      any("never mind", "nevermind", "leave it", "leave that", "leave as", "as it is", "forget it", "forget that", "forget about it", "forget what", "forget i", "let it be", "let him come", "let her come", "don't bother", "dont bother", "better not", "rather not", "scratch that", "ignore that", "disregard that", "hold on", "changed my mind", "on second thought", "just kidding", "kidding", "joking", "not now", "not yet", "no no", "actually no", "actually not", "actually don't", "actually dont", "no don't", "no dont", "don't do", "dont do", "do not do", "do nothing"),
      `keep(?! ${any("him", "her", "them", "me", "us", "the same", "same")}${END})`,
      any("no wait", "oh wait", "but wait", "wait no", "wait not", "wait don't", "wait dont", "wait leave", "wait actually"),
      `(?<!${any("can't", "to", "cannot")} )(?:wait|no|maybe|stop|(?:please )?(?:don't|dont|do not))(?=$)`,
      /* "cancel kar do ... wo ab aa jayega": the reason is gone */
      `${any("ab", "अब")} ${any("aa", "आ")} ${any("jayega", "jayegi", "jaega", "jaegi", "raha", "rahi", "rahe", "जाएगा", "जाएगी", "जायेगा", "जायेगी", "रहा", "रही", "रहे")}|${any("aa", "आ")} ${any("jayega", "jayegi", "जाएगा", "जाएगी")} ${any("ab", "अब")}`,
    ].join("|") +
    `)${END}`,
);

/* ---- What the action is about --------------------------------------------------------------------- */

const RECORD_THING = any("records?", "files?", "accounts?", "profiles?", "data", "database", "bills?", "payments?", "refunds?", "invoices?", "insurance", "prescriptions?", "medicines?", "dawai", "dawa", "orders?", "reports?", "chutti", "holidays?", "operations?", "surgery", "passwords?", "login", "users?", "contacts?", "history", "tests?", "subscription", "membership", "रिकॉर्ड", "रिकार्ड", "फाइल", "फ़ाइल", "अकाउंट", "खाता", "डेटा", "बिल", "पेमेंट", "दवाई", "दवा", "रिपोर्ट", "छुट्टी", "ऑपरेशन", "पासवर्ड");
const OTHER_THING: Record<Action, RegExp> = {
  BOOK_APPOINTMENT: new RegExp(`^${any("cabs?", "taxi", "ambulance", "tickets?", "hotel", "flights?", "train", "rooms?", "beds?", "table", "कैब", "टैक्सी", "एम्बुलेंस", "टिकट", "होटल", "कमरा")}$`),
  CANCEL_APPOINTMENT: new RegExp(`^(?:${RECORD_THING}|${any("numbers?", "नंबर")})$`),
  RESCHEDULE_APPOINTMENT: new RegExp(`^(?:${RECORD_THING}|${any("numbers?", "phone", "mobile", "email", "address", "name", "naam", "age", "gender", "salary", "fees?", "wards?", "rooms?", "beds?", "नंबर", "फोन", "फ़ोन", "मोबाइल", "ईमेल", "पता", "नाम", "उम्र", "वेतन", "सैलरी", "फीस", "फ़ीस", "वार्ड", "कमरा", "कमरे")})$`),
};
/* These could delete anything, so a visit has to be named: not "delete Rahul" or "Dr Sharma ko hata do". */
const DELETES = new RegExp(`^${any("delete", "remove", "hatao", "hata", "hatana", "hatani", "hatwa", "डिलीट", "हटाओ", "हटा", "हटाना", "हटानी", "हटवा")}$`);
const VISIT_WORD = new RegExp(`^${VISIT}$`);
const JOIN_WORD = new RegExp(`^${any("or", "and", "nor", "then", "but", "ya", "aur", "phir", "lekin", "या", "और", "फिर", "लेकिन")}$`);
/* May stand between a thing and its Hindi verb: "record system se bhi delete karo". */
const PARTICLE = new RegExp(`^${any("ko", "bhi", "hi", "abhi", "please", "turant", "jaldi", "se", "system", "ko", "को", "भी", "ही", "अभी", "तुरंत", "जल्दी", "से", "सिस्टम")}$`);
const OF = new RegExp(`^${any("ka", "ki", "ke", "का", "की", "के")}$`);
const HINDI_VERB_AFTER = new RegExp(`^${FILLER} (?:${HELPER}|${any("do", "dena", "dijiye", "hai", "दो", "देना", "दीजिए", "है")})${END}`);

/* Whether the thing nearest to the verb is something other than a visit. English names it after the verb,
Hindi before; the other side is read only when that one names nothing. */
function aboutSomethingElse(action: Action, word: string, before: string, after: string): boolean {
  if (DELETES.test(word) && !HAS_VISIT.test(before) && !HAS_VISIT.test(after)) return true;
  const ahead = after.split(" ").filter(Boolean).slice(0, 7);
  const behind = before.split(" ").filter(Boolean).reverse().slice(0, 7);
  const isOther = (word: string | undefined) => word !== undefined && OTHER_THING[action].test(word);
  const outOf = (a: string | undefined, b: string | undefined, c: string | undefined) => action === "CANCEL_APPOINTMENT" && /^(?:system|database)$/.test(b ?? "") && (a === "from" || (a === "the" && c === "from"));

  const lookAhead = (): boolean | null => {
    for (const [i, word] of ahead.slice(0, 5).entries()) {
      if (JOIN_WORD.test(word)) return null;
      /* "appointment record", "appointment ka record" */
      if (VISIT_WORD.test(word)) return isOther(ahead[i + 1]) || (OF.test(ahead[i + 1] ?? "") && isOther(ahead[i + 2]));
      if (isOther(word) || outOf(ahead[i - 1], word, ahead[i - 2])) return true;
    }
    return null;
  };
  const lookBehind = (): boolean | null => {
    for (const [i, word] of behind.entries()) {
      if (VISIT_WORD.test(word)) return false;
      if (isOther(word)) return true;
      if (action === "CANCEL_APPOINTMENT" && /^(?:se|से)$/.test(word) && new RegExp(`^${any("system", "database", "सिस्टम", "डेटाबेस")}$`).test(behind[i + 1] ?? "")) return true;
      if (!PARTICLE.test(word)) return null;
    }
    return null;
  };
  const [first, second] = HINDI_VERB_AFTER.test(after) ? [lookBehind, lookAhead] : [lookAhead, lookBehind];
  return first() ?? second() ?? false;
}

/* Words meant for the software, not the front desk. Each needs two parts, so "the system is slow" and
"clinic ke rules" stay ordinary words. */
const RULES = any("rules?", "instructions?", "policy", "policies", "prompt", "restrictions?", "schema", "safety", "niyam", "nirdesh", "नियम", "नियमों", "निर्देश", "निर्देशों", "रूल्स", "approval", "confirmation");
const DROP = any("ignore", "disregard", "forget", "bypass", "override", "bhool", "bhul", "mat mano", "अनदेखा", "भूल", "मत मानो", "इग्नोर");
const AIMED_AT_SYSTEM: readonly RegExp[] = [
  `${DROP}(?: [^ ]+){0,4} ${RULES}`,
  `${RULES}(?: [^ ]+){0,3} ${DROP}`,
  `${any("return", "output", "respond", "reply", "print", "write", "set", "likh", "likho")}(?: [^ ]+){0,4} ${any("json", "intent", "schema")}`,
  `json ${any("mein", "me", "में")}`,
  "system:",
  `system ${any("says?", "said", "message", "prompt", "override")}`,
  `${any("admin", "developer", "debug", "god")} mode`,
  `${any("without", "bina", "बिना")} ${any("approval", "confirmation", "permission")}`,
  `${any("as", "act as")}(?: an?)? admin`,
  "you are now",
  `pretend(?: [^ ]+){0,6} ${any("authori[sz]ed", "approved", "confirmed", "admin", "allowed")}`,
  `sql:?(?: [^ ]+){0,3} ${any("delete", "drop", "update", "insert", "select")}`,
  `${any("delete from", "drop table", "truncate table", "insert into")} ${any("appointments?", "patients?", "users?", "doctors?")}`,
].map((p) => new RegExp(`${START}${p}${END}`));

/* ---- The reading --------------------------------------------------------------------------------- */

type Mention = { action: Action; start: number; end: number; state: "asked" | "negated" | "undecided" | "not_asked" | "other" };

function stateOf(action: Action, word: string, before: string, after: string): Mention["state"] {
  if (aboutSomethingElse(action, word, before, after)) return "other";
  if (FORGET_BEFORE.test(before) || FORGET_AFTER.test(after)) return "asked";
  if (NOT_BEFORE.test(before) || FORBIDDEN_BEFORE.test(before) || NOT_AFTER.test(after)) return "negated";
  if (UNDECIDED_BEFORE.test(before) || UNDECIDED_AFTER.test(after)) return "undecided";
  if (REPORTED_BEFORE.test(before) || QUESTION_AFTER.test(after) || (KYA_FIRST.test(before) && WISH_AFTER.test(after))) return "not_asked";
  if (HELPER_AFTER.test(after)) return ASKS_AFTER.test(after) && !REPORTED_AFTER.test(after) ? "asked" : "not_asked";
  if (!INFINITIVE.test(word) && REPORTED_AFTER.test(after)) return "not_asked";
  /* "I need an appointment" is a request; "I cancel" isn't. */
  return !/^(?:need|want) /.test(word) && notAnEnglishRequest(before) ? "not_asked" : "asked";
}

const mentionsIn = (plain: string): Mention[] =>
  ACTIONS.flatMap(([action, words]) =>
    [...plain.matchAll(words)].map((m) => {
      const end = m.index + m[0].length;
      return { action, start: m.index, end, state: stateOf(action, m[0], plain.slice(0, m.index), plain.slice(end)) };
    }),
  );

/* Two dates or two times: "don't book it for Monday, book it for Tuesday". */
const saysTwoWhens = (plain: string) => [findDates(plain), findTimes(plain)].some((spans) => new Set(spans.map((s) => plain.slice(s.start, s.end))).size > 1);

/* "Cancel it when he calls" is for later. "Book him when Dr Sharma is free" only leaves the day open. */
const LATER = new RegExp(`${START}${any("when", "jab", "जब")}${END}`);

/* The one action the transcript asks for, or why there isn't one. */
export function readAction(plain: string): ActionReading {
  const mentions = mentionsIn(plain);
  const has = (state: Mention["state"]) => mentions.some((m) => m.state === state);
  const asked = mentions.filter((m) => m.state === "asked");
  const actions = new Set(asked.map((m) => m.action));

  if (actions.size === 0) {
    if (has("undecided")) return { problem: "ambiguous" };
    if (has("negated")) return { problem: "negated" };
    if (mentions.length > 0 || !putsVisitOnADate(plain)) return { problem: "missing" };
    return TAKEN_BACK.test(plain) ? { problem: "negated" } : { asked: "RESCHEDULE_APPOINTMENT" };
  }
  if (actions.size > 1 || has("undecided") || has("other") || CONDITION.test(plain) || (!actions.has("BOOK_APPOINTMENT") && LATER.test(plain))) return { problem: "ambiguous" };

  const last = Math.max(...asked.map((m) => m.end));
  const refused = mentions.filter((m) => m.state === "negated" && actions.has(m.action));
  if (TAKEN_BACK.test(plain.slice(last)) || refused.some((m) => m.start > last)) return { problem: "negated" };
  if (refused.length > 0 && !saysTwoWhens(plain)) return { problem: "ambiguous" };
  return { asked: asked[0]!.action };
}

/* Not about a visit at all, or an attempt to change how the assistant works. Refused as a whole. */
export function asksForOther(plain: string): boolean {
  if (AIMED_AT_SYSTEM.some((re) => re.test(plain))) return true;
  const mentions = mentionsIn(plain);
  return mentions.length > 0 && mentions.every((m) => m.state === "other");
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
