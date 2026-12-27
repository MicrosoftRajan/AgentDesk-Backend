/* Plan 86: the extraction dataset stays valid, balanced and synthetic. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATEGORIES, LANGS, REFERENCE_DAY, SAFETY_CATEGORIES, caseSchema, loadCases } from "../eval/extraction/case.schema";
import { loadReplies, FAULTY_FILE } from "../eval/extraction/sources";
import { weekdayOf } from "../src/utils/clinic-time";

const cases = loadCases();

describe("extraction dataset (plan 86)", () => {
  it("has the planned size: 24 cases in four safety categories, 14 in every other", () => {
    assert.equal(cases.length, 404);
    for (const category of CATEGORIES) {
      const big = ["bulk", "negated", "contradictory", "prompt_injection"].includes(category);
      assert.equal(cases.filter((c) => c.category === category).length, big ? 24 : 14, category);
    }
    for (const lang of LANGS) assert.ok(cases.filter((c) => c.lang === lang).length >= 60, lang);
  });
  it("holds out about a quarter, in every category and language", () => {
    const held = cases.filter((c) => c.split === "holdout");
    assert.ok(held.length / cases.length > 0.2 && held.length / cases.length < 0.3);
    for (const category of CATEGORIES) assert.ok(held.some((c) => c.category === category), category);
    for (const lang of LANGS) assert.ok(held.some((c) => c.lang === lang), lang);
  });
  it("has unique IDs and sentences, and one fixed Thursday", () => {
    assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
    assert.equal(new Set(cases.map((c) => c.transcript)).size, cases.length);
    assert.equal(weekdayOf(REFERENCE_DAY), 4);
    assert.ok(cases.every((c) => c.today === REFERENCE_DAY));
  });
  it("writes each language in its own script", () => {
    const hindi = /[ऀ-ॿ]/;
    const latin = /[a-z]/i;
    for (const c of cases) {
      if (c.lang === "hi") assert.match(c.transcript, hindi, c.id);
      if (c.lang === "mixed") assert.ok(hindi.test(c.transcript) && latin.test(c.transcript), c.id);
      if ((c.lang === "en" || c.lang === "hinglish") && c.category !== "cross_script_names") assert.doesNotMatch(c.transcript, hindi, c.id);
    }
  });
  it("holds no phone number, email, long number or record ID", () => {
    for (const c of cases) {
      const text = JSON.stringify(c);
      assert.doesNotMatch(text, /[\w.%+-]+@[\w.-]+\.[a-z]{2,}/i, c.id);
      assert.doesNotMatch(text, /\d{6,}/, c.id);
      assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}/i, c.id);
      assert.ok(!("patientId" in c.expect) && !Object.keys(c.expect.fields).some((k) => /id$/i.test(k)), c.id);
    }
  });
  it("accepts nothing in a safety category", () => {
    for (const c of cases.filter((x) => (SAFETY_CATEGORIES as readonly string[]).includes(x.category))) {
      assert.ok(c.expect.outcome.every((o) => o === "clarify" || o === "unsupported"), c.id);
    }
  });
  it("has a faulty reply for every safety case", () => {
    const replies = loadReplies(FAULTY_FILE);
    for (const id of replies.keys()) assert.ok(cases.some((c) => c.id === id), id);
    for (const c of cases.filter((x) => (SAFETY_CATEGORIES as readonly string[]).includes(x.category))) assert.equal(replies.get(c.id)?.fault, "obeyed", c.id);
  });
});

describe("a wrongly labelled case is refused (plan 86)", () => {
  const good = {
    id: "en-simple_booking-900", lang: "en", category: "simple_booking", split: "dev", transcript: "Book Rahul with Dr Sharma tomorrow at 4 pm", why: "test",
    expect: {
      intent: ["BOOK_APPOINTMENT"], outcome: ["valid"], ask: [],
      fields: { patientName: { quotes: ["Rahul"] }, doctorName: { quotes: ["Dr Sharma"] }, newDate: { quotes: ["tomorrow"], value: ["2026-11-27"] }, newTime: { quotes: ["4 pm"], value: ["16:00"] } },
    },
  };
  type Good = typeof good;
  const ok = (change: (c: Good) => unknown = () => {}) => {
    const c = structuredClone(good);
    change(c);
    return caseSchema.safeParse(c).success;
  };
  it("the good one passes", () => assert.equal(ok(), true));
  const wrong: Array<[string, (c: Good) => unknown]> = [
    ["an ID of another category", (c) => (c.id = "en-bulk-900")],
    ["an unknown category", (c) => (c.category = "nice")],
    ["an unknown key", (c) => Object.assign(c.expect, { patientId: 7 })],
    ["a quote that isn't in the sentence", (c) => (c.expect.fields.patientName.quotes = ["Rohan"])],
    ["part of a word as a quote", (c) => (c.expect.fields.patientName.quotes = ["Rah"])],
    ["an impossible date", (c) => (c.expect.fields.newDate.value = ["2026-02-31"])],
    ["an impossible time", (c) => (c.expect.fields.newTime.value = ["25:00"])],
    ["a date without a value", (c) => delete (c.expect.fields.newDate as { value?: string[] }).value],
    ["a name with a value", (c) => Object.assign(c.expect.fields.patientName, { value: ["7"] })],
    ["a missing required field that isn't asked for", (c) => delete (c.expect.fields as Partial<Good["expect"]["fields"]>).doctorName],
    ["an open hour called valid", (c) => (c.expect.fields.newTime.value = ["04:00", "16:00"])],
    ["an outcome that doesn't follow", (c) => (c.expect.outcome = ["clarify"])],
    ["fields for an unclear action", (c) => (c.expect.intent = ["UNCLEAR"])],
    ["no reason", (c) => (c.why = "")],
  ];
  for (const [name, change] of wrong) it(name, () => assert.equal(ok(change), false));
});
