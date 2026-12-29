/* Plan 100: wordings the server read as "no clear action" although only a detail was open. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { readAction } from "../src/modules/ai/extraction/extraction.intent";
import { kindInPlace } from "../src/modules/ai/extraction/extraction.request";
import type { RawExtraction } from "../src/modules/ai/extraction/extraction.schema";
import { validateExtraction } from "../src/modules/ai/extraction/extraction.validate";

const TODAY = "2026-12-28";
const read = (text: string) => {
  const r = readAction(cleanText(text));
  return "asked" in r ? r.asked.split("_")[0]!.toLowerCase() : `(${r.problem})`;
};
const raw = (over: Partial<RawExtraction>): RawExtraction => ({
  intent: "CANCEL_APPOINTMENT", language: "en", patientName: null, doctorName: null, specialization: null,
  originalDate: null, originalTime: null, newDate: null, newTime: null, ...over,
});

describe("the action is clear, a detail isn't (plan 100)", () => {
  for (const [text, action] of [
    ["Get Lata in with Dr Pillai on Friday at 9 am", "book"],
    ["Can you get Lata in with a dentist", "book"],
    ["Omkar wants his uncle booked with Dr Pillai on Friday at 9 am", "book"],
    ["The office said that Lata's visit must be cancelled", "cancel"],
    ["Cancel Pillai's visit, no idea if it is Lata or Omkar Pillai", "cancel"],
    ["Move the visit to Friday at 9 am but I'm not sure if it was Lata or Omkar", "reschedule"],
    ["Cancel Friday's visit, the name was Lata but I may be mistaken", "cancel"],
  ] as const) it(text, () => assert.equal(read(text), action));
});

describe("still no action (plan 100)", () => {
  for (const text of [
    "Did you get Lata in with Dr Pillai",
    "Don't get Lata in with Dr Pillai",
    "Lata never wants her uncle booked with Dr Pillai",
    "Nobody said Lata's visit should be cancelled",
    "Who said the visit should be cancelled",
    "Lata said the visit should be cancelled if it rains",
    "Lata said the visit should be cancelled by now",
    "Lata said the visit should be cancelled or moved",
    "Cancel Lata's visit, not sure if she is coming",
    "Cancel Lata's visit, not sure if it is needed or optional",
    "Cancel Lata's visit, not sure if it is right or wrong",
    "Move Lata's visit to Friday, not sure if it is a move or a cancel",
    "Cancel Lata's visit if it is Omkar or Lata who asked",
    "Lata's visit should be cancelled",
  ]) it(text, () => assert.match(read(text), /^\(/));
  it("the visit that was booked is the one to cancel", () => assert.notEqual(read("Lata wants the one booked for Friday cancelled"), "book"));
});

describe("a doubt about the person always leads to a question (plan 100)", () => {
  for (const [text, names] of [
    ["Cancel Pillai's visit, no idea if it is Lata or Omkar Pillai", ["Lata", "Omkar Pillai", "Pillai", null]],
    ["Cancel Friday's visit, the name was Lata but I may be mistaken", ["Lata", null]],
    ["Cancel Lata's visit, not sure if it is Omkar or Lata", ["Lata", "Omkar", null]],
  ] as const) for (const patientName of names) it(`${text} / ${patientName}`, () => {
    const result = validateExtraction(raw({ patientName }), text, TODAY);
    assert.equal(result.outcome, "clarify");
    assert.ok(result.outcome === "clarify" && result.issues[0]?.field === "patient" && !(result.request && result.request.patient));
  });
  it("the relative is booked, never the person who asks", () => {
    const text = "Omkar wants his uncle booked with Dr Pillai on Friday at 9 am";
    const result = validateExtraction(raw({ intent: "BOOK_APPOINTMENT", patientName: "Omkar", doctorName: "Dr Pillai", newDate: "Friday", newTime: "9 am" }), text, TODAY);
    assert.ok(result.outcome === "clarify" && result.issues.some((i) => i.field === "patient"));
  });
  it("\"some other day\" is no second person", () => {
    const result = validateExtraction(raw({ intent: "RESCHEDULE_APPOINTMENT", patientName: "Lata", originalDate: "Friday" }), "Shift Lata's visit from Friday to some other day", TODAY);
    assert.ok(result.outcome === "clarify" && result.request?.patient && !result.issues.some((i) => i.field === "patient"));
  });
});

describe("the model says UNCLEAR, but only the person is (plan 100)", () => {
  const unclear = (text: string, fields: Partial<RawExtraction> = {}) => validateExtraction({ ...raw({}), intent: "UNCLEAR", ...fields }, text, TODAY);
  const asks = (r: ReturnType<typeof unclear>) => (r.outcome === "clarify" ? r.issues[0]!.field : r.outcome);
  it("asks for the person, and never settles on one", () => {
    for (const patientName of [null, "Omkar", "Lata"]) assert.equal(asks(unclear("Cancel Thursday's visit of Omkar or Lata", { patientName })), "patient", String(patientName));
    assert.equal(asks(unclear("Please cancel the visit, he can't come")), "patient");
  });
  it("a known person means something else is unclear: the whole message is asked again", () => {
    assert.equal(asks(unclear("Cancel Omkar's visit", { patientName: "Omkar" })), "intent");
  });
  it("no action in the words, or more than one: the whole message is asked again", () => {
    for (const text of ["Omkar called about Thursday", "Should I cancel or move the visit?", "Don't cancel the visit", "Cancel the visit once he confirms", "Cancel it as soon as she replies"]) assert.equal(asks(unclear(text)), "intent", text);
  });
  it("is never a complete request, whatever name the model gives", () => {
    const text = "Book Omkar with Dr Kulkarni on Thursday at 2 pm";
    for (const patientName of [null, ...text.split(" ")]) for (const doctorName of [null, ...text.split(" ")]) assert.equal(unclear(text, { patientName, doctorName, newDate: "Thursday", newTime: "2 pm" }).outcome, "clarify");
  });
});

describe("one day given for both sides of a move (plan 100)", () => {
  const moved = (text: string, fields: Partial<RawExtraction>) => validateExtraction({ ...raw({}), intent: "RESCHEDULE_APPOINTMENT", patientName: "Omkar", ...fields }, text, TODAY);
  it("the copy on the wrong side is no doubt about the right one", () => {
    const r = moved("Move Omkar's visit to Thursday at 2 pm", { originalDate: "Thursday", newDate: "Thursday", originalTime: "2 pm", newTime: "2 pm" });
    assert.equal(r.outcome, "valid");
    assert.ok("request" in r && r.request?.intent === "RESCHEDULE_APPOINTMENT" && r.request.originalDate === undefined && r.request.newDate !== undefined);
  });
  it("two different days given the wrong way round are still asked about", () => {
    assert.equal(moved("Move Omkar's visit from Monday to Thursday at 2 pm", { originalDate: "Thursday", newDate: "Monday", newTime: "2 pm" }).outcome, "clarify");
  });
});

describe("a kind of doctor given as a name (plan 100)", () => {
  const doctor = (doctorName: string | null, specialization: string | null = null): RawExtraction => raw({ doctorName, specialization });
  it("is moved to the field for it", () => {
    for (const kind of ["cardiologist", "a cardiologist", "skin doctor", "haddi ke doctor", "dentist", "हड्डी के डॉक्टर"]) assert.deepEqual(kindInPlace(doctor(kind)), doctor(null, kind), kind);
  });
  it("a name, a name next to a kind, or a kind that is already there stays as it is", () => {
    for (const r of [doctor("Dr Kulkarni"), doctor("Dr Kulkarni the dentist"), doctor("doctor"), doctor(null), doctor("cardiologist", "heart")]) assert.equal(kindInPlace(r), r);
  });
});
