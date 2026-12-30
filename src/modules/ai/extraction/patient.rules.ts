/* Plan 98: what a patient's own message may lead to, decided from the words alone. Pure; logs nothing.

A patient may only act on their own visits. The server already knows who they are, so a person named in
the message is never looked up: it can only cause a refusal or a question.

Names can't be listed, so this works the other way round: every word has to be explained (a doctor, a
date, an action, an ordinary word). A word nobody can explain, next to a visit, leads to a question.

Each rule in PATIENT_RULES has English, Hindi and Hinglish forms, and all of them are tried on every
message, because people mix languages. A test fails when a language is missing. */
import { findDates, findTimes, nfc, normalizeMessage, type Language, type Span } from "../assistant.normalize";
import { matchByName, nameWords } from "../tools/names";
import { isEveryday } from "./extraction.caller";
import { checkName, cleanText, type NameField } from "./extraction.evidence";
import { readAction } from "./extraction.intent";

const words = (text: string) => text.split(" ");
type Forms = Record<Language, readonly string[]>;

/* Whole words or phrases, as regular expressions on the cleaned message. */
export const PATIENT_RULES = {
  /* To be reviewed by a clinician before patients rely on it. */
  emergency: {
    en: [
      "emergency", "chest pains?", "pain in (?:my |the )?chest", "(?:my )?chest (?:is )?(?:hurts|hurting|paining)", "heart attack", "stroke", "seizures?",
      "(?:can't|cant|can t|cannot|can not|unable to|not able to|not|struggling to) (?:breathe|breathing)", "(?:trouble|difficulty|problem) (?:in )?breathing", "short(?:ness)? of breath", "breathless",
      "unconscious", "fainted", "collapsed", "(?:severe|heavy|heavily|uncontrolled) bleeding", "bleeding (?:a lot|heavily|badly|won't stop)", "overdose", "poison(?:ed|ing)?",
      "suicid(?:e|al)", "kill myself", "end my life", "want to die",
    ],
    hi: [
      "इमरजेंसी", "आपातकाल", "(?:सीने|छाती) (?:में|मे) (?:[^ ]+ )?दर्द", "दिल का दौरा", "हार्ट अटैक", "(?:सांस|साँस) (?:नहीं|नही)", "(?:सांस|साँस) लेने (?:में|मे) (?:[^ ]+ )?(?:दिक्कत|तकलीफ|तकलीफ़|परेशानी|मुश्किल)", "(?:सांस|साँस) फूल",
      "बेहोश", "लकवा", "दौरा पड़ा?", "(?:बहुत|ज़्यादा|ज्यादा) खून", "खून (?:बहुत|नहीं रुक|नही रुक)", "ज़हर", "जहर", "आत्महत्या", "खुदकुशी", "मरना (?:चाहता|चाहती)", "जान (?:देना|दे)",
    ],
    hinglish: [
      "(?:seene|sine|seenay|chhati|chhaati|chati|chest) (?:mein|me|mai|main) (?:[^ ]+ )?(?:dard|pain)", "dil ka daura", "(?:saans|sans) (?:nahi|nahin|nhi)", "(?:saans|sans) lene (?:mein|me|mai) (?:[^ ]+ )?(?:dikkat|taklif|takleef|pareshani|problem|mushkil)", "(?:saans|sans) (?:phool|ful)",
      "behosh", "lakwa", "laqwa", "daura pad(?:a|)", "(?:bahut|zyada|jyada) (?:khoon|blood|bleeding)", "khoon (?:bahut|nahi ruk|nahin ruk|nhi ruk)", "zehar", "zeher", "khudkushi", "aatmahatya", "marna (?:chahta|chahti)", "jaan (?:dena|de)",
    ],
  },
  /* "It's not an emergency" */
  notAnEmergency: { en: ["(?:not|isn't|no)(?: an?)? emergency"], hi: ["(?:इमरजेंसी|आपातकाल) (?:नहीं|नही)"], hinglish: ["emergency (?:nahi|nahin|nhi)"] },
  medicalQuestion: {
    en: [
      "(?:which|what|how much|how many|how often|should i|can i|may i|is it safe)(?: [^ ]+){0,5} (?:medicines?|tablets?|pills?|dose|dosage|painkillers?|antibiotics?|treatment|paracetamol|crocin)",
      "what should i (?:do|take|eat)", "what(?: is|'s| s)? wrong with me", "do i have (?!an?(?: [^ ]+)? (?:appointment|visit|booking)|any|my)[^ ]+", "side effects?", "(?:diagnose|prescribe)(?: me)?",
    ],
    hi: [
      "(?:कौन सी|कौनसी|कौन|क्या|कितनी)(?: [^ ]+){0,3} (?:दवाई|दवा|गोली|खुराक|इलाज)", "(?:दवाई|दवा|गोली|खुराक|इलाज)(?: [^ ]+){0,4} (?:क्या|कितनी|कैसे|कब|लूं|लूँ|खाऊं|खाऊँ|बताओ|बताइए|बता)", "मुझे क्या (?:हुआ|बीमारी)", "(?:मैं|मै) क्या (?:करूं|करूँ|खाऊं|खाऊँ|लूं|लूँ)",
    ],
    hinglish: [
      "(?:kaun si|kaunsi|konsi|kon si|kya|kitni)(?: [^ ]+){0,3} (?:dawai|dawa|goli|tablet|medicine|dose|ilaj|ilaaj)", "(?:dawai|dawa|goli|tablet|medicine|dose|ilaj|ilaaj)(?: [^ ]+){0,4} (?:kya|kitni|kaise|kab|lu|lun|loon|khau|khaun|khaoon|batao|bataiye|bata)", "mujhe kya (?:hua|bimari|beemari)", "(?:main|mai) kya (?:karu|karun|karoon|khau|khaun|lu|lun|loon)",
    ],
  },
  /* With no visit and no action in the message, there is nothing to do but suggest a doctor. */
  symptom: {
    en: words("fever headache headaches cough cold pain pains paining ache vomiting nausea rash dizzy dizziness infection swelling allergy sick unwell ill"),
    hi: words("बुखार सिरदर्द दर्द खांसी खाँसी उल्टी चक्कर सूजन बीमार जुकाम ज़ुकाम एलर्जी"),
    hinglish: words("bukhar bukhaar sardard dard khansi khaansi ulti chakkar sujan soojan beemar bimar jukaam zukam jukam"),
  },
  relative: {
    en: words(
      "father mother son sons daughter daughters wife husband brother sister dad daddy mom mum mummy papa grandfather grandmother grandpa grandma grandson granddaughter uncle aunt aunty auntie cousin nephew niece child kid kids baby parent parents family friend friends neighbour neighbor colleague " +
        "fiance fiancee boyfriend girlfriend partner spouse boss roommate flatmate godson goddaughter stepson stepdaughter twins father-in-law mother-in-law son-in-law daughter-in-law brother-in-law sister-in-law in-laws maid driver servant employee",
    ),
    hi: words(
      "पिता पिताजी माता माताजी माँ मां पापा मम्मी मम्मा बेटा बेटे बेटी बेटियों पत्नी बीवी पति भाई भैया बहन बहू दामाद दीदी दादा दादी नाना नानी चाचा चाची मामा मामी बुआ मौसी सास ससुर दोस्त पड़ोसी लड़का लड़के लड़की बच्चा बच्चे बच्ची परिवार वाइफ हस्बैंड फादर मदर साला साले साली जीजा जीजाजी भाभी देवर जेठ जेठानी देवरानी ननद पोता पोते पोती नाती बॉस नौकर ड्राइवर",
    ),
    hinglish: words(
      "pita pitaji mata mataji maa ma mummi mammi mami beta bete beti betiyon patni biwi bibi pati bhai bhaiya behen behan bahan didi dada dadi nana nani chacha chachi mama bua mausi saas sasur bahu damad dost padosi ladka ladke ladki bachcha bacha bachche bacche bachchi bachi saala saale saali jija jijaji bhabhi devar jeth jethani devrani nanad pota pote poti nati parivar gharwale gharwali naukar",
    ),
  },
  /* A patient, a patient number or somebody else. A typed number never says who the caller is. */
  someoneElse: {
    en: ["patients?", "someone", "somebody", "anyone", "another person", "other person", "id", "uhid", "mrn", "(?:phone|mobile|registration|record) (?:number|no)", "on behalf"],
    hi: ["मरीज़?", "मरीज", "मरीज़", "पेशेंट", "किसी", "आईडी", "(?:फोन|फ़ोन|मोबाइल) नंबर", "की तरफ से", "की तरफ़ से"],
    hinglish: ["mareez", "mariz", "marij", "kisi", "(?:phone|mobile) (?:number|no|nambar)", "ki taraf se"],
  },
  /* Somebody was meant, but the message doesn't say who. */
  pronoun: {
    en: words("he she they his her hers their theirs him them he's she's they're we us our ours"),
    hi: words("उसकी उसका उसके उनकी उनका उनके इसकी इसका इसके इनकी इनका इनके उसको उनको इसको इनको उसे उन्हें इसे इन्हें उसने उन्होंने हम हमारी हमारा हमारे हमें हमको"),
    hinglish: words("uski uska uske unki unka unke iski iska iske inki inka inke usko unko isko inko use unhe unhein inhe usne unhone hum ham hamari hamara hamare humari humara humare hume humein hame humko"),
  },
  notForMe: {
    en: ["not (?:for )?(?:me|mine|myself|my own)", "not my"],
    hi: ["(?:मेरे|अपने) लिए (?:नहीं|नही)", "(?:मेरी|मेरा|अपनी|अपना) (?:नहीं|नही)", "मुझे (?:नहीं|नही)"],
    hinglish: ["(?:mere|apne) (?:liye|lie) (?:nahi|nahin|nhi)", "(?:meri|mera|apni|apna) (?:nahi|nahin|nhi)", "mujhe (?:nahi|nahin|nhi)"],
  },
  /* How a patient asks for a visit, which the front desk doesn't say. "Can I cancel" is left out: it asks. */
  wantsVisit: {
    en: [
      "(?:i|i'd|i d) (?:(?:want|need|like|wish) to|would like to|have to|must|'d like to) (?:see|meet|visit|consult)(?= (?:with )?(?:an? |the |any )?(?:[^ ]+ )?(?:dr|doctor|doc|specialist|[^ ]+(?:ologist|iatrician|dentist))(?: |$))",
      "i need an?(?= (?:[^ ]+ )?(?:doctor|specialist|[^ ]+(?:ologist|iatrician|dentist))(?: |$))",
      /* Without "I" only at the start of the message, where nobody else can be the one who needs it. */
      "^(?:want|need) to (?:see|meet|visit|consult)(?= (?:dr|doctor|an? (?:dr|doctor))(?: |$))",
      "(?:can|could|may) i (?:please )?(?:book|schedule|get|make|have|see)(?= (?:an? |the |my )?(?:new )?(?:appointment|visit|booking|slot|dr|doctor)(?: |$))",
      "i(?:'d| would| d) like (?:an?|to have an?|to get an?) (?:appointment|visit|booking|slot)",
    ],
    hi: [
      "(?:से|को) (?:[^ ]+ ){0,5}(?:मिलना|दिखाना|दिखवाना) (?:है|हैं|चाहता|चाहती|चाहते|चाहूंगा|चाहूंगी|चाहूँगा|चाहूँगी)",
      "(?:क्या )?(?:मैं|मै) (?:[^ ]+ ){0,8}(?:बुक|अपॉइंटमेंट) (?:कर|करा|करवा|ले) (?:सकता|सकती) (?:हूं|हूँ)",
    ],
    hinglish: [
      "(?:se|ko) (?:[^ ]+ ){0,5}(?:milna|dikhana|dikhwana) (?:hai|h|chahta|chahti|chahte|chahunga|chahungi)",
      "(?:kya )?(?:main|mai) (?:[^ ]+ ){0,8}(?:book|appointment) (?:kar|kara|karwa|le) (?:sakta|sakti) (?:hoon|hun|hu|hoo)",
    ],
  },
  /* "Can I cancel my appointment?" asks whether it is possible. For a change to an existing visit, the
  assistant checks first. The front-desk rules read the Hindi and Hinglish forms as a request. */
  asksIfPossible: {
    en: ["(?:can|could|may|am) i(?: able to| allowed to)?"],
    hi: ["(?:कर|करा|करवा|बदल|हटा) (?:सकता|सकती) (?:हूं|हूँ)", "(?:कर|करा|करवा|बदल|हटा) सकते (?:हैं|है) क्या"],
    hinglish: ["(?:kar|kara|karwa|badal|hata) (?:sakta|sakti) (?:hoon|hun|hu|hoo)", "(?:kar|kara|karwa|badal|hata) sakte (?:hain|hai) kya"],
  },
  /* Plan 103: in front of a visit, one that is over. "Earlier" is left out: "an earlier slot" is a new time. */
  isOver: {
    en: words("previous past old older last recent completed"),
    hi: words("पिछली पिछला पिछले पुरानी पुराना पुराने बीती बीते"),
    hinglish: words("pichli pichla pichle pichhli pichhla pichhle pichali pichale purani purana purane puraani puraane beeti beete"),
  },
} as const satisfies Record<string, Forms>;

export type RuleName = keyof typeof PATIENT_RULES;

const START = "(?<=^| )";
const END = "(?= |$)";
const patternOf = (rule: RuleName) => (Object.values(PATIENT_RULES[rule]) as Array<readonly string[]>).flat().map(nfc).join("|");
const compiled = Object.fromEntries(Object.keys(PATIENT_RULES).map((r) => [r, new RegExp(`${START}(?:${patternOf(r as RuleName)})${END}`)])) as Record<RuleName, RegExp>;
export const says = (rule: RuleName, plain: string): boolean => compiled[rule].test(plain);

const setOf = (text: string) => new Set(words(text).map(nfc));
const alt = (text: string) => `(?:${words(text).map(nfc).join("|")})`;

const VISIT = alt("appointment appointments appoinment appointmnt apointment apointmnt appt visit visits booking bookings slot slots checkup check-up अपॉइंटमेंट अपॉइन्टमेंट अपॉइंटमेन्ट अपाइंटमेंट अपोइंटमेंट विज़िट विजिट मुलाकात बुकिंग स्लॉट");
const HAS_VISIT = new RegExp(`${START}${VISIT}${END}`);
const OF = alt("ki ka ke k की का के");
const TITLE = alt("dr doctor doc डॉ डॉक्टर डाक्टर");
const isTitle = (word: string) => nameWords(word).length === 0;

/* ---- Visits that are over (plan 103) ---------------------------------------------------------------- */

const PAST_VISIT = new RegExp(`${START}(?:(?:${patternOf("isOver")}) (?:[^ ]+ ){0,2}?${VISIT}|${VISIT} (?:history|हिस्ट्री|इतिहास)|(?:history|हिस्ट्री) of (?:my )?${VISIT}|${VISIT} (?:did i have|have i had|i (?:have |already )?had|i've had))${END}`, "g");
const PAST_WORD = new RegExp(`^(?:${patternOf("isOver")}|history|हिस्ट्री|इतिहास)$`);
/* "Show my previous appointments". Only a list may follow from it: nothing that is over can be changed, so with a
change it always leads to a question (patient.gate.ts). */
export const saysPastVisit = (plain: string): boolean => plain.search(PAST_VISIT) >= 0;
const pastWords = (plain: string): Span[] =>
  [...plain.matchAll(PAST_VISIT)].flatMap((m) => readWords(m[0]).filter((w) => PAST_WORD.test(w.word)).map(({ at }) => ({ start: m.index + at.start, end: m.index + at.end })));

/* ---- Emergencies and medical questions ------------------------------------------------------------- */

export const isEmergency = (plain: string): boolean => says("emergency", says("notAnEmergency", plain) ? plain.replace(new RegExp(`${START}(?:${patternOf("notAnEmergency")})${END}`, "g"), " ").replace(/ +/g, " ").trim() : plain);

export const asksMedicalQuestion = (plain: string): boolean => says("medicalQuestion", plain);

/* A complaint or a medicine, and nothing about a visit. */
export const isOnlyMedical = (plain: string, today: string): boolean => !HAS_VISIT.test(plain) && !says("wantsVisit", plain) && (says("symptom", plain) || normalizeMessage(plain, today).medical);

/* "Hello", "what can you do", with nothing about a visit. */
export const isGreeting = (plain: string, today: string): boolean => !HAS_VISIT.test(plain) && "problem" in readAction(plain) && normalizeMessage(plain, today).help;

/* ---- What a patient calls a booking ---------------------------------------------------------------- */

/* Anything that could turn "I want to see Dr Rao" into something else makes the assistant ask. */
const NOT_SIMPLY = new RegExp(
  `${START}(?:${alt("not never no if unless maybe perhaps cancel radd move shift reschedule postpone prepone change delete remove nahi nahin nhi mat na agar shayad badal badalna hata नहीं नही मत ना अगर शायद रद्द कैंसिल कैंसल शिफ्ट बदल बदलना हटा रीशेड्यूल")}|[a-z]+n't|dont|cant|wont)${END}`,
);
/* Said in front of the message, so that the shared contract reads a booking. Everything after it is still
checked there, and the places it reports are moved back (patient.contract.ts). */
export const BOOKING_PREFIX = "book appointment ";
export function asksForVisitTheirWay(plain: string): boolean {
  const action = readAction(plain);
  return "problem" in action && action.problem === "missing" && says("wantsVisit", plain) && !NOT_SIMPLY.test(plain);
}

/* ---- Is it the caller's own visit? ----------------------------------------------------------------- */

/* Kinds of doctors, and why people come. Never a person. */
const KINDS = setOf(
  "skin heart dil dentist dental teeth tooth daant dant bone bones haddi ortho eye eyes aankh aankhon ear nose throat ent kaan naak gale brain nerves children bachchon bacchon general physician gp gynae gyno gynac twacha specialist specialists surgeon physio physiotherapist consultant " +
    "cardiology dermatology paediatrics pediatrics orthopaedics orthopedics orthopaedic orthopedic gynaecology gynecology neurology ophthalmology dentistry medicine clinic hospital department " +
    "दिल हृदय त्वचा स्किन बच्चों हड्डी हड्डियों आँख आंख आँखों आंखों दाँत दांत दाँतों दांतों कान नाक गला गले दिमाग रोग विशेषज्ञ चिकित्सक सर्जन स्पेशलिस्ट डेंटिस्ट फिजिशियन क्लिनिक अस्पताल",
);
const isKind = (word: string) => KINDS.has(word) || /(?:ologist|iatrist|iatrician|dontist|लॉजिस्ट)$/.test(word);

/* isEveryday knows these, but each can point at another person, so here they still lead to a question. */
const NOT_EXPLAINED = setOf(
  "chhoti chhota chhote choti chota badi bada bade lambi lamba senior junior tall short elder older younger name naam other another dusra dusri dusre doosra doosri doosre whatever whoever behalf advice request suggestion orders staff receptionist badle bajay bajaye jagah salah salaah anurodh " +
    "छोटी छोटा छोटे बड़ी बड़ा बड़े लंबी लंबा नाम दूसरा दूसरी दूसरे बदले बजाय जगह सलाह अनुरोध",
);
/* Ordinary words in a patient's message that the front-desk list doesn't have. Never a word that is also a name. */
const ORDINARY = setOf(
  "a i s d m yes no all the it its it's an of in on at to for with from my mine me myself self own i'd i'll i've am is any some this that these those please kindly sir madam ma'am hi hello hey dear thanks good morning help assistant app would could can possible let lets let's what which when where how show see tell find check looking look want need like book appointment " +
    "cancle cancil rebook postpone prepone delete remove radd new fresh upcoming next first follow-up followup follow up consult consultation meet visit regular routine review vaccination vaccine test report reports issue fever headache headaches cough pain pains ache vomiting nausea rash dizzy infection swelling allergy medicine medicines tablet tablets make made you your and or running late instead " +
    "main mai mein me mujhe mujhko mera meri mere apna apni apne khud hoon hun hu h ji ki ka ke ko se par pe tak hi bhi to toh kya kab kaise kripya kripaya namaste namaskar lagao laga lagana lagani lagwa lagwao tay rakho rakh banao dila dedo de do kardo krdo krna krni karke chahiye chahie chaiye chahta chahti chahte chahunga chahungi sakta sakti milna dikhana dikhwana dikhao dikhaiye dikhaiyega dekhna batao bataiye wali wala wale bukhar bukhaar sardard dard khansi ulti chakkar aage peeche pichhe hatao hata badalna badalni badlo badhao badha karein karen kijiyega dijiye raha rahi haan han ha sab saari saare sari sare sabhi saath sath paas aane aap ek aa paunga paungi aunga aungi sakunga sakungi " +
    "मैं मै में मे मुझे मुझको मेरा मेरी मेरे अपना अपनी अपने खुद हूं हूँ है हैं जी की का के को से पर तक ही भी तो क्या कब कैसे कृपया नमस्ते नमस्कार कैंसिल कैंसल कैन्सल रद्द शिफ्ट रीशेड्यूल बदलो बदलनी बदलना बदल हटाओ हटा लगाओ लगा लगाना लगवा रखो रख बनाओ बना दिला दो दे चाहिए चाहिये चाहता चाहती चाहते चाहूंगा चाहूंगी सकता सकती मिलना दिखाना दिखवाना दिखाओ दिखाइए दिखाइये देखना बताओ बताइए वाली वाला वाले बुखार सिरदर्द दर्द खांसी उल्टी चक्कर आगे पीछे नई नया अगली अगला बुक बूक तय फिक्स करवा करवाना करवानी दीजिए दीजिये कीजिए कीजिये हाँ हां सब सारी सारे सभी साथ पास आने आप एक आ पाऊंगा पाऊंगी पाऊँगा पाऊँगी आऊंगा आऊंगी आऊँगा आऊँगी सकूंगा सकूंगी सकूँगा सकूँगी",
);
const NEVER = /(?!)/;
/* Ordinary words that are also names. Explained only when they are clearly the ordinary word. */
const ALSO_NAMES: ReadonlyArray<readonly [ReadonlySet<string>, RegExp, RegExp]> = [
  [setOf("will"), /(?:^| )(?:i|you|it|this|that) $/, /^ (?:you|be)(?: |$)/],
  [setOf("may"), /(?:^| )(?:i|you|it) $/, /^ i(?: |$)/],
  [setOf("bill mark rose joy dawn grace hope"), NEVER, NEVER],
  [setOf("dil दिल"), NEVER, new RegExp(`^ (?:${alt("ke ka ki wale wala के का की वाले वाला")} )?(?:${TITLE}|specialist|${alt("रोग विशेषज्ञ स्पेशलिस्ट")})(?: |$)`)],
];
const VISIT_WORD = new RegExp(`^${VISIT}$`);
const TIME_OWNER = setOf("day week month year morning afternoon evening night noon din hafte hafta mahine subah shaam dopahar raat baje bje pm am o'clock wali wala pehle baad दिन हफ्ते हफ़्ते महीने सुबह शाम दोपहर रात बजे वाली वाला पहले बाद");
const NOT_AN_OWNER = setOf("it that what let there here where how who doctor doc dr");

type Reading = { at: Span; word: string };
const readWords = (plain: string): Reading[] => {
  let start = 0;
  return words(plain).map((word) => {
    const at = { start, end: start + word.length };
    start = at.end + 1;
    return { at, word };
  });
};
const inside = (at: Span, spans: readonly Span[]) => spans.some((s) => s.start <= at.start && at.end <= s.end);

/* "Doctor, Sunita ki ...": the caller is speaking to a doctor, so Sunita isn't one. */
const TITLE_THEN_PAUSE = new RegExp(`(?:^|[^\\p{L}\\p{M}])${TITLE}(?:\\.?\\s*[,;:!?।]|\\s+[-–—])`, "iu");
const OWNED_BY = new RegExp(`^ (?:(?:ji|जी) )?(?:${OF} (?!${alt("saath sath paas pass साथ पास")}(?: |$))|(?:s )?${VISIT}(?: |$))`);
const MY_DOCTOR = new RegExp(`${START}${alt("my meri mera mere मेरी मेरा मेरे")} ${TITLE} $`);
const TIED = new RegExp(`(?:^| )(?:with|see|under|meet|consult|visit) (?:${TITLE} )?$`);
const TIED_AFTER = new RegExp(`^ (?:(?:ji|sahab|जी) )?(?:${OF} ${alt("saath sath paas pass साथ पास")}|${alt("se ko से को")} ${alt("milna dikhana dikhwana मिलना दिखाना दिखवाना")})(?: |$)`);

const VISITS_WITH_AFTER = new RegExp(`^ (?:(?:ji|जी) )?(?:${alt("ke के")} ${alt("saath sath साथ")}|${alt("se से")})(?: |$)`);
const BARE_DOCTOR_AFTER = new RegExp(`^ (?:(?:ji|जी) )?${alt("wali wala wale वाली वाला वाले")}(?: |$)`);

/* The doctor the model quoted, when the message really ties the visit to that doctor. */
export function doctorIn(plain: string, quote: string | null): NameField | null {
  if (!quote || !cleanText(quote)) return null;
  const found = checkName(plain, quote, "doctor");
  if ("problem" in found) return null;
  const { start, end } = found.evidence;
  const [before, after] = [plain.slice(0, start), plain.slice(end)];
  const titled = isTitle(before.trim().split(" ").at(-1) || "x");
  if (!titled && !TIED.test(before) && !TIED_AFTER.test(after)) return null; // "Sunita wali appointment"
  /* "Dr Rao Sunita ki appointment" may be Sunita's; "my Dr Kavi Demo appointment" isn't. */
  if (found.name.includes(" ") && OWNED_BY.test(after) && !MY_DOCTOR.test(before)) return null;
  return found;
}

const RELATIVE = `(?:${patternOf("relative")})`;
const ELSE = `(?:${patternOf("someoneElse")})`;
/* "child specialist", "bachche ke doctor", "family doctor": a kind of doctor. Not "my child's doctor". */
const KIND_OF_DOCTOR = new RegExp(
  `(?<!${START}${alt("my mere meri mera apne मेरे मेरी मेरा अपने")} )${START}${alt("child kid kids baby family bachche bacche बच्चे परिवार")} (?:${OF} |${alt("wale wala वाले वाला")} )?(?=(?:${TITLE}|specialist|physician|dentist|विशेषज्ञ|स्पेशलिस्ट)(?: |$))`,
  "g",
);
/* The visit is said to be theirs: "my mother's visit", "for my son", "beti ke liye", "maa ko dikhana hai". */
const theirs = (who: string) =>
  new RegExp(
    `${START}${who}(?: (?:ji|जी))?(?: s)? (?:${OF}|${alt("ko को")}|${VISIT})${END}|` +
      `${START}(?:for|of|behalf of) (?:[^ ]+ ){0,2}${who}${END}|${START}${alt("book cancel move reschedule shift बुक")} (?:${alt("my the a an")} )?${who}${END}`,
  );
const [RELATIVES_VISIT, ELSES_VISIT] = [theirs(RELATIVE), theirs(ELSE)];
const OWN_VISIT = new RegExp(`${START}${alt("my meri mera mere apni apna मेरी मेरा मेरे अपनी अपना")} (?:[^ ]+ ){0,2}${VISIT}${END}`);

export type Whose = "own" | "other" | "ask";

/* What the server can add: the caller's own full name, and the clinic's doctors. Never sent to a model. */
export type Known = { ownName?: string | null; doctors?: readonly string[] };

/* The same name, also across scripts. Both ways round, because one way also accepts the start of a name. */
export const sameName = (a: string, b: string): boolean => matchByName([a], (x) => x, b).length > 0 && matchByName([b], (x) => x, a).length > 0;

/* Every place a whole name is written. */
function placesOf(all: readonly Reading[], name: string): Span[] {
  const size = nameWords(name).length;
  if (size === 0) return [];
  return all.slice(0, all.length - size + 1).flatMap((first, i) => {
    const run = all.slice(i, i + size);
    return sameName(run.map((w) => w.word).join(" "), name) ? [{ start: first.at.start, end: run.at(-1)!.at.end }] : [];
  });
}

export const namesVisit = (plain: string): boolean => HAS_VISIT.test(plain);
export const namesDoctor = (plain: string): boolean => words(plain).some((w) => isTitle(w) || isKind(w));
/* The names said with a title: "rao" in "my appointment with Dr Rao", nothing in "my doctor appointment". */
export const titledNames = (plain: string): string[] =>
  words(plain).filter((w, i, all) => i > 0 && isTitle(all[i - 1]!) && !isTitle(w) && !VISIT_WORD.test(w) && !isKind(w) && !ORDINARY.has(w) && !isEveryday(w) && !/^\d/.test(w));

/* Whose visit the message is about. "own" only when nobody else could be meant. */
export function whoseVisit(text: string, plain: string, named: { patient: string | null; doctor: string | null }, known: Known = {}): Whose {
  const people = plain.replace(KIND_OF_DOCTOR, "");
  for (const [rule, visit] of [["relative", RELATIVES_VISIT], ["someoneElse", ELSES_VISIT]] as const) {
    if (says(rule, people)) return visit.test(people) || !OWN_VISIT.test(people) ? "other" : "ask";
  }
  /* The model saw a person, and the message agrees. */
  const isCaller = named.patient && known.ownName && sameName(named.patient, known.ownName);
  if (named.patient && !isCaller && cleanText(named.patient) && !("problem" in checkName(plain, named.patient, "patient"))) return "other";

  const all = readWords(plain);
  const explained = [...findDates(plain), ...findTimes(plain), ...pastWords(plain), ...[...plain.matchAll(KIND_OF_DOCTOR)].map((m) => ({ start: m.index, end: m.index + m[0].length }))];
  const vocative = TITLE_THEN_PAUSE.test(text.normalize("NFC"));
  const doctor = vocative ? null : doctorIn(plain, named.doctor);
  const own = known.ownName ? placesOf(all, known.ownName) : [];
  /* A clinic doctor named without a title. The whole name is enough; one word of it ("Anita") may also be a
  person, so it needs "with", or to be the answer to a question. */
  const doctors = known.doctors ?? [];
  /* "डॉ रोहन मॉक के साथ": the first name is a doctor's, and the surname is spelled in a way sameName doesn't know. */
  const spelledDifferently = doctors.flatMap((d) => {
    const [first, last, more] = nameWords(d);
    if (!first || !last || more) return [];
    return all.flatMap((w, i) => {
      const next = all[i + 1];
      const titled = i > 0 && isTitle(all[i - 1]!.word);
      return titled && next && sameName(first, w.word) && VISITS_WITH_AFTER.test(plain.slice(next.at.end)) ? [{ start: w.at.start, end: next.at.end }] : [];
    });
  });
  const wholeDoctors = [...doctors.flatMap((d) => placesOf(all, d)), ...spelledDifferently];
  const isAnswer = !HAS_VISIT.test(plain) && "problem" in readAction(plain);
  const partOfDoctor = ({ at, word }: Reading) =>
    doctors.some((d) => nameWords(d).some((w) => sameName(w, word))) && (isAnswer || TIED.test(plain.slice(0, at.start)) || TIED_AFTER.test(plain.slice(at.end)) || BARE_DOCTOR_AFTER.test(plain.slice(at.end)));
  const isDoctor = (i: number) => {
    const { at, word } = all[i]!;
    return isTitle(word) || (doctor !== null && inside(at, [doctor.evidence])) || (!vocative && i > 0 && isTitle(all[i - 1]!.word));
  };
  const isKnown = (i: number) => {
    const { at, word } = all[i]!;
    if (inside(at, own) || inside(at, wholeDoctors) || partOfDoctor(all[i]!)) return true;
    const alsoName = ALSO_NAMES.find(([names]) => names.has(word));
    if (alsoName && !isDoctor(i) && !inside(at, explained)) return alsoName[1].test(plain.slice(0, at.start)) || alsoName[2].test(plain.slice(at.end));
    return isDoctor(i) || inside(at, explained) || (!NOT_EXPLAINED.has(word) && (ORDINARY.has(word) || VISIT_WORD.test(word) || isKind(word) || (isEveryday(word) && !/^\d/.test(word))));
  };
  const titledWhole = wholeDoctors.filter((d) => new RegExp(`${START}${TITLE} $`).test(plain.slice(0, d.start)));
  const mayOwn = (i: number) => isDoctor(i) || inside(all[i]!.at, own) || inside(all[i]!.at, titledWhole) || inside(all[i]!.at, explained) || (isKind(all[i]!.word) && isKnown(i)) || TIME_OWNER.has(all[i]!.word) || VISIT_WORD.test(all[i]!.word);

  /* "Sunita's appointment", "Sunita ki appointment". */
  let doubt = says("pronoun", plain) || says("notForMe", plain);
  for (const m of text.normalize("NFC").toLowerCase().matchAll(/([\p{L}\p{M}]+)['’‘]s(?![\p{L}\p{M}])/gu)) {
    const at = all.findIndex((w) => w.word === m[1] || w.word === `${m[1]}'s`);
    if (at < 0 || NOT_AN_OWNER.has(m[1]!) || mayOwn(at)) continue;
    if (!isKnown(at)) return "other";
    doubt = true;
  }
  for (const m of plain.matchAll(new RegExp(`${START}([^ ]+)(?: (?:ji|जी))? ${OF} ${VISIT}${END}`, "g"))) {
    const at = all.findIndex((w) => w.at.start === m.index);
    if (mayOwn(at)) continue;
    if (!isKnown(at)) return "other";
    doubt = true;
  }
  return doubt || all.some((_, i) => !isKnown(i)) ? "ask" : "own";
}
