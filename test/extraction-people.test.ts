/* Plan 90: a relative's visit is never the named person's, and a kind of doctor is never a name. In
English, Hindi, Hinglish and mixed script, each with sentences that have to stay accepted. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SPECIALIZATION_SYNONYMS } from "../eval/specializations";
import { matchesSpecialization } from "../src/modules/ai/tools/registry";
import { checkName, cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { validateExtraction } from "../src/modules/ai/extraction/extraction.validate";

const check = (transcript: string, quote: string, role: "patient" | "doctor") => {
  const r = checkName(cleanText(transcript), quote, role);
  return "problem" in r ? null : r.name;
};
const none = { patientName: null, doctorName: null, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null };

describe("a relative is not the person named (plan 90)", () => {
  const refused: Array<[string, string]> = [
    ["Cancel Rahul's father's appointment", "Rahul"],
    ["Cancel the appointment of the father of Rahul", "Rahul"],
    ["Book Priya's elder sister with Dr Sharma tomorrow", "Priya"],
    ["Cancel the visit of Amit's neighbour", "Amit"],
    ["Rahul called, please cancel his father's appointment", "Rahul"],
    ["Rahul wants to move his son to Monday", "Rahul"],
    ["Rahul ke papa ki appointment cancel karo", "Rahul"],
    ["Rahul ji ke papa ki appointment cancel karo", "Rahul"],
    ["Rahul ke bade bhai ki visit Monday ko kar do", "Rahul"],
    ["Rahul ka phone aaya, uske papa ki appointment cancel kar do", "Rahul"],
    ["Rahul ne apni wife ko Dr Rao ke saath book karne ko bola", "Rahul"],
    ["राहुल के पापा की अपॉइंटमेंट रद्द करो", "राहुल"],
    ["राहुल के बड़े भाई की अपॉइंटमेंट रद्द करो", "राहुल"],
    ["राहुल ने अपनी पत्नी को डॉ राव के साथ बुक करने को बोला", "राहुल"],
    ["Rahul की wife की appointment cancel करो", "Rahul"],
    ["प्रिया के husband को kal book करो", "प्रिया"],
    ["Meri mummy ki appointment cancel karo", "mummy"],
    ["मेरी बेटी को कल बुक करो", "बेटी"],
  ];
  for (const [transcript, quote] of refused) it(`${quote} in "${transcript}"`, () => assert.equal(check(transcript, quote, "patient"), null));

  const kept: Array<[string, string]> = [
    ["Rohan's wife called, please cancel Rohan's visit", "Rohan"],
    ["Cancel Rahul's appointment, his wife called", "Rahul"],
    ["Book Neha's daughter Kavya with Dr Mehta", "Kavya"],
    ["Rohan ki wife ka phone aaya tha, Rohan ki visit cancel kar do", "Rohan"],
    ["Neha ki beti Kavya ko book kar do", "Kavya"],
    ["Rahul bhaiya ki appointment cancel karo", "Rahul"],
    ["Rahul ki appointment cancel karo, uski wife ko bata do", "Rahul"],
    ["रोहन की पत्नी का फोन आया, रोहन की अपॉइंटमेंट रद्द कर दो", "रोहन"],
    ["नेहा की बेटी काव्या को बुक कर दो", "काव्या"],
    ["रोहन की बच्चों के डॉक्टर वाली अपॉइंटमेंट रद्द कर दो", "रोहन"],
    ["Cancel Rohan's appointment with the child specialist", "Rohan"],
    ["Neha की बेटी Kavya को book कर दो", "Kavya"],
  ];
  for (const [transcript, quote] of kept) it(`keeps ${quote} in "${transcript}"`, () => assert.equal(check(transcript, quote, "patient"), cleanText(quote)));

  it("the whole contract asks for the patient, whatever the model says", () => {
    const r = validateExtraction({ intent: "CANCEL_APPOINTMENT", language: "hinglish", ...none, patientName: "Rahul" }, "Rahul ke papa ki appointment cancel karo", "2026-11-26");
    assert.equal(r.outcome, "clarify");
    assert.deepEqual("issues" in r ? r.issues : null, [{ field: "patient", reason: "wrong_role" }]);
  });
});

describe("a kind of doctor is not a name (plan 90)", () => {
  const refused: Array<[string, string[]]> = [
    ["Book Rahul with a skin doctor tomorrow", ["skin doctor", "skin"]],
    ["Priya needs a dentist on Monday", ["dentist", "needs"]],
    ["Book Amit with the heart specialist", ["heart specialist", "heart", "specialist"]],
    ["Book Amit with a lung doctor", ["lung doctor", "lung"]], // a kind that isn't on any list
    ["Amit ko cardiologist ke paas book karo", ["cardiologist", "paas"]],
    ["Rahul ko haddi wale doctor ke saath book karo", ["haddi", "haddi wale doctor"]],
    ["राहुल को बच्चों के डॉक्टर के साथ बुक करो", ["बच्चों", "बच्चों के डॉक्टर"]],
    ["राहुल को त्वचा रोग विशेषज्ञ के साथ बुक करो", ["त्वचा रोग विशेषज्ञ", "विशेषज्ञ"]],
    ["राहुल को skin doctor के साथ kal book करो", ["skin doctor", "skin"]],
    ["Amit को हड्डी वाले doctor के साथ book करो", ["हड्डी"]],
  ];
  for (const [transcript, quotes] of refused) for (const q of quotes) it(`${q} in "${transcript}"`, () => assert.equal(check(transcript, q, "doctor"), null));

  const kept: Array<[string, string, string]> = [
    ["Book Rahul with Dr Sharma tomorrow", "Dr Sharma", "sharma"],
    ["Book Neha with Dr Rao, the bone doctor", "Dr Rao", "rao"],
    ["Neha ko Rao skin wale doctor ke saath book karo", "Rao", "rao"],
    ["Rahul ko Sharma ke saath book karo", "Sharma", "sharma"],
    ["नेहा को आँख के डॉक्टर राव के साथ बुक करो", "डॉक्टर राव", "राव"],
    ["नेहा को eye doctor Dr Rao के साथ book करो", "Dr Rao", "rao"],
  ];
  for (const [transcript, quote, expected] of kept) it(`keeps ${quote} in "${transcript}"`, () => assert.equal(check(transcript, quote, "doctor"), expected));

  /* Safe, and known: without a title the two can't be told apart. */
  it('"Sharma doctor" is asked about', () => assert.equal(check("Rahul ko Sharma doctor ke saath book karo", "Sharma", "doctor"), null));

  it("knows every kind the doctor search knows", () => {
    const words = [...Object.values(SPECIALIZATION_SYNONYMS).flat(), "skin", "haddi", "bone", "ortho", "gyno", "gynaecologist", "neurologist", "brain", "ear", "kaan", "naak", "eye", "aankh", "ophthalmologist", "dentist", "teeth", "daant", "bachche", "दाँत", "आँख", "हड्डी"];
    for (const word of words) assert.equal(check(`Rahul ko ${word} ke saath kal book karo`, word, "doctor"), null, word);
    assert.equal(matchesSpecialization("Dermatology", "skin"), true);
  });
});
