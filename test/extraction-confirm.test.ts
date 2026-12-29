/* Plan 94: a patient needs proof AND a sentence in which every other word is understood. A doctor needs a
title or a tie to the visit. Whoever is only likely is "unconfirmed": offered to tap, never taken. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkName, cleanText } from "../src/modules/ai/extraction/extraction.evidence";

const result = (sentence: string, quote: string, role: "patient" | "doctor") => {
  const r = checkName(cleanText(sentence), quote, role);
  return "problem" in r ? r.problem : "taken";
};
const table = (title: string, role: "patient" | "doctor", rows: Array<[string, string, string]>) =>
  describe(title, () => rows.forEach(([s, who, want]) => it(`${s} → ${who}: ${want}`, () => assert.equal(result(s, who, role), want))));

table("the speaker isn't sure, in words no list has (plan 94)", "patient", [
  ["Cancel the visit of that Pallavi, I can't place her surname", "Pallavi", "ambiguous"],
  ["उस पल्लवी की विज़िट रद्द कर दो, सरनेम ध्यान में नहीं आ रहा", "पल्लवी", "unconfirmed"],
  ["Us Pallavi ki visit cancel kar do, surname dhyan mein nahi aa raha", "Pallavi", "unconfirmed"],
  ["उस Pallavi की visit cancel कर दो, surname ध्यान में नहीं आ रहा", "Pallavi", "unconfirmed"],
  ["Cancel Tara's visit, unless I am blanking on the wrong lady", "Tara", "unconfirmed"],
  ["Tara ki visit cancel karo, chehra yaad hai bas", "Tara", "unconfirmed"],
  ["तारा की विज़िट रद्द करो, शक्ल से पहचानती हूँ बस", "तारा", "unconfirmed"],
  ["Cancel Omkar's visit once he confirms that he isn't coming", "Omkar", "unconfirmed"],
  ["Tara, kal", "Tara", "unconfirmed"],
]);
table("somebody else's part is clear, so the patient is taken (plan 94)", "patient", [
  ["Meera called, cancel Arun's visit", "Arun", "taken"],
  ["Sunita ke pati Farhan ka phone aaya, Sunita ki Monday ki visit cancel kar do", "Sunita", "taken"],
  ["Neha isn't coming, cancel her visit", "Neha", "taken"],
  ["Neha is not coming, cancel her visit", "Neha", "taken"],
  ["नेहा की बेटी काव्या को डॉ मेहता के साथ कल 4 बजे बुक कर दो", "काव्या", "taken"],
  ["Neha की नहीं Meena की visit cancel करो", "Meena", "taken"],
  ["Cancel Arun's visit, I don't know which doctor", "Arun", "taken"],
]);
describe("a relative with a word no list has (plan 94)", () => {
  for (const [s, ...picks] of [["Nisha ke bhanje ki visit cancel kar do", "Nisha", "bhanje", "Nisha ke bhanje"], ["निशा के भांजे की विज़िट रद्द कर दो", "निशा", "भांजे"], ["Cancel the visit of Nisha's stepnephew", "Nisha", "stepnephew"]])
    for (const who of picks) it(`${s} → ${who}: never taken`, () => assert.notEqual(result(s!, who, "patient"), "taken"));
});
table("who can be the doctor (plan 94)", "doctor", [
  ["Sunita ke pati Farhan ka phone aaya, Sunita ki visit cancel kar do", "Farhan", "wrong_role"],
  ["Sunita के husband Farhan का call आया, Sunita की visit cancel कर दो", "Farhan", "wrong_role"],
  ["सुनीता के पति फ़रहान का फोन आया, सुनीता की विज़िट रद्द कर दो", "फ़रहान", "wrong_role"],
  ["Farhan called, cancel Sunita's visit", "Farhan", "wrong_role"],
  ["Cancel Sunita's visit with Rao", "Rao", "taken"],
  ["Sunita ko Rao ke saath kal 4 baje book karo", "Rao", "taken"],
  ["सुनीता की राव वाली विज़िट रद्द करो", "राव", "taken"],
  ["Sunita को doctor Rao के पास book करो", "Rao", "taken"],
  ["Is Rao free on Monday", "Rao", "taken"],
]);
