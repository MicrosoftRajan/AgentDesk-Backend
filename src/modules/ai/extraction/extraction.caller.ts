/* Plans 92 to 94 and 97: is the name the model picked really the patient? Pure; logs nothing.

It looks at one picked name and answers "yes, the patient" or "ask". It never picks another name.
Plan 92 listed the ways somebody can be only the caller, and there was always one more ("at the request
of ..."). Plan 93 asked for proof instead, but then ignored the rest of the sentence ("Pallavi ki visit cancel karo,
surname dhyan mein nahi aa raha"). Plan 94 wants both: every other word is one we know, and either
  1. the visit is named as theirs ("Arun's visit", "Arun ki Monday wali visit"), or
  2. they are the one being booked or moved ("book Arun", "a visit for Arun", "Arun ko ... book karo"), or
  3. nobody else is mentioned, and it is "his visit" or they "want" or "need" one.
Without that it is "unconfirmed": probably this person, so the assistant may offer them to tap.
Nobody is taken when the speaker is unsure who it is, or when two people have such proof.
So a word missing from these lists costs a question, never a wrong patient. */
import { findDates, findTimes, nfc, type Span } from "../assistant.normalize";

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(" ").map(nfc));

const VISIT = setOf("visit visits appointment appointments booking checkup apointment appointmnt apointmnt appt अपोइंटमेंट अपॉइंटमेंट अपॉइन्टमेंट अपॉइंटमेन्ट विज़िट विजिट बुकिंग");
const OF = setOf("ki ka ke की का के");
const OWNS = setOf("ki ka की का");
const WITH = setOf("saath sath साथ");
const ALSO = setOf("bhi hi भी ही");
const OR = setOf("or ya या");
const POLITE = setOf("ji sahab जी साहब");
/* Between a name and its visit: "Arun ki [purani] Monday [wali] visit". */
const BETWEEN = setOf("wali wala wale वाली वाला वाले next upcoming old new agli agla purani purana nayi अगली पुरानी नई saath sath साथ with on at ko को se से follow-up followup urgent");
const VERB_BEFORE = setOf("push resched reserve schedule cancel book move reschedule shift postpone prepone remove");
const TO = setOf("ko को");
const TELL = setOf("bolo bol bata batao batana inform call phone message msg kaho kehna bulao बोलो बोल बता बताओ बताना कॉल फोन फ़ोन मैसेज कहो कहना inform");

/* About when, and never a name (so not Das, Sham, April or June; the date and time readers know those). */
const WHEN_WORDS = setOf(
  "usual available same thoda aage usi उसी थोड़ा आगे today tomorrow tmrw tonight day days week weeks month end morning afternoon evening night noon am pm o'clock half quarter past before after between by until till any anytime earliest free time slot slots around about approximately onwards onward except " +
    "bad aas aaspaas lagbhag kareeb karib aaj kal parso parson subah savere dopahar shaam raat din hafte hafta mahine mahina agle agla agli pichle baad pehle pahle phle tak beech kabhi jab bhi samay waqt baje bajkar saadhe sadhe sava paune dedh dhai adhai " +
    "ek do teen char chaar paanch panch chhe cheh saat aath nau gyarah barah one two three four five six seven eight nine ten eleven twelve " +
    "january february march july august september october november december paas pass krdo krdijiye " +
    "आस आसपास लगभग करीब क़रीब आज कल परसों सुबह सवेरे दोपहर शाम रात दिन हफ्ते हफ़्ते हफ्ता महीने महीना अगले अगला अगली पिछले बाद पहले तक बीच कभी जब भी समय वक्त बजे बजकर साढ़े सवा पौने डेढ़ ढाई एक दो तीन चार पाँच पांच छह छः सात आठ नौ दस ग्यारह बारह " +
    "जनवरी फरवरी मार्च जुलाई अगस्त सितंबर अक्टूबर नवंबर दिसंबर पास स्लॉट टाइम",
);
const THEIR = setOf("his her their my uski uska uske unki unka unke apni apna apne iski iska iske inki inka inke meri mera mere उसकी उसका उसके उनकी उनका उनके अपनी अपना अपने इसकी इसका इसके इनकी इनका इनके मेरी मेरा मेरे");
const THEM = setOf("him her them me");
const THEM_HINDI = setOf("usko unko isko inko use unhe unhein mujhe उसको उनको इसको इनको उसे उन्हें मुझे");

/* Said right after a name: "Meera [called]", "Meera [ne] bataya", "Meera [ka phone] aaya". "ne" alone is
enough: whoever did or said something in the sentence isn't yet the person the visit is for. */
const CALLER_AFTER = new RegExp(
  "^ (?:(?:ji|जी) )?(?:(?:has|had|have|is|was|just|also|again|already|from [^ ]+|herself|himself) ){0,2}" +
    "(?:would like|insists|insisting|at the (?:counter|desk)|said|says|saying|told|tells|telling|called|calls|calling|rang|rings|ringing|phoned|phoning|asked|asks|asking|informed|informs|mentioned|mentions|reported|messaged|texted|emailed|wrote|requested|requests|requesting|confirmed|explained|insisted|suggested|reminded|" +
    "wants|want|wanted|wishes|on the (?:phone|line)|here|speaking|" +
    `${nfc("ne|ने")}|` +
    `(?:${nfc("ki|ka|ke|की|का|के")}) (?:phone|call|message|msg|sms|whatsapp|mail|email|request|kehna|kahna|kehne|kahne|anusaar|anusar|mutabik|hisaab|according|bataye|taraf|through|behalf|${nfc("फोन|फ़ोन|कॉल|मैसेज|संदेश|कहना|कहने|अनुसार|मुताबिक|हिसाब|बताए|तरफ|तरफ़")})|` +
    `(?:keh|kah|bol|bata|pooch|puch|maang|chah|${nfc("कह|बोल|बता|पूछ|माँग|मांग|चाह")}) (?:rahi|raha|rahe|kar|${nfc("रही|रहा|रहे|कर")})|` +
    `(?:chahti|chahta|chahte|kehti|kehta|kehte|bolti|bolta|bolte|${nfc("चाहती|चाहता|चाहते|कहती|कहता|कहते|बोलती|बोलता|बोलते")})|` +
    `(?:se|${nfc("से")}) (?:abhi )?(?:baat|pata|message|call|${nfc("बात|पता")}))(?= |$)`,
);
const WANTS_AFTER = /^ (?:(?:ji) )?(?:wants|want|wanted|wishes|needs|need|would like)(?= |$)/;
const CALLER_BEFORE = new RegExp(
  "(?:^| )(?:(?:message|msg|call|phone|request|note|word|email|text|sms|news|heard) from|as per|according to|per|via|through|(?:spoke|speaking|talked|talking|spoken) (?:to|with)|(?:told|asked|informed|requested|called|reported) by|this is|i'm|i am|it's|" +
    `main|mai|${nfc("मैं")})(?: (?:mr|mrs|ms))? $`,
);

const UNSURE = new RegExp(
  "(?:^| )(?:not (?:\\w+ )?(?:sure|certain|clear)|unsure|don't (?:\\w+ )?(?:know|remember|recall)|dont know|do not (?:know|remember)|no idea|can't (?:remember|recall|say|tell)|cannot (?:remember|recall|say|tell)|forgot|forgotten|confused|" +
    `(?:pata|yaad|sure|pakka|confirm|clear|maloom|malum|${nfc("पता|याद|पक्का|मालूम")}) (?:hi )?(?:nahi|nahin|nhi|${nfc("नहीं|नही")})|` +
    `(?:nahi|nahin|nhi|${nfc("नहीं|नही")}) (?:pata|yaad|sure|maloom|${nfc("पता|याद|मालूम")})|(?:bhool|${nfc("भूल")}) (?:gaya|gayi|gaye|${nfc("गया|गयी|गई|गए")}))(?= |$)`,
  "g",
);
const MAYBE = new RegExp(`(?:^| )(?:maybe|may be|perhaps|possibly|probably|i think|i guess|i believe|shayad|${nfc("शायद")})(?= |$)`, "g");
const WHICH = setOf("which who whose whom kaun kaunsa kaunsi konsa konsi kon kis kiski kiska kiske कौन कौनसा कौनसी किस किसकी किसका किसके");
/* "or whatever his name was", "do Geeta hain", "the other Arun" */
const WHATEVER = new RegExp(`(?:^| )(?:whatever|whoever|whichever|someone|somebody|(?:jo|${nfc("जो")}) (?:bhi|${nfc("भी")}))(?= |$)`);
const SECOND_ONE = new RegExp(`(?:^| )(?:one of|one of the|another|other|dusra|dusri|dusre|doosra|doosri|doosre|${nfc("दूसरा|दूसरी|दूसरे")}) $`);
/* "[Take] Arun [off the list]", "[bring] Arun [forward]", "[put] Arun [down]", "[give] Arun [a slot]" (plan 97) */
const AROUND: ReadonlyArray<readonly [string, RegExp]> = [
  ["take", /^ off the (?:list|schedule|calendar) for /],
  ["bring", /^ forward to /],
  ["put", /^ (?:down|in) (?:then|with|for)(?= |$)/],
  ["get", /^ in (?:with|for|on) /],
  ["give", /^ (?:an?|another) (?:slot|appointment|visit|booking) /],
];
/* "The visit [Arun] has on Tuesday"; "[Arun] needs to be put down for Dr Rao" */
const HAS_IT_AFTER = /^ has (?:on|at|with) /;
const PUT_DOWN_AFTER = /^ (?:needs|wants|has) to be (?:put|pencill?ed) (?:down|in) (?:for|with) (?:dr|doctor) /;
const CORRECTING = new RegExp("(?:^| )(?:no sorry|sorry no|no|sorry|i mean|matlab) $");
const TWO_BEFORE = new RegExp(`(?:^| )(?:2|two|do|${nfc("दो")}) $`);
const ARE_AFTER = new RegExp(`^ (?:hain|hai|${nfc("हैं|है")})(?= |$)`);
const NAME_WORD = setOf("name names naam patient नाम पेशेंट मरीज मरीज़");
/* "Which doctor", "kaun sa din": not about the patient. */
const NOT_A_PERSON = setOf("doctor dr doc day date time slot din samay tareekh waqt baje डॉक्टर डॉ दिन समय तारीख वक्त बजे");
const SMALL = setOf("it it's its it'd was is the a that this he she sa si se wali wala patient for of about if whether hai ye yeh wo woh सा सी से है ये यह वो वह");

/* Never a name, but left unknown on purpose: such a word can say the person isn't the patient ("Vikas ki
salah par", "Neha ke badle"), so it has to lead to a question. */
const NEVER_A_NAME = setOf(
  "chhoti chhota chhote choti chota badi bada bade lambi lamba senior junior tall short elder छोटी छोटा बड़ी बड़ा लंबी लंबा bolne kehne kahne puchne poochne badle bajay bajaye jagah salah salaah suggestion advice request anurodh behalf instructions instruction orders name naam other another dusra dusri dusre doosra doosri doosre older younger one same someone somebody whatever whoever " +
    "बदले बजाय जगह सलाह अनुरोध निर्देश आदेश नाम दूसरा दूसरी दूसरे",
);
/* Ordinary words that aren't a second person. Never put a word here that is also a name (Asha, Khushi), or
one that says how somebody is connected to the visit: that belongs in NEVER_A_NAME. */
const EVERYDAY = setOf(
  "chutti छुट्टी leave holiday push resched mean bring drop take give reserve off back forward opening text counter say insisting insist list schedule calendar show view trouble bill tell umm um uh yeah yes ok okay hey u ur thx sometime weekend said says saying told tells called calls calling rang rings phoned asked asks asking informed mentioned reported messaged texted emailed wrote requested requests confirmed explained wants want wanted wishes would like needs need has have had having been be am are was were will won't would do does did done didn't doesn't don't didnt cant can't cannot could couldn't isn't aren't wasn't should " +
    "that this there here then than as so because since due but if when while after before again also too only now today morning afternoon evening night early late later soon already yet still " +
    "come coming came go going gone went arrive arriving make making made see seeing attend keep get got take taking be able unable not sorry thanks thank hello hi good urgent urgently emergency work office town travelling traveling travel busy unwell ill sick fever cold cough pain better fine well health hospitalised hospitalized out away home family reason personal some something " +
    "put down list seat office stuck cancil kaisil केंसल cancel cancelled canceled cancelling cancellation book booked moved moving move reschedule rescheduled shift shifted postpone postponed prepone change changed new old next upcoming previous last week month instead his her him them their he she they himself herself my me i i'm we us our your you message msg call phone line request note word from per via through by according spoke spoken speaking talked talking heard news about just front desk reception receptionist staff " +
    "bola boli bole bataya batayi batai bataye kaha kahi kahe keh kah bol bata pooch poocha puch puchha kehna kahna kehne kahne kehti kehta bolti bolta chahti chahta chahte chahiye rahi raha rahe tha thi the hai hain hoon hun ho hua hui huye gaya gayi gaye aaya aayi aaye aana aa aayega aayegi aayenge aega aegi payega payegi paayega paayegi paunga sakta sakti sakte sakega sakegi kiya kiye ki ka ke karke karwana karwane karni karne karna karwa kar karo " +
    "ja jaa jana jane jayega jayegi le de rehna rehne hone hona hoga hogi raho kuch ab yahan wahan ghar aur wo woh vo ve ye yeh jo ki uski uska uske usko unki unka unke unko apni apna apne khud use unhe isliye islye kyunki kyonki lekin par magar aur phir fir abhi aaj kal parso subah shaam dopahar raat beemar bimar bukhar tabiyat tabyat kharab theek thik kaam bahar shehar gaon busy zaroori jaroori der jaldi nahi nahin nhi mat na baat hui taraf anusaar mutabik hisaab " +
    "bana hata badal badalna daal rakh laga lag dijiye dijiyega kijiye kijiyega dena lena le lo milna dikhana humne maine unhone usne " +
    "बोला बोली बोले बताया बताई बताए कहा कही कहे कह बोल बता पूछ पूछा कहना कहने कहती कहता बोलती बोलता चाहती चाहता चाहते चाहिए रही रहा रहे था थी थे है हैं हूँ हूं हो हुआ हुई हुए गया गयी गई गए आया आई आयी आए आये आना आ आएगा आएगी आएंगे आयेगा आयेगी पाएगा पाएगी पायेगा पायेगी पाएंगे सकता सकती सकते सकेगा सकेगी किया किए करके करवाना करवाने करनी करने करना करवा कर करो करें कि " +
    "जा जाना जाने जाएगा जाएगी ले दे रहना रहने होने होना होगा होगी कुछ अब यहाँ वहाँ घर वह वो वे यह ये जो उसकी उसका उसके उसको उनकी उनका उनके उनको अपनी अपना अपने खुद उसे उन्हें इसलिए क्योंकि लेकिन पर मगर और फिर अभी आज कल परसों सुबह शाम दोपहर रात बीमार बुखार तबीयत तबियत ख़राब खराब ठीक काम बाहर शहर गाँव गांव ज़रूरी जरूरी देर जल्दी नहीं नही मत ना बात हुई तरफ अनुसार मुताबिक हिसाब " +
    "बना हटा बदल बदलना डाल रख लगा दीजिए दीजिएगा दें देना दो लेना ले लो मिलना दिखाना हमने मैंने उन्होंने उसने फोन फ़ोन कॉल मैसेज संदेश तुरंत plz pls",
);

/* "at [Vikas]'s request", "Vikas ki salah par", "Neha ke badle": what somebody else has to do with it. Next to
such a word it is clear that they aren't the patient. */
const PART_PLAYED = setOf(
  "bolne kehne kahne puchne poochne badle bajay bajaye salah salaah suggestion advice request anurodh behalf instructions instruction orders बोलने कहने पूछने बदले बजाय सलाह अनुरोध निर्देश आदेश",
);
const ARRANGED = setOf("made booked arranged scheduled requested suggested");
const LEFT_ALONE = setOf("rehne rahne chhodo chodo chhod रहने छोड़ो छोड़");
const NEXT_TO_AFTER = new RegExp(`^ (?:(?:ji|${nfc("जी")}) )?(?:(?:ki|ke|${nfc("की|के")}) (?:visit|appointment|booking|${nfc("विज़िट|विजिट|अपॉइंटमेंट")}) )?(?:ke|se|${nfc("के|से")}) (?:theek |just |${nfc("ठीक")} )?(?:baad|bad|pehle|pahle|phle|aage|peeche|${nfc("बाद|पहले|आगे|पीछे")})(?= |$)`);
/* "Priya wali nahi, ...", "Priya ka visit nahi hai" */
const NOT_THIS_ONE = new RegExp(`^ (?:(?:wali|wala|${nfc("वाली|वाला")}) (?:nahi|nahin|nhi|not|${nfc("नहीं|नही")})|(?:ki|ka|${nfc("की|का")}) (?:visit|appointment|${nfc("विज़िट|विजिट|अपॉइंटमेंट")}) (?:nahi|nahin|nhi|${nfc("नहीं|नही")}) (?:hai|${nfc("है")}))(?= |$)`);
const NEXT_TO_BEFORE = /(?:^| )(?:after|before|except|besides|following|than)(?: (?:mr|mrs|ms))? $/;
const HESITATION = setOf("umm um uh");
/* Said about the visit between "Arun ko" and "book karo". */
const ALONG_THE_WAY = setOf("nahi nahin nhi sorry milna dikhana jaldi hai ho jab bhi है हो जब भी नहीं नही मिलना दिखाना जल्दी");

/* What can follow "book Arun ...": anything else ("book, Vikas suggested ...") is no proof. */
const AFTER_BOOKED = setOf("back forward sorry thanks thank with to on at for from in into and please pls plz ko को के ke ka ki की का appointment appointments visit booking slot");
/* "book Neha's daughter Kavya": Kavya is still the one being booked. */
const RELATIVE_BEFORE_NAME = setOf("son daughter wife husband mother father brother sister child kid");
const NOT_A_VISIT_FOR = setOf("message msg call phone note request word news email");
const FOR_HINDI = setOf("liye lie लिए लिये");
const BOOK_WORD = setOf("बूक book booking shift move reschedule schedule postpone prepone cancel appointment visit slot बुक बुकिंग शिफ्ट अपॉइंटमेंट विज़िट विजिट कैंसिल रद्द");

/* "said", "beemar": easily picked by mistake, and never a patient. */
export const isEveryday = (word: string) => EVERYDAY.has(word) || WHEN_WORDS.has(word) || NEVER_A_NAME.has(word);

type Problem = "wrong_role" | "ambiguous" | "unconfirmed";

/* places: where the picked name is said. known: whether a word can't be a person's name (extraction.evidence). */
export function patientPlaces<P extends Span>(plain: string, places: readonly P[], known: (word: string) => boolean, isTitle: (word: string) => boolean, isRelative: (word: string) => boolean, isRejected: (at: Span) => boolean): P[] | Problem {
  const words = plain.split(" ");
  const starts: number[] = [];
  words.reduce((at, w) => (starts.push(at), at + w.length + 1), 0);
  const whens = [...findDates(plain), ...findTimes(plain)];
  const isWhen = (i: number) => whens.some((w) => starts[i]! < w.end && w.start < starts[i]! + words[i]!.length);
  const range = (p: Span): [number, number] => [starts.indexOf(p.start), starts.findIndex((s, i) => s + words[i]!.length === p.end)];
  const inPlace = (i: number) => places.some((p) => starts[i]! >= p.start && starts[i]! < p.end);
  /* "some other day", "another time" (plan 100) */
  const isOtherDay = (i: number) => /^(?:other|another)$/.test(words[i] ?? "") && /^(?:day|date|time|slot)$/.test(words[i + 1] ?? "");
  /* Could be somebody's name. A name after "Dr" is the doctor's. */
  const isPerson = (i: number): boolean => {
    const w = words[i];
    if (isOtherDay(i)) return false;
    return w !== undefined && (inPlace(i) || (!known(w) && !EVERYDAY.has(w) && !VISIT.has(w) && !BETWEEN.has(w) && !VERB_BEFORE.has(w) && !WHICH.has(w) && !isTitle(w) && !(i > 0 && isTitle(words[i - 1]!)) && !WHEN_WORDS.has(w) && !isWhen(i)));
  };
  /* "Arun [ki Monday wali] visit", and without the word: "Arun ki cancel karo" */
  const hasVisitAfter = (i: number): boolean => {
    let j = i + 1;
    /* "Vikas ke saath visit" is a visit with Vikas */
    if (OF.has(words[j] ?? "") && WITH.has(words[j + 1] ?? "")) return false;
    const owns = OWNS.has(words[j] ?? "");
    while (j < words.length && j - i <= 14) {
      const w = words[j]!;
      if (VISIT.has(w) || (owns && BOOK_WORD.has(w) && !NOT_A_VISIT_FOR.has(words[j + 1] ?? ""))) return true;
      if (isTitle(w)) j += 2;
      else if (OF.has(w) || POLITE.has(w) || BETWEEN.has(w) || WHEN_WORDS.has(w) || ALSO.has(w) || isWhen(j) || (known(w) && !EVERYDAY.has(w) && !TELL.has(w))) j += 1;
      else return false;
    }
    return false;
  };
  const textAfter = (i: number) => plain.slice(starts[i]! + words[i]!.length);
  const hasVisitBefore = (i: number) => (words[i - 1] === "of" && VISIT.has(words[i - 2] ?? "")) || (VISIT.has(words[i - 1] ?? "") && HAS_IT_AFTER.test(textAfter(i)));
  const hasVisit = (first: number, last: number) => hasVisitAfter(last) || hasVisitBefore(first);

  /* 1. Not sure who */
  for (const m of plain.matchAll(UNSURE)) {
    const from = plain.slice(0, m.index).split(" ").filter(Boolean).length;
    const to = from + m[0].trim().split(" ").length;
    const before = words.slice(Math.max(0, from - 4), from);
    if (before.some((w) => NAME_WORD.has(w) || (WHICH.has(w) && w !== "whom"))) return "ambiguous";
    for (let i = to; i < Math.min(words.length, to + 7); i++) {
      if (NAME_WORD.has(words[i]!) || isPerson(i)) return "ambiguous";
      if (WHICH.has(words[i]!) && !words.slice(i + 1, i + 3).some((w) => NOT_A_PERSON.has(w))) return "ambiguous";
    }
  }
  /* "I don't know which doctor", "time pata nahi": unsure, but about something that isn't the patient. */
  const aboutTheRest = new Set<number>();
  for (const m of plain.matchAll(UNSURE)) {
    const from = plain.slice(0, m.index).split(" ").filter(Boolean).length;
    const to = from + m[0].trim().split(" ").length;
    if (words.slice(Math.max(0, from - 2), to + 3).some((w) => NOT_A_PERSON.has(w))) for (let i = from; i < to; i++) aboutTheRest.add(i);
  }
  for (const m of plain.matchAll(MAYBE)) {
    let i = plain.slice(0, m.index + m[0].length).split(" ").filter(Boolean).length;
    while (i < words.length && SMALL.has(words[i]!)) i += 1;
    if (isPerson(i)) return "ambiguous";
  }

  /* "Geeta's visit ... kaun si": asked about a person unless a doctor, day, time or visit is named with it. */
  const aboutSomethingElse = (w: string | undefined) => w !== undefined && (NOT_A_PERSON.has(w) || VISIT.has(w));
  if (words.some((w, i) => WHICH.has(w) && w !== "whom" && ![words[i - 1], words[i + 1], words[i + 2]].some(aboutSomethingElse))) return "ambiguous";
  if (WHATEVER.test(plain)) return "ambiguous";
  if (places.some((p) => SECOND_ONE.test(plain.slice(0, p.start)) || (TWO_BEFORE.test(plain.slice(0, p.start)) && ARE_AFTER.test(plain.slice(p.end))))) return "ambiguous";

  const ranges = places.map(range);
  /* "Neha ke baad wali", "the visit after Neha": the visit next to hers. "uski saheli", "Neha ke bhanje": somebody
  described by whom they belong to, not a name. */
  if (places.some((p) => NOT_THIS_ONE.test(plain.slice(p.end)))) return "ambiguous";
  if (places.some((p) => NEXT_TO_AFTER.test(plain.slice(p.end)) || NEXT_TO_BEFORE.test(plain.slice(0, p.start)))) return "wrong_role";
  if (ranges.some(([first]) => THEIR.has(words[first - 1] ?? "") || (OF.has(words[first - 1] ?? "") && isPerson(first - 2)))) return "wrong_role";
  /* "Arun ki ya Tarun ki" */
  const beside = (i: number, step: 1 | -1) => (OF.has(words[i] ?? "") ? i + step : i);
  if (words.some((w, i) => OR.has(w) && [beside(i - 1, -1), i + 1].every(isPerson) && [beside(i - 1, -1), i + 1].some(inPlace))) return "ambiguous";
  const after = (last: number) => plain.slice(starts[last]! + words[last]!.length);
  const nameEnd = (last: number) => {
    let i = last;
    while (i + 1 < words.length && i - last < 2 && isPerson(i + 1)) i += 1; // "Meera [Nair] called"
    return i;
  };
  const isCaller = (first: number, last: number) => CALLER_AFTER.test(after(last)) || CALLER_AFTER.test(after(nameEnd(last))) || CALLER_BEFORE.test(plain.slice(0, starts[first]));

  /* 2. Proof: "book [patient] Arun with ...", "a visit for Arun" */
  const bookedBefore = (first: number, last: number): boolean => {
    if (AROUND.some(([verb, rest]) => words[first - 1] === verb && rest.test(textAfter(last))) || PUT_DOWN_AFTER.test(textAfter(last))) return true;
    const next = nameEnd(last) + 1;
    if (next < words.length && !AFTER_BOOKED.has(words[next]!) && !POLITE.has(words[next]!) && !WHEN_WORDS.has(words[next]!) && !isTitle(words[next]!) && !isWhen(next)) return false;
    let i = first - 1;
    /* "book Naveen, sorry, [Praveen]": the name before was corrected away. */
    const correcting = CORRECTING.exec(plain.slice(0, starts[first]))?.[0].trim().split(" ").length ?? 0;
    if (correcting > 0 && isPerson(i - correcting) && isRejected({ start: starts[i - correcting]!, end: starts[i - correcting]! + words[i - correcting]!.length })) i -= correcting + 1;
    while (i > 0 && (NAME_WORD.has(words[i]!) || HESITATION.has(words[i]!) || words[i] === "mr" || words[i] === "mrs" || words[i] === "ms")) i -= 1;
    if (i > 1 && RELATIVE_BEFORE_NAME.has(words[i]!)) i -= 2;
    if (VERB_BEFORE.has(words[i] ?? "")) return true;
    return words[i] === "for" && !NOT_A_VISIT_FOR.has(words[i - 1] ?? "") && words.slice(0, i).some((w) => VERB_BEFORE.has(w) || VISIT.has(w) || w === "slot");
  };
  /* "Arun ko [Dr Sen ke saath kal 4 baje] book karo", "Arun ke liye ...": only words about the visit in between. */
  const bookedAfter = (last: number): boolean => {
    let j = nameEnd(last) + 1;
    if (POLITE.has(words[j] ?? "")) j += 1;
    if (TO.has(words[j] ?? "")) j += 1;
    else if (OF.has(words[j] ?? "") && FOR_HINDI.has(words[j + 1] ?? "")) j += 2;
    else return false;
    while (j < words.length) {
      const w = words[j]!;
      if (BOOK_WORD.has(w)) return true;
      if (isTitle(w)) {
        j += 2;
        if (isPerson(j) && (OF.has(words[j + 1] ?? "") || BETWEEN.has(words[j + 1] ?? ""))) j += 1; // "Dr Anita Sen ke saath"
      } else if (isWhen(j) || WHEN_WORDS.has(w) || ALONG_THE_WAY.has(w) || OF.has(w) || BETWEEN.has(w) || (known(w) && !EVERYDAY.has(w) && !TELL.has(w) && !THEM_HINDI.has(w))) j += 1;
      else return false;
    }
    return false;
  };
  const proven = (first: number, last: number) => hasVisit(first, last) || (!isCaller(first, last) && (bookedBefore(first, last) || bookedAfter(last)));
  const provenPlaces = places.filter((_, k) => proven(...ranges[k]!));
  const others = words.flatMap((_, i) => (isPerson(i) && !inPlace(i) ? [i] : []));
  /* The rest of the picked person's own name isn't somebody else: "book Arun [Nair]". */
  const ownRest = new Set(ranges.flatMap(([first, last]) => [...Array(nameEnd(last) - last).keys()].map((n) => last + 1 + n).concat(isPerson(first - 1) ? [first - 1] : [])));
  const otherProven = others.some((i) => !isRejected({ start: starts[i]!, end: starts[i]! + words[i]!.length }) && proven(i, i) && !(provenPlaces.length > 0 && ownRest.has(i)));
  if (provenPlaces.length > 0) {
    if (otherProven) return "ambiguous";
    /* A word we don't know can say that it isn't them after all. */
    /* People whose part in the sentence is clear, and who aren't the patient. */
    const isClear = (i: number): boolean => {
      /* Not the word after the picked name: it can be a surname, or "[Nisha]'s stepnephew". */
      if (aboutTheRest.has(i) || isCaller(i, i)) return true;
      const isPicked = places.some((p) => plain.slice(p.start, p.end).split(" ").includes(words[i]!));
      const of = OF.has(words[i + 1] ?? "") ? i + 2 : i + 1;
      /* "Neha ki beti [Kavya]": the relative is the picked one, or the visit is again named as Neha's. */
      if (isRelative(words[of] ?? "") && (isPicked || inPlace(of + 1))) return true;
      const near = [i - 2, i - 1, i + 1, i + 2];
      const linked = (a: number, b: number) => Math.abs(a - b) === 1 || OF.has(words[(a + b) / 2] ?? "") || words[(a + b) / 2] === "of";
      if (PART_PLAYED.has(words[i]!)) return near.some((n) => linked(i, n) && isPerson(n) && !inPlace(n) && !PART_PLAYED.has(words[n]!));
      if (near.some((n) => PART_PLAYED.has(words[n] ?? "") && linked(i, n))) return true;
      if (ARRANGED.has(words[i + 1] ?? "") || words[i - 1] === "tell" || (words[i - 1] === "for" && NOT_A_VISIT_FOR.has(words[i - 2] ?? ""))) return true;
      if (TO.has(words[i + 1] ?? "") && (TELL.has(words[i + 2] ?? "") || LEFT_ALONE.has(words[i + 2] ?? ""))) return true;
      return isRejected({ start: starts[i]!, end: starts[i]! + words[i]!.length }); // "Neha ki nahi, Meena ki"
    };
    return others.every(isClear) ? provenPlaces : "unconfirmed";
  }
  if (otherProven) return "wrong_role";

  /* 3. No proof yet */
  const callers = places.filter((_, k) => isCaller(...ranges[k]!));
  if (others.length > 0) return callers.length > 0 ? "wrong_role" : "ambiguous";
  /* "Vikas ke kehne se cancel karo": something of theirs, but not named as their visit. */
  if (ranges.every(([, last]) => OF.has(words[last + 1] ?? "")) && callers.length === 0) return "wrong_role";
  const theirs = words.some((w, i) => (THEIR.has(w) && hasVisitAfter(i)) || (THEM.has(w) && VERB_BEFORE.has(words[i - 1] ?? "")) || THEM_HINDI.has(w));
  const forThemselves = places.some((_, k) => WANTS_AFTER.test(after(ranges[k]![1])));
  /* "Neha is ill, her husband too, cancel his visit" */
  if (words.some(isRelative)) return "wrong_role";
  if (callers.length === 0) return theirs || forThemselves ? [...places] : "unconfirmed"; // "Neha isn't coming, cancel her visit"
  return callers.length > 0 && (theirs || forThemselves) ? callers : "wrong_role";
}
