/* Plan 95: messages about the request that is already open, read without a model. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFollowUp } from "../src/modules/ai/understanding/follow-up";

const today = "2026-11-26"; // Thursday
const after = (text: string, intent: "BOOK_APPOINTMENT" | "CANCEL_APPOINTMENT" | "RESCHEDULE_APPOINTMENT" = "BOOK_APPOINTMENT") => readFollowUp(text, today, { intent, afterDraft: true });
const during = (text: string) => readFollowUp(text, today, { intent: "BOOK_APPOINTMENT", afterDraft: false });

describe("taking a request back", () => {
  for (const text of ["rehne do", "Leave it", "never mind", "no", "nahi", "chhodo, nahi chahiye", "nahi, rehne do", "मत करो", "रहने दो", "actually leave it", "nahi karna hai", "cancel it", "रद्द कर दो"])
    it(text, () => assert.deepEqual(after(text), { kind: "withdraw" }));
  for (const text of ["chahiye", "karna", "leave it at 5", "don't change it", "no problem"]) it(`"${text}" isn't one`, () => assert.notEqual(after(text)?.kind, "withdraw"));
  it("'cancel it' drops a new booking only: about an existing visit it could mean the visit", () => {
    assert.equal(after("cancel it", "CANCEL_APPOINTMENT"), null);
    assert.equal(after("cancel it", "RESCHEDULE_APPOINTMENT"), null);
  });
});

describe("yes and small talk", () => {
  for (const text of ["haan", "Yes", "ok", "theek hai kar do", "हाँ", "haan bhej do", "ok thanks"]) it(text, () => assert.deepEqual(after(text), { kind: "yes" }));
  for (const text of ["haan nahi", "yes but later", "haan kya", "ok?", "yes Kavya"]) it(`"${text}" isn't a yes`, () => assert.notEqual(after(text)?.kind, "yes"));
  it("small talk", () => assert.deepEqual(during("hmm one second"), { kind: "small_talk" }));
});

describe("corrections", () => {
  const when = (date: string | null, times: string[], old: { date?: string; times: string[] } | null) => ({ kind: "when", next: { kind: "when", ...(date ? { date } : {}), times }, old: old && { kind: "when", ...old } });
  const FIVE = ["05:00", "17:00"];
  const FOUR = ["04:00", "16:00"];
  const cases: Array<[string, unknown]> = [
    ["Actually 4 nahi, 5 baje", when(null, FIVE, { times: FOUR })],
    ["4 बजे नहीं, 5 बजे", when(null, FIVE, { times: FOUR })],
    ["not Monday, Tuesday", when("2026-12-01", [], { date: "2026-11-30", times: [] })],
    ["Tuesday, not Monday", when("2026-12-01", [], { date: "2026-11-30", times: [] })],
    ["Tuesday, Monday nahi", when("2026-12-01", [], { date: "2026-11-30", times: [] })],
    ["nahi, Tuesday", when("2026-12-01", [], null)],
    ["make it 5 pm", when(null, ["17:00"], null)],
    ["Actually Tuesday 5 pm", when("2026-12-01", ["17:00"], null)],
    ["Rohan nahi, Kavya", { kind: "name", next: "kavya", old: "rohan", role: null }],
    ["Dr Rao nahi, Dr Kumar", { kind: "name", next: "dr kumar", old: "dr rao", role: "doctor" }],
    ["Dr. Rao nahi, Dr. Kumar", { kind: "name", next: "dr kumar", old: "dr rao", role: "doctor" }],
    ["make it for Kavya instead", { kind: "name", next: "kavya", old: null, role: "patient" }],
  ];
  for (const [text, want] of cases) it(text, () => assert.deepEqual(during(text), want));

  for (const text of ["4 nahi 5", "4 pm nahi, Tuesday", "Monday nahi", "Tuesday or Wednesday", "nahi, 5 ya 6 baje", "after 5 pm", "book nahi, cancel karo", "nahi, sab cancel karo", "Actually 5 pm?", "Rohan ko Tuesday ko 5 baje Dr Rao ke saath nahi, Kavya ko Dr Kumar ke saath Wednesday ko 6 baje"])
    it(`"${text}" is not guessed`, () => assert.equal(during(text), null));
  it("a day or time alone corrects a draft, but not a question it doesn't answer", () => {
    assert.deepEqual(after("5 pm"), when(null, ["17:00"], null));
    assert.equal(during("5 pm"), null);
    assert.equal(after("Kavya"), null);
  });
});
