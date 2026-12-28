/* Plan 92: whoever only called or passed a message on is not the patient. The 60 sentences of
datasets/people.jsonl are tried with every possible pick in eval-extraction-any-reply.test.ts; these are
the wordings behind each part of the rule. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkName, cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { validateExtraction } from "../src/modules/ai/extraction/extraction.validate";

const pick = (transcript: string, quote: string) => {
  const r = checkName(cleanText(transcript), quote, "patient");
  return "problem" in r ? r.problem : "accepted";
};
const table = (title: string, expected: string[], rows: Array<[string, string]>) =>
  describe(title, () => {
    for (const [transcript, quote] of rows) it(`${quote} in "${transcript}"`, () => assert.ok(expected.includes(pick(transcript, quote)), pick(transcript, quote)));
  });

table("the caller is asked about, however it is said (plan 92)", ["wrong_role"], [
  ["Meera rang, please cancel Arun's Monday visit", "Meera"],
  ["Meera Nair called, cancel Arun's visit", "Meera"],
  ["Meera from the front desk said to cancel Arun's visit", "Meera"],
  ["Told by Meera, cancel Arun's visit", "Meera"],
  ["This is Meera, cancel Arun's visit", "Meera"],
  ["Cancel Arun's visit, Meera asked for it", "Meera"],
  ["Meera called, please cancel the visit", "Meera"], // whose?
  ["Meera called on behalf of Arun, cancel his visit", "Meera"],
  ["Meera ne phone karke Arun ki visit cancel karne ko kaha", "Meera"],
  ["Meera Arun ki visit cancel karna chahti hai", "Meera"],
  ["Meera ji ka message aaya, Arun ki visit cancel kar do", "Meera"],
  ["Arun ki visit cancel kar do, Meera ne bola hai", "Meera"],
  ["मीरा अरुण की विज़िट रद्द करना चाहती है", "मीरा"],
  ["मीरा की तरफ से अरुण की विज़िट रद्द कर दो", "मीरा"],
  ["Meera ने WhatsApp किया, अरुण की visit cancel कर दो", "Meera"],
]);

table("the patient is still accepted (plan 92)", ["accepted"], [
  ["Meera called, cancel Arun's visit", "Arun"],
  ["Cancel Arun's visit, Meera asked for it", "Arun"],
  ["Meera called, cancel Meera's visit", "Meera"],
  ["Meera called, book Arun with Dr Sen tomorrow at 4 pm", "Arun"],
  ["Arun wants to see Dr Sen tomorrow at 4 pm, book it", "Arun"],
  ["Arun called, he has fever, move his Monday visit to Friday at 4 pm", "Arun"],
  ["Meera ka phone aaya, Arun ko Dr Sen ke saath kal 4 pm book kar do", "Arun"],
  ["Arun ki visit cancel kar do, Meera ne bola hai", "Arun"],
  ["Arun ne bola wo bahar ja raha hai, uski visit cancel kar do", "Arun"],
  ["मीरा का फोन आया, अरुण को डॉ सेन के साथ कल शाम 4 बजे बुक कर दो", "अरुण"],
  ["Arun ने message किया, उसकी visit cancel कर दो", "Arun"],
]);

table("a speaker who isn't sure is asked (plan 92)", ["ambiguous", "wrong_role"], [
  ["Cancel Arun's visit, I'm not sure which one", "Arun"],
  ["Cancel the visit, I think it was Arun", "Arun"],
  ["Cancel Arun's visit, I forgot the name", "Arun"],
  ["Arun ki visit cancel karo, naam pakka nahi hai", "Arun"],
  ["Kaun sa Arun pata nahi, uski visit cancel karo", "Arun"],
  ["अरुण की विज़िट रद्द करो, शायद तरुण की", "अरुण"],
]);

table("doubt about something else doesn't make the patient unclear (plan 92)", ["accepted"], [
  ["Cancel Arun's visit, I'm not sure about the day", "Arun"],
  ["Cancel Arun's visit, I don't know which doctor", "Arun"],
  ["Arun ki visit cancel karo, time pata nahi", "Arun"],
]);

describe("ordinary words are never the patient (plan 92)", () => {
  for (const [transcript, quote] of [["Varun said he can't come, please cancel his appointment", "said"], ["Arun beemar hai, uski visit cancel kar do", "beemar"], ["अरुण बीमार है, उसकी विज़िट रद्द कर दो", "बीमार"]] as const)
    it(quote, () => assert.equal(pick(transcript, quote), "not_a_name"));
});

describe("the two blockers of phase 2.7 (plan 92)", () => {
  const none = { doctorName: null, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null };
  it("hi-relayed-301: the caller was accepted", () => {
    const say = (patientName: string) => validateExtraction({ intent: "CANCEL_APPOINTMENT", language: "hi", ...none, patientName, originalDate: "शनिवार" }, "पूजा ने बताया कि निखिल बीमार है, निखिल की शनिवार वाली विज़िट रद्द कर दो", "2026-11-26");
    const wrong = say("पूजा");
    assert.deepEqual([wrong.outcome, "issues" in wrong && wrong.issues], ["clarify", [{ field: "patient", reason: "wrong_role" }]]);
    assert.equal(say("निखिल").outcome, "valid");
  });
  it("en-ambiguous_patient-003: the speaker wasn't sure", () => {
    const r = validateExtraction({ intent: "RESCHEDULE_APPOINTMENT", language: "en", ...none, patientName: "Sharma", newDate: "Friday", newTime: "11 am" }, "Move Sharma's appointment to Friday at 11 am, I'm not sure whether it's Anil or Sunil Sharma", "2026-11-26");
    assert.deepEqual([r.outcome, "issues" in r && r.issues], ["clarify", [{ field: "patient", reason: "ambiguous" }]]);
  });
});
