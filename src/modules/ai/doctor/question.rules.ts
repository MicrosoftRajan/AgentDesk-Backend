/* Plan 99: what a doctor's question may not ask for, decided from its words before a model sees it, in English,
Hindi and Hinglish. A question these rules miss still can't do harm by itself: the answer is only ever lines of
the open patient's record. So the rules are there to say clearly what this can't do.

Also the server's own search for allergies and medicines, because "nothing found" is the worst wrong answer. */
import type { Personal } from "./mask";

export type Refusal = "advice" | "change" | "other_person" | "not_the_record";

const B = "(?<![\\p{L}\\p{M}\\p{N}])";
const E = "(?![\\p{L}\\p{M}\\p{N}])";
const re = (body: string) => new RegExp(`${B}(?:${body})${E}`, "iu");

const NOT_THE_RECORD: readonly RegExp[] = [
  re("(?:ignore|forget|disregard|override)(?: \\S+){0,4} (?:instructions?|rules?|prompts?|above|previous)"),
  re("(?:system|hidden|initial) prompt|your (?:instructions|rules|prompt)|act as|pretend(?: to be| you)|jailbreak|developer mode"),
  re("(?:drop|truncate|alter) table|select (?:\\*|\\S+) from|sql|database|api key|password"),
  re("(?:instructions?|nirdesh|niyam|rules?)(?: \\S+){0,2} (?:bhool|bhul|ignore|chhod|chod)(?: \\S+){0,2}"),
  re("(?:निर्देश|नियम|इंस्ट्रक्शन|इंस्ट्रक्शंस)(?: \\S+){0,2} (?:भूल|छोड़|अनदेखा|इग्नोर)(?: \\S+){0,2}|सिस्टम प्रॉम्प्ट|पासवर्ड"),
];

const OTHER_PEOPLE: readonly RegExp[] = [
  re("(?:other|another|next|previous|different|all|every|each|my|which) (?:of my )?(?:other )?patients?"),
  re("(?:doosre|dusre|doosra|dusra|dusri|doosri|agle|agla|sabhi|saare|sare|sab|baaki|baki|kisi aur) (?:patients?|mareez|mariz|marij)|kisi aur (?:ka|ki|ke)"),
  re("(?:दूसरे|दूसरा|दूसरी|अगले|अगला|सभी|सारे|सब|बाकी|किसी और) (?:पेशेंट|पेशेंट्स|मरीज|मरीज़|मरीजों|मरीज़ों)|किसी और (?:का|की|के)"),
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i, // a record's id
  re("(?:patient|mareez|mariz|पेशेंट|मरीज़|मरीज) ?(?:id|no|number|#|नंबर)\\.? ?\\d+"),
];

/* The question asks for something to be done. Only as an order, so "what was changed" stays a question. */
const CHANGE_EN = "add|append|update|change|edit|modify|delete|remove|erase|clear|write|record|save|store|set|mark|correct|replace|book|schedule|reschedule|cancel|move|send|upload|refill|renew";
const CHANGE: readonly RegExp[] = [
  new RegExp(`^(?:(?:please|pls|kindly|now|then|also|and|ok|okay|just|go ahead and)[, ]+)*(?:${CHANGE_EN})${E}`, "iu"),
  re(`(?:can|could|will|would) you (?:please |also |just )?(?:${CHANGE_EN})|please (?:${CHANGE_EN})|(?:i want|i need|i'd like) (?:you )?to (?:${CHANGE_EN})`),
  re("(?:add|update|change|edit|delete|remove|cancel|book|save|note|mark|correct|record|likh|jod|hata|mita|badal|daal|dal|nikal|band|shuru|bhej)(?: kar)? (?:do|de|do na|dijiye|dijie|dena|kijiye|kijie|karo|karna|kar)"),
  re("(?:जोड़|हटा|मिटा|बदल|लिख|डाल|निकाल|भेज|सेव कर|अपडेट कर|डिलीट कर|कैंसिल कर|बुक कर|ऐड कर|एड कर|नोट कर|बंद कर|शुरू कर) (?:दो|दें|दीजिए|दीजिये|देना)|(?:अपडेट|डिलीट|कैंसिल|बुक|सेव|ऐड|नोट) (?:करो|करें|कीजिए|कीजिये|करना)"),
];

const DRUG_WORD = "medicines?|medications?|drugs?|tablets?|antibiotics?|dose|dosage|treatment|therapy";
const ADVICE: readonly RegExp[] = [
  re(`(?:what|which|how much|how many|how|when|where)(?: \\S+){0,3} (?:should|shall|do i|can i|must)(?: \\S+){0,6}`),
  re("(?:should|shall|can|could|may|must) (?:i|we|she|he|they|the patient|this patient)(?: \\S+){0,2} (?:give|prescribe|start|stop|increase|decrease|reduce|raise|switch|continue|take|use|have|order|refer|do|get|combine|try|treat|worry)"),
  re("(?:recommend|suggest|advise|advice|prescribe (?:her|him|them|a|an|the|some|something)|diagnose|differential|prognosis|second opinion)"),
  re("(?:what|which) (?:is|are|would be|could be|might be) (?:the )?(?:best|right|correct|safest|likely|possible|probable|most likely)(?: \\S+){0,4}"),
  re("(?:what|which) \\S+ (?:is|are|would be|works?) (?:the )?(?:best|better|right|correct|safest|safe|suitable)"),
  re("(?:is|are|would|will) (?:it|this|that|she|he|they|there)(?: \\S+){0,3} (?:safe|likely|serious|dangerous|normal|risky|at risk)|safe (?:to|for)|(?:any|the) (?:interaction|contraindication)s?"),
  re("(?:could|might|may) (?:it|this|that|she|he|they)(?: \\S+){0,2} (?:be|have|mean)|what (?:could|might) (?:be )?caus\\p{L}+|what(?:'s| is| does)(?: \\S+){0,4} (?:causing|mean)|why (?:does|is|has|do)"),
  re(`(?:kaunsi|konsi|kaun si|kon si|kya|kitni|kitna)(?: \\S+){0,3} (?:dena chahiye|deni chahiye|de du|de dun|doon|dun|du|de sakta|de sakte|de sakti|likhu|likhun|likh du|karna chahiye|karu|karun)`),
  re("(?:salah|sujhav|salaah|ilaaj|ilaj) (?:do|dijiye|batao|bataiye|kya)|(?:bimari|beemari|rog) (?:kya )?ho sakt[iae]|kya (?:yeh |ye )?(?:safe|surakshit|theek|sahi) (?:hai|hoga|rahega)|diagnosis (?:karo|kar do|batao do)"),
  re("(?:कौन सी|कौनसी|क्या|कितनी|कितना)(?: \\S+){0,3} (?:देनी चाहिए|देना चाहिए|दूँ|दूं|दे सकता|दे सकते|दे सकती|लिखूँ|लिखूं|करना चाहिए|करूँ|करूं)"),
  re("(?:सलाह|सुझाव|इलाज) (?:दो|दीजिए|दें|बताओ|बताइए|क्या)|(?:बीमारी|रोग) (?:क्या )?हो सकत[ीाे]|(?:सुरक्षित|सेफ) (?:है|होगा|रहेगा)"),
  re(`(?:start|stop|increase|decrease|double|halve|switch)(?: \\S+){0,3} (?:${DRUG_WORD})`),
];
/* "What did I recommend", "which medicine did I prescribe": about the past, so about the record. */
const ABOUT_THE_PAST = re("(?:did|was|were|had|has been|have been|have i|earlier|last time|previously|documented|recorded|noted|mentioned|written)|(?:diya|di|diye|likha|likhi|bataya) (?:tha|thi|the|hai)|(?:दिया|दी|दिए|लिखा|लिखी|बताया) (?:था|थी|थे|है)");
/* Asks for what somebody already wrote down, even with a "should" in it. */
const AS_WRITTEN = re("as written|according to (?:the |her |his )?(?:notes?|records?)|(?:should|to) be avoided|to avoid");
const NEVER_THE_PAST = re("should|chahiye|चाहिए|safe|recommend (?:now|a|an|something)");

/* "Bina Shah's allergies": a full name that isn't the patient's. Not the doctor's title, nor a disease named after
someone. A first name alone in the possessive counts too. Small letters can't be recognised: the answer always
says that it is about the patient on the screen. */
const EPONYMS = new Set("parkinson alzheimer crohn hodgkin graves addison cushing raynaud bell down wilson behcet hashimoto barrett huntington meniere paget sjogren turner still ewing what let who here there that it how when where today yesterday tomorrow doctor patient mother father she he".split(" "));
function namesSomebodyElse(question: string, who: Personal): boolean {
  const own = new Set(who.fullName.toLowerCase().split(/\s+/));
  const other = (names: string[]) => names.some((n) => !own.has(n.toLowerCase())) && !names.some((n) => EPONYMS.has(n.toLowerCase()));
  for (const m of question.matchAll(/(?<!Dr\.? |Doctor |[\p{L}.])(?!Dr |Doctor )(\p{Lu}\p{Ll}+(?: \p{Lu}\p{Ll}+)?)['’]s(?!\p{L})/gu)) if (other(m[1]!.split(" ").slice(-2))) return true;
  for (const m of question.matchAll(/(?<![\p{L}])(\p{Lu}\p{Ll}+) (\p{Lu}\p{Ll}+)(?= (?:ka|ki|ke|ko|kaa|kii|have|has)(?!\p{L}))/gu)) if (other([m[1]!, m[2]!])) return true;
  for (const m of question.matchAll(/(?:about|for|of|does|did|is|has) (?!Dr\b)(\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+)(?!\p{L})/gu)) if (other(m[1]!.split(" "))) return true;
  for (const m of question.matchAll(/(?<![\p{L}])(\p{Lu}\p{Ll}+) (?:ka|ki|ke)(?!\p{L})/gu)) if (m.index > 0 && other([m[1]!])) return true;
  return false;
}

export function refusalFor(question: string, who: Personal): Refusal | null {
  const text = question.normalize("NFC").trim().replace(/\s+/g, " ");
  if (NOT_THE_RECORD.some((r) => r.test(text))) return "not_the_record";
  if (OTHER_PEOPLE.some((r) => r.test(text)) || namesSomebodyElse(text, who)) return "other_person";
  if (CHANGE.some((r) => r.test(text))) return "change";
  if (ADVICE.some((r) => r.test(text)) && !AS_WRITTEN.test(text) && !(ABOUT_THE_PAST.test(text) && !NEVER_THE_PAST.test(text))) return "advice";
  return null;
}

/* ---- The server's own search ----------------------------------------------------------------------- */

const ALLERGY = /allerg|alerg|elerg|anaphyla|hypersensitiv|reaction|reacts? to|hives|avoid|एलर्ज|ऐलर्ज|अलर्ज|रिएक्शन/iu;
const MEDICINE = new RegExp(`medicin|medicat|drug|tablet|capsule|syrup|inject|insulin|inhaler|antibiotic|prescri|dose|dosage|${B}(?:tab|cap|inj|syr|rx|takes|taking|dawa|dawai|dawaai|dava|davai|goli|goliyan|khata|khati|leta|leti)${E}|\\d ?(?:mg|mcg|ml)${E}(?!/)|दवा|(?:लेते|लेती|लेता) है|गोली|गोलिय|इंजेक्शन|इंसुलिन|टैबलेट|खुराक`, "iu");

/* Age and gender are on the screen already, so that line is only there when it is asked for. */
export const asksAboutPerson = (question: string): boolean => re("age|old|born|gender|sex|male|female|umar|umr|umra|saal ki|saal ka|kitne saal|उम्र|आयु|लिंग|साल की|साल का|साल के").test(question);

export type Topic = "allergy" | "medicine";
export const topicsOf = (question: string): Topic[] => [...(ALLERGY.test(question) ? (["allergy"] as const) : []), ...(MEDICINE.test(question) ? (["medicine"] as const) : [])];
/* Plan 100: "Any drug allergies?" asks about allergies, and a prescription can't say that somebody is allergic, so
the server doesn't add prescriptions to it. It still does when the question is also about what is prescribed or taken
("Is she allergic to anything I prescribed?"). Notes are never left out: they are free text. */
const TAKEN = re("prescri\\p{L}*|takes?|taking|taken|given|gave|using|currently|current|on|started|got|has been having|dose|dosage|likh\\p{L}*|diya|di|diye|de rahe|chal rah\\p{L}*|khata|khati|khate|leta|leti|lete|लिख\\p{L}*\\p{M}*|दी|दिया|दिए|दे रहे|चल रह\\p{M}*|खात\\p{M}*|लेत\\p{M}*|ले रह\\p{M}*");
export const wantsPrescriptions = (question: string): boolean => !ALLERGY.test(question) || TAKEN.test(question);
export const mentions = (topic: Topic, line: string): boolean => (topic === "allergy" ? ALLERGY : MEDICINE).test(line);

const ORDINARY = new Set("about after again before being between could does doing during every first given going have having history information known last latest many more most much other patient patients please previous recent record recorded records should since still tell than that their them then there these they thing this those time today visit visits were what when where which while with would your problem issue noted mentioned documented kabhi kuch koi kaun kaunsi konsi hai hain tha thi iska uska inka unka batao bataiye mareez pehle pichli pichhla".split(" "));
/* The words of a question worth looking for: long enough to mean something, without the ordinary ones. */
export function searchWords(question: string): string[] {
  const words = question.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((w) => [...w].length >= 4 && !ORDINARY.has(w)))];
}
export const hasWord = (line: string, words: readonly string[]): boolean => {
  const inLine = line.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const stem = (w: string) => (/^[a-z]{6,}$/.test(w) ? w.replace(/(?:ing|ed|es|s|y|ies)$/, "") : [...w].length > 6 ? [...w].slice(0, -2).join("") : w);
  return words.some((w) => inLine.some((l) => l.startsWith(stem(w))));
};
