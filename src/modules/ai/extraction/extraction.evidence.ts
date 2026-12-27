/* Plan 84: is a quoted value really in the transcript, and in the right role? Pure; logs nothing.

Everything works on one cleaned copy of the transcript, the same text the date and time readers use:
lower case, one Unicode form, ASCII digits, no punctuation, single spaces. A quote is cleaned the same
way and must then appear as whole words. Similar spellings, other scripts and parts of words don't
count: a quote that isn't there is dropped, never repaired. */
import { AM_WORDS, asciiDigits, findDates, findTimes, nfc, PM_WORDS, tokenize, type Span } from "../assistant.normalize";
import { nameWords } from "../tools/names";

/* A piece of the cleaned transcript. */
export type Evidence = { text: string; start: number; end: number };
export type NameField = { name: string; evidence: Evidence };
export type NameProblem = "not_in_transcript" | "not_a_name" | "wrong_role" | "ambiguous";

export const cleanText = (text: string) => tokenize(asciiDigits(text.replace(/[\u200c\u200d\ufeff]/g, "").normalize("NFC")).toLowerCase()).join(" ");

/* Every place the cleaned quote appears as whole words. */
export function findQuote(plain: string, quote: string): Evidence[] {
  const wanted = cleanText(quote);
  if (!wanted) return [];
  const found: Evidence[] = [];
  const padded = ` ${plain} `;
  for (let at = padded.indexOf(` ${wanted} `); at >= 0; at = padded.indexOf(` ${wanted} `, at + 1)) {
    found.push({ text: wanted, start: at, end: at + wanted.length });
  }
  return found;
}

export const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

const setOf = (words: string) => new Set(words.split(" ").map(nfc));
const PATIENT_WORDS = setOf("patient mareez mariz marij पेशेंट मरीज मरीज़");
const OR_WORDS = setOf("or ya and aur या और");
/* Words that are never part of a name here, and that end one. A quote containing any of them ("every
appointment", "Rahul ki visit") is not taken as a name. */
const COMMON_WORDS = setOf(
  "a an the all every everyone everybody any anyone my his her their me i we you for with to from on at in of is be please and or not " +
    "appointment appointments visit booking slot time date day clinic hospital book cancel reschedule move shift change " +
    "mera meri mere sab sabhi sabki koi uska uski unka unki hamara apna apni ka ki ke ko se par pe mein ne saath sath liye wala wali wale aur ya hai hain nahi " +
    "kar karo kardo karna karke do dena dijiye kijiye chahiye ji sahab madam sir " +
    "मेरा मेरी मेरे सब सभी सबकी कोई उसका उसकी उनका उनकी का की के को से पर में ने साथ लिए वाला वाली वाले और या है हैं नहीं कर करो करना दो दीजिए कीजिए चाहिए जी " +
    "अपॉइंटमेंट विज़िट बुक बुकिंग कैंसिल रद्द शिफ्ट",
);

/* Never a name either (plan 87): parts of the day, "that one", "any", helper verbs and filler. */
const NOT_NAMES = setOf(
  [...AM_WORDS.latin!, ...PM_WORDS.latin!, ...AM_WORDS.devanagari!, ...PM_WORDS.devanagari!].join(" ") +
    " he she it they him them this that us his i'm it's don't either neither whether sure can could so ok okay yeah umm uh hey please pls plz thx sorry actually instead wait no " +
    "is isko iski iska us usko uske inko inki inka unko unhe kisi kisko bhi hi to jaldi thoda abhi karni karwa laga lagao hata hatao badal radd rakho dila schedule prepone postpone delete remove " +
    "nahin mat jagah phone call called coming aaya aayi aaye tha thi arre yaar bhai haan suno " +
    "इस उस इसको उसको इसकी उसके इनको उनको इनकी इनका किसी भी ही तो जल्दी अभी करनी लगा लगाओ हटा हटाओ बदल बदलकर रखो रख मत नही ना हां हाँ अरे सुनो भाई जगह फोन फ़ोन आया आई आए था थी आएगा",
);

const POLITE = setOf("ji sahab जी"); // "Rahul ji"
const isTitle = (word: string) => nameWords(word).length === 0;

/* The words before a position that can belong to the same name, nearest first. */
function wordsBefore(plain: string, start: number): string[] {
  return plain.slice(0, start).trim().split(" ").filter(Boolean).reverse();
}

/* "dr" or "patient" said just before this name ("dr anita [sharma]"). */
function labelBefore(plain: string, start: number): "doctor" | "patient" | null {
  for (const word of wordsBefore(plain, start).slice(0, 3)) {
    if (isTitle(word)) return "doctor";
    if (PATIENT_WORDS.has(word)) return "patient";
    if (COMMON_WORDS.has(word) || OR_WORDS.has(word)) return null;
  }
  return null;
}

/* "rahul ya rohan": one of several names, so taking it would be a guess. */
function oneOfSeveral(plain: string, at: Evidence): boolean {
  const isName = (word: string | undefined) => word !== undefined && !COMMON_WORDS.has(word) && !PATIENT_WORDS.has(word);
  const before = wordsBefore(plain, at.start).filter((w) => !isTitle(w) && !PATIENT_WORDS.has(w));
  const after = plain.slice(at.end).trim().split(" ").filter((w) => w && !isTitle(w) && !PATIENT_WORDS.has(w));
  const next = POLITE.has(after[0] ?? "") ? after.slice(1) : after;
  if ((OR_WORDS.has(before[0] ?? "") && isName(before[1])) || (OR_WORDS.has(next[0] ?? "") && isName(next[1]))) return true;
  /* "Rahul, Amit aur Neha": the commas are gone, so names simply follow each other. Not "Rahul tomorrow
  or Friday": a date ends the list. */
  const whens = [...findDates(plain), ...findTimes(plain)].flatMap((w) => plain.slice(w.start, w.end).split(" "));
  const inList = (word: string | undefined) => isName(word) && !NOT_NAMES.has(word!) && !whens.includes(word!);
  let i = 0;
  while (i < 5 && inList(next[i])) i += 1;
  return i > 0 && OR_WORDS.has(next[i] ?? "") && inList(next[i + 1]);
}

const OF = "(?:ki|ka|ke|ko|की|का|के|को)";
const NOT_THEM = "(?:nahi|nahin|nhi|नहीं|नही)";
const TITLE = `(?:dr|doctor|doc|${["डॉ", "डॉक्टर", "डाक्टर"].map(nfc).join("|")})`;
/* A name that was corrected away: "Neha ki nahi, Meena ki", "not Neha", "Dr Rao, sorry, Dr Iyer". Another
name has to follow, so "Rahul nahi aa raha, uski ..." still means Rahul. */
const REJECTED_AFTER = new RegExp(`^ (?:(?:ji|जी) )?(?:${OF} )?${NOT_THEM} ((?:[^ ]+ ){1,3}?)${OF}(?= |$)`);
const CORRECTED_AFTER = /^ (?:no )?(?:sorry|i mean|matlab|मतलब) ([^ ]+)/;
const OTHER_DOCTOR_AFTER = new RegExp(`^ (?:(?:ke saath|के साथ) )?(?:(?:no|sorry|actually|i mean|matlab|मतलब|${NOT_THEM}) ){1,3}${TITLE} `);
const REJECTED_BEFORE = new RegExp(`(?:^| )(?:not|instead of|rather than)(?: ${TITLE})? $`);

function rejected(plain: string, at: Evidence, role: "patient" | "doctor" | "specialization"): boolean {
  const [before, after] = [plain.slice(0, at.start), plain.slice(at.end)];
  if (REJECTED_BEFORE.test(before)) return true;
  if (role === "doctor") return OTHER_DOCTOR_AFTER.test(after);
  const isDate = (text: string) => findDates(text).length > 0 || findTimes(text).length > 0;
  const couldBeName = (text: string) => !isDate(text) && text.trim().split(" ").every((w) => isTitle(w) || (!COMMON_WORDS.has(w) && !NOT_NAMES.has(w)));
  const other = REJECTED_AFTER.exec(after)?.[1] ?? CORRECTED_AFTER.exec(after)?.[1];
  return other !== undefined && couldBeName(other);
}

/* A name the model quoted, checked for one role. A specialization is a description, so ordinary words may
be part of it ("bacchon ke doctor"). */
export function checkName(plain: string, quote: string, role: "patient" | "doctor" | "specialization"): NameField | { problem: NameProblem } {
  const words = cleanText(quote).split(" ").filter(Boolean);
  while (words.length > 0 && (isTitle(words[0]!) || (role === "patient" && PATIENT_WORDS.has(words[0]!)))) words.shift();
  while (words.length > 0 && POLITE.has(words.at(-1)!)) words.pop();
  const ordinary = (w: string) => COMMON_WORDS.has(w) || PATIENT_WORDS.has(w) || (role !== "specialization" && (NOT_NAMES.has(w) || /^\d+$/.test(w)));
  if (words.every(ordinary) || (role !== "specialization" && words.some(ordinary))) return { problem: "not_a_name" };

  const places = findQuote(plain, words.join(" "));
  if (places.length === 0) return { problem: "not_in_transcript" };
  const whens = [...findDates(plain), ...findTimes(plain)];
  const names = places.filter((p) => !whens.some((w) => overlaps(w, p)));
  if (names.length === 0) return { problem: "not_a_name" };

  const labelled = names.map((p) => ({ place: p, label: labelBefore(plain, p.start) }));
  const best = role === "specialization" ? labelled[0] : labelled.find((x) => x.label === role) ?? labelled.find((x) => x.label === null);
  if (!best) return { problem: "wrong_role" };
  if (oneOfSeveral(plain, best.place) || rejected(plain, best.place, role)) return { problem: "ambiguous" };
  return { name: best.place.text, evidence: best.place };
}
