/* Plan 70d: the deterministic message normalizer (docs/09 §6 stage 1). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectLanguage, normalizeMessage, parseDate, parseTime, timeOptions } from "../src/modules/ai/assistant.normalize";

/* Thursday. */
const TODAY = "2026-11-26";
const norm = (text: string) => normalizeMessage(text, TODAY);

describe("normalizer: language", () => {
  it("Devanagari → hi; a Hinglish marker → hinglish; an English word → en; nothing → null", () => {
    assert.equal(detectLanguage("कल डॉ राव के साथ बुक करो"), "hi");
    assert.equal(detectLanguage("kal Rao ke saath 4 baje book karo"), "hinglish");
    assert.equal(detectLanguage("book Asha with Dr Rao tomorrow"), "en");
    assert.equal(detectLanguage("Rao"), null);
  });
});

describe("normalizer: dates (kal and parso read forwards)", () => {
  const cases: Array<[string, string | null]> = [
    ["kal 4 baje", "2026-11-27"],
    ["कल शाम 5 बजे", "2026-11-27"],
    ["tomorrow", "2026-11-27"],
    ["parso", "2026-11-28"],
    ["परसों", "2026-11-28"],
    ["day after tomorrow", "2026-11-28"],
    ["aaj", TODAY],
    ["today", TODAY],
    ["monday", "2026-11-30"],
    ["somvar ko", "2026-11-30"],
    ["thursday", "2026-12-03"], // said on a Thursday: next week
    ["5/12", "2026-12-05"], // day first
    ["14 dec", "2026-12-14"],
    ["december 14", "2026-12-14"],
    ["१४ दिसंबर", "2026-12-14"], // Devanagari digits
    ["2026-12-01", "2026-12-01"],
    ["book Rao", null],
  ];
  for (const [text, date] of cases) {
    it(`${JSON.stringify(text)} → ${date}`, () => {
      const hint = norm(text).date;
      if (date === null) assert.equal(hint, null);
      else assert.deepEqual(hint, { kind: "date", date });
    });
  }

  it("a written date that has gone is past (never moved to next year); an impossible date is invalid", () => {
    assert.deepEqual(norm("20 nov").date, { kind: "past", date: "2026-11-20" });
    assert.deepEqual(norm("31/02").date, { kind: "invalid" });
    assert.deepEqual(parseDate("2026-13-01", TODAY), { kind: "invalid" });
  });
});

describe("normalizer: times", () => {
  const cases: Array<[string, string[]]> = [
    ["4 baje", ["04:00", "16:00"]], // ambiguous: both, morning first
    ["subah 10 baje", ["10:00"]],
    ["शाम 5 बजे", ["17:00"]],
    ["4pm", ["16:00"]],
    ["10:30 am", ["10:30"]],
    ["16:00", ["16:00"]],
    ["09:30", ["09:30"]], // zero-padded: definite
    ["saadhe 4 baje shaam", ["16:30"]],
    ["noon", ["12:00"]],
    ["at 11", ["11:00", "23:00"]],
    ["kal", []],
  ];
  for (const [text, options] of cases) {
    it(`${JSON.stringify(text)} → ${options.join(" or ") || "none"}`, () => {
      assert.deepEqual(timeOptions(norm(text).time), options);
    });
  }

  it("an impossible time is invalid and offers nothing", () => {
    assert.deepEqual(parseTime("25:00"), { kind: "invalid" });
    assert.deepEqual(parseTime("13 am"), { kind: "invalid" });
    assert.deepEqual(timeOptions({ kind: "invalid" }), []);
  });
});

describe("normalizer: medical and help markers", () => {
  it("medical words are noticed (to pick the refusal wording only)", () => {
    assert.equal(norm("bukhar ki dawai batao").medical, true);
    assert.equal(norm("which tablets for fever").medical, true);
    assert.equal(norm("मुझे दवाई बताओ").medical, true);
    assert.equal(norm("book Asha with Dr Rao").medical, false);
  });

  it("help words are noticed", () => {
    assert.equal(norm("hello").help, true);
    assert.equal(norm("namaste").help, true);
    assert.equal(norm("book Asha").help, false);
  });
});
