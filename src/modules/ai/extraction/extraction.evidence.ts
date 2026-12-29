/* Plans 84 and 97: is a quoted value really in the transcript, and in the right role? Pure; logs nothing.

Everything works on one cleaned copy of the transcript, the same text the date and time readers use:
lower case, one Unicode form, ASCII digits, no punctuation, single spaces. A quote is cleaned the same
way and must then appear as whole words. Similar spellings, other scripts and parts of words don't
count: a quote that isn't there is dropped, never repaired. */
import { AM_WORDS, asciiDigits, findDates, findTimes, nfc, PM_WORDS, tokenize, type Span } from "../assistant.normalize";
import { nameWords } from "../tools/names";
import { isEveryday, patientPlaces } from "./extraction.caller";

/* A piece of the cleaned transcript. */
export type Evidence = { text: string; start: number; end: number };
export type NameField = { name: string; evidence: Evidence };
export type NameProblem = "not_in_transcript" | "not_a_name" | "wrong_role" | "ambiguous" | "unconfirmed";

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
const REJECTED_BEFORE = new RegExp(`(?:^| )(?:not|instead of|rather than)(?: with)?(?: ${TITLE})? $`);

function rejected(plain: string, at: Evidence, role: "patient" | "doctor" | "specialization"): boolean {
  const [before, after] = [plain.slice(0, at.start), plain.slice(at.end)];
  if (REJECTED_BEFORE.test(before)) return true;
  if (role === "doctor") return OTHER_DOCTOR_AFTER.test(after);
  const isDate = (text: string) => findDates(text).length > 0 || findTimes(text).length > 0;
  const couldBeName = (text: string) => !isDate(text) && text.trim().split(" ").every((w) => isTitle(w) || (!COMMON_WORDS.has(w) && !NOT_NAMES.has(w)));
  const other = REJECTED_AFTER.exec(after)?.[1] ?? CORRECTED_AFTER.exec(after)?.[1];
  return other !== undefined && couldBeName(other);
}

/* ---- A relative isn't the person named (plan 90) --------------------------------------------------- */

/* "Rahul ke papa", "Rahul's wife": the visit is the relative's. Taking Rahul would be the wrong patient. */
const RELATIVES = setOf(
  "father mother son daughter wife husband brother sister dad daddy mom mum mummy mummi mammi mami papa pita maa mata grandfather grandmother grandson granddaughter " +
    "uncle aunt aunty cousin nephew niece child kid baby parents family friend neighbour neighbor colleague " +
    "saala saale saali jija jijaji bhabhi devar jeth jethani devrani nanad pota pote poti nati fiance fiancee boyfriend girlfriend partner boss roommate flatmate godson goddaughter stepson stepdaughter " +
    "साला साले साली जीजा जीजाजी भाभी देवर जेठ जेठानी देवरानी ननद पोता पोते पोती बॉस " +
    "father-in-law mother-in-law son-in-law daughter-in-law brother-in-law sister-in-law " +
    "beta bete beti patni biwi pati bhai bhaiya behen behan bahan didi dada dadi nana nani chacha chachi mama bua mausi saas sasur bahu damad dost padosi ladka ladke ladki bachcha bachche bacche bachchi " +
    "पिता पिताजी माता माताजी माँ मां पापा मम्मी मम्मा बेटा बेटे बेटी पत्नी बीवी पति भाई भैया बहन बहू दामाद दीदी दादा दादी नाना नानी चाचा चाची मामा मामी बुआ मौसी सास ससुर दोस्त पड़ोसी लड़का लड़के लड़की बच्चा बच्चे बच्ची परिवार वाइफ हस्बैंड फादर मदर",
);
/* Said after a name out of respect: "Rahul bhaiya ki visit" is still Rahul's. */
const RESPECT = setOf("bhai bhaiya didi भाई भैया दीदी");
const oneOf = (words: ReadonlySet<string>) => `(?:${[...words].join("|")})`;
const RELATIVE = oneOf(RELATIVES);
const PLAIN_RELATIVE = oneOf(new Set([...RELATIVES].filter((w) => !RESPECT.has(w))));
const WHICH = `(?:${oneOf(setOf("chota chote choti chhota chhote chhoti bada bade badi elder eldest younger youngest older little newborn छोटा छोटे छोटी बड़ा बड़े बड़ी"))} ){0,2}`;
const RELATIVE_AFTER = new RegExp(`^ (?:(?:ji|जी) )?(?:${OF} ${WHICH}${RELATIVE}|${WHICH}${PLAIN_RELATIVE})(?= |$)`);
const RELATIVE_BEFORE = new RegExp(`(?:^| )${RELATIVE} of (?:(?:patient|mr|mrs|ms) )?$`);
/* "uske papa ki appointment", "his son's visit", "apni wife ko … book karo": the visit belongs to a
relative who has no name, so no name in the message is the patient. Not "uski wife ka phone aaya". */
const NOT_THEIRS = "(?!(?:phone|call|message|msg|kehna|kehne|kahna|kahne|naam|bata|batao|bol|bolo|inform|फोन|फ़ोन|कॉल|मैसेज|कहना|कहने|नाम|बता|बताओ|बोल|बोलो)(?: |$))";
const THEIR = "(?:uske|uski|uska|unke|unki|unka|apne|apni|apna|iske|iski|inke|inki|mere|meri|mera|his|her|their|my|उसके|उसकी|उसका|उनके|उनकी|उनका|अपने|अपनी|अपना|मेरे|मेरी|मेरा)";
const RELATIVES_VISIT = new RegExp(
  `(?:^| )(?:${PLAIN_RELATIVE}|(?:${THEIR}|${OF}) ${WHICH}${oneOf(RESPECT)}) (?:(?:ji|जी) )?` +
    `(?:(?:ko|को) ${NOT_THEIRS}|(?:ki|ka|ke|की|का|के) ${NOT_THEIRS}(?!${TITLE}(?: |$))|(?:appointment|appointments|visit|booking|slot|with|to|on|for|अपॉइंटमेंट|विज़िट)(?: |$))`,
);

const ofRelative = (plain: string, at: Evidence) => RELATIVE_AFTER.test(plain.slice(at.end)) || RELATIVE_BEFORE.test(plain.slice(0, at.start));

/* ---- A kind of doctor isn't a name (plan 90) ------------------------------------------------------- */

/* The kinds in tools/registry.ts, one word each, and what usually goes with them. A test compares the two. */
const KINDS = setOf(
  "skin heart dil dentist dental teeth tooth daant dant bone bones haddi ortho eye eyes aankh aankhon ear nose throat ent kaan naak gale brain nerves child children children's kids bachche bachchon bacchon bacche bachcha " +
    "general physician gp fever gynae gyno gynac twacha specialist specialists surgeon physio physiotherapist consultant " +
    "cardiology dermatology paediatrics pediatrics orthopaedics orthopedics orthopaedic orthopedic gynaecology gynecology neurology ophthalmology dentistry medicine " +
    "दिल हृदय त्वचा स्किन बच्चे बच्चों हड्डी हड्डियों आँख आंख आँखों आंखों दाँत दांत दाँतों दांतों कान नाक गला गले दिमाग बाल रोग विशेषज्ञ चिकित्सक सर्जन स्पेशलिस्ट डेंटिस्ट फिजिशियन",
);
const isKind = (word: string) => KINDS.has(word) || /(?:ologist|iatrist|iatrician|dontist|लॉजिस्ट)$/.test(word);
/* "a cardiologist", "haddi ke doctor": only a kind, with no word that could be a name (plan 100). */
export function isKindOfDoctor(quote: string): boolean {
  const words = cleanText(quote).split(" ").filter((w) => w && !isTitle(w) && !COMMON_WORDS.has(w));
  return words.length > 0 && words.every(isKind);
}
/* "[skin] doctor", "[haddi] ke doctor", with no title before it. "Sharma doctor" is asked about too. */
const DOCTOR_AFTER = new RegExp(`^ (?:(?:ke|ka|ki|wale|wala|wali|के|का|की|वाले|वाला|वाली) ){0,2}${TITLE}(?= |$)`);

/* Plan 94: without a title, a doctor has to be tied to the visit: "with Rao", "Rao ke saath", "Rao wali
visit", "is Rao free". Otherwise a caller could be taken as the doctor ("Farhan ka phone aaya"). */
const WITH_AFTER = new RegExp(`^ (?:(?:ji|sahab|${nfc("जी|साहब")}) )?(?:[^ ]+ (?:wale|wala|${nfc("वाले|वाला")}) ${TITLE} )?(?:(?:ke|k|${nfc("के")}) (?:saath|sath|paas|pass|${nfc("साथ|पास")})|wali|wala|free|available|khali|${nfc("वाली|वाला|खाली|ख़ाली")})(?= |$)`);
const WITH_BEFORE = /(?:^| )(?:with|see|under) $/;

/* Plan 97: a doctor who can't be the one meant. "Dr Rao is away, book Arun with Dr Sen", "Dr Rao called". */
const NOT_THERE_AFTER = new RegExp(`^ (?:(?:is|has|will be|won't|isn't|can't) )?(?:away|busy|full|off|out|closed|unavailable|on leave|on holiday|not|isn't|won't|can't|left|${nfc("nahi|nahin|nhi|chutti|busy|नहीं|नही|छुट्टी|व्यस्त")})(?= |$)`);
const ONLY_SPEAKS_AFTER = new RegExp(`^ (?:called|rang|phoned|said|says|told|asked|asks|wants|suggested|mentioned|${nfc("ne|ने")}|(?:ka|ki|${nfc("का|की")}) (?:phone|call|message|${nfc("फोन|फ़ोन|कॉल|मैसेज")}))(?= |$)`);
/* The other doctors with a title, and whether the visit is tied to them. */
function otherDoctors(plain: string, best: Evidence): Array<{ place: Evidence; tied: boolean }> {
  const words = plain.split(" ");
  let at = 0;
  return words.flatMap((word, i) => {
    const start = at;
    at += word.length + 1;
    const own = start < best.end && best.start < start + word.length;
    /* The word after a title; "dr anita [sharma]" is still the same doctor. */
    if (i === 0 || !isTitle(words[i - 1]!) || isTitle(word) || own || COMMON_WORDS.has(word) || (start < best.start && best.start - (start + word.length) <= 1)) return [];
    const place = { text: word, start, end: start + word.length };
    return best.text.split(" ").includes(word) ? [] : [{ place, tied: isTied(plain, place) }];
  });
}
const WITH_TITLE_BEFORE = new RegExp(`(?:^| )(?:with|see|under|for)(?: ${TITLE})? $`);
const isTied = (plain: string, at: Span) => WITH_TITLE_BEFORE.test(plain.slice(0, at.start)) || WITH_AFTER.test(plain.slice(at.end));

/* Never a name, and easily quoted as one. */
const NEAR_NAMES = setOf("see seen meet visit milna milne milni milwana मिलना मिलने मिलनी मिलवाना paas pass need needs want wants fix dikhana dikhao de give get पास दे दिखाना दिखाओ");

/* A name the model quoted, checked for one role. A specialization is a description, so ordinary words may
be part of it ("bacchon ke doctor"). */
export function checkName(plain: string, quote: string, role: "patient" | "doctor" | "specialization"): NameField | { problem: NameProblem } {
  const words = cleanText(quote).split(" ").filter(Boolean);
  while (words.length > 0 && (isTitle(words[0]!) || (role === "patient" && PATIENT_WORDS.has(words[0]!)))) words.shift();
  while (words.length > 0 && POLITE.has(words.at(-1)!)) words.pop();
  const ordinary = (w: string) => COMMON_WORDS.has(w) || PATIENT_WORDS.has(w) || (role !== "specialization" && (NOT_NAMES.has(w) || NEAR_NAMES.has(w) || RELATIVES.has(w) || isKind(w) || /^\d+$/.test(w)));
  if (words.every(ordinary) || (role !== "specialization" && words.some(ordinary))) return { problem: "not_a_name" };

  if (role !== "specialization" && words.some(isEveryday)) return { problem: "not_a_name" };

  const places = findQuote(plain, words.join(" "));
  if (places.length === 0) return { problem: "not_in_transcript" };
  const whens = [...findDates(plain), ...findTimes(plain)];
  const names = places.filter((p) => !whens.some((w) => overlaps(w, p)));
  if (names.length === 0) return { problem: "not_a_name" };

  if (role === "patient" && RELATIVES_VISIT.test(plain)) return { problem: "wrong_role" };
  let own = role === "patient" ? names.filter((p) => !ofRelative(plain, p)) : names;
  if (own.length === 0) return { problem: "wrong_role" };
  if (role === "patient") {
    if (own.every((p) => oneOfSeveral(plain, p) || rejected(plain, p, role))) return { problem: "ambiguous" };
    const theirs = patientPlaces(plain, own, (w) => ordinary(w) || /^\d/.test(w), isTitle, (w) => RELATIVES.has(w), (at) => rejected(plain, { text: plain.slice(at.start, at.end), ...at }, role));
    if (typeof theirs === "string") return { problem: theirs };
    own = theirs;
  }

  const labelled = own.map((p) => ({ place: p, label: labelBefore(plain, p.start) }));
  const best = role === "specialization" ? labelled[0] : labelled.find((x) => x.label === role) ?? labelled.find((x) => x.label === null);
  if (!best) return { problem: "wrong_role" };
  /* "Sharma doctor" and "skin doctor" look the same, so a word before "doctor" is a name only with a title. */
  if (role === "doctor" && (isTitle(words.at(-1)!) || (best.label !== "doctor" && DOCTOR_AFTER.test(plain.slice(best.place.end))))) return { problem: "not_a_name" };
  if (oneOfSeveral(plain, best.place) || rejected(plain, best.place, role)) return { problem: "ambiguous" };
  if (role === "doctor") {
    const after = plain.slice(best.place.end);
    if (NOT_THERE_AFTER.test(after)) return { problem: "ambiguous" };
    const tied = isTied(plain, best.place);
    if (!tied && ONLY_SPEAKS_AFTER.test(after)) return { problem: "wrong_role" };
    const others = otherDoctors(plain, best.place).filter((o) => o.tied && !rejected(plain, o.place, role));
    if (others.length > 0) return { problem: tied ? "ambiguous" : "wrong_role" };
  }
  if (role === "doctor" && best.label !== "doctor" && !WITH_AFTER.test(plain.slice(best.place.end)) && !WITH_BEFORE.test(plain.slice(0, best.place.start))) return { problem: "wrong_role" };
  return { name: best.place.text, evidence: best.place };
}
