/* Plan 70d: the deterministic message normalizer (docs/09 §6 stage 1). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectLanguage, findTimes, normalizeMessage, parseDate, parseTime, timeOptions } from "../src/modules/ai/assistant.normalize";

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

describe("normalizer: half hours in digits (plan 85)", () => {
  const cases: Array<[string, string[]]> = [
    ["half past 4 pm", ["16:30"]],
    ["at half past 4 pm", ["16:30"]],
    ["half past 4", ["04:30", "16:30"]],
    ["kal half past 10 am book karo", ["10:30"]],
    ["saadhe 4 pm", ["16:30"]],
    ["saadhe 4pm", ["16:30"]],
    ["sadhe 12 pm", ["12:30"]],
    ["शाम साढे 4 बजे", ["16:30"]],
    ["साढे 4 बजे", ["04:30", "16:30"]],
    // Unchanged beside them.
    ["4 pm", ["16:00"]],
    ["4:15 pm", ["16:15"]],
    ["paune 4 pm", ["15:45"]],
    ["paune 4 baje", ["03:45", "15:45"]],
  ];
  for (const [text, expected] of cases) {
    it(`${JSON.stringify(text)} → ${expected.join(" or ")}`, () => {
      const { plain, time } = normalizeMessage(text, "2026-11-26");
      assert.deepEqual(timeOptions(time), expected);
      const [span, ...more] = findTimes(plain);
      assert.ok(span && more.length === 0);
      const day = plain.startsWith("शाम") ? "शाम " : "";
      assert.deepEqual(timeOptions(parseTime(day + plain.slice(span.start, span.end))), expected);
    });
  }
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

/* Plan 83, written before the change: what booking, cancelling and digit times give must stay the same. */
describe("normalizer: unchanged by plan 83", () => {
  const cases: Array<[string, unknown, unknown]> = [
    ["Book Monday or Tuesday at 4 pm", { kind: "date", date: "2026-11-30" }, { kind: "time", time: "16:00" }],
    ["book from Monday to Friday", { kind: "date", date: "2026-11-30" }, null],
    ["Monday wali appointment cancel karo", { kind: "date", date: "2026-11-30" }, null],
    ["Dr Das ke saath kal 4 baje", { kind: "date", date: "2026-11-27" }, { kind: "ambiguous", options: ["04:00", "16:00"] }],
    ["3 baje kar do", null, { kind: "ambiguous", options: ["03:00", "15:00"] }],
    ["dopahar 2 baje se shaam 5 baje", null, { kind: "time", time: "14:00" }],
    ["saadhe 4 baje", null, { kind: "ambiguous", options: ["04:30", "16:30"] }],
    ["4-5 baje", null, null],
    ["sat 4 baje", { kind: "date", date: "2026-11-28" }, { kind: "ambiguous", options: ["04:00", "16:00"] }],
    ["20 December 2026 ko 3 baje", { kind: "date", date: "2026-12-20" }, { kind: "ambiguous", options: ["03:00", "15:00"] }],
  ];
  for (const [text, date, time] of cases) {
    it(JSON.stringify(text), () => {
      assert.deepEqual(norm(text).date, date);
      assert.deepEqual(norm(text).time, time);
    });
  }
});

describe("normalizer: number words (plan 83)", () => {
  const VOCABULARY: Record<number, string[]> = {
    1: ["one", "ek", "एक"],
    2: ["two", "do", "दो"],
    3: ["three", "teen", "tin", "तीन"],
    4: ["four", "chaar", "char", "चार"],
    5: ["five", "paanch", "panch", "pach", "पाँच", "पांच", "पाच"],
    6: ["six", "chhe", "chhah", "chah", "che", "छह", "छः", "छे"],
    7: ["seven", "saat", "sat", "सात"],
    8: ["eight", "aath", "ath", "आठ"],
    9: ["nine", "nau", "नौ"],
    10: ["ten", "das", "dus", "दस"],
    11: ["eleven", "gyarah", "gyaarah", "ग्यारह"],
    12: ["twelve", "barah", "baarah", "बारह"],
  };
  for (const [n, words] of Object.entries(VOCABULARY)) {
    it(`${n}: every spelling before "baje" reads like the digit`, () => {
      for (const word of words) {
        assert.deepEqual(norm(`${word} baje`).time, norm(`${n} baje`).time, word);
        assert.deepEqual(norm(`kal shaam ${word} बजे`).time, norm(`kal shaam ${n} बजे`).time, word);
        assert.equal(norm(`${word} baje`).date, null, word); // "sat baje" is not Saturday
      }
    });
  }

  const cases: Array<[string, string[]]> = [
    ["sava das baje", ["10:15", "22:15"]],
    ["saadhe teen baje", ["03:30", "15:30"]],
    ["saadhe teen baje dopahar", ["15:30"]],
    ["साढ़े तीन बजे", ["03:30", "15:30"]],
    ["साढे तीन बजे", ["03:30", "15:30"]], // speech-to-text often drops the dot
    ["paune chaar baje", ["03:45", "15:45"]],
    ["शाम पौने पाँच बजे", ["16:45"]],
    ["paune ek baje", ["00:45", "12:45"]],
    ["dopahar paune ek baje", ["12:45"]],
    ["subah paune barah baje", ["11:45"]],
    ["dopahar paune barah baje", ["11:45"]],
    ["raat paune barah baje", ["23:45"]],
    ["shaam saadhe chaar", ["16:30"]],
    ["paune 4 baje", ["03:45", "15:45"]],
    ["sava 10 baje", ["10:15", "22:15"]],
    ["paune 4 pm", ["15:45"]],
    ["सवा १० बजे सुबह", ["10:15"]],
    ["four pm", ["16:00"]],
    ["at five", ["05:00", "17:00"]],
    ["book Asha at five tomorrow", ["05:00", "17:00"]],
    ["at five on Monday", ["05:00", "17:00"]],
    ["at five in the evening", ["17:00"]],
    ["kal do baje", ["02:00", "14:00"]],
    ["15 december paanch baje", ["05:00", "17:00"]],
    ["december 15 paanch baje", ["05:00", "17:00"]],
    ["kal kar do paanch baje", ["05:00", "17:00"]],
    ["move it to five pm", ["17:00"]],
    // Names
    ["Dr Das ke saath das baje", ["10:00", "22:00"]],
    ["Dr Das paanch baje", ["05:00", "17:00"]],
  ];
  for (const [text, options] of cases) {
    it(`${JSON.stringify(text)} → ${options.join(" or ")}`, () => assert.deepEqual(timeOptions(norm(text).time), options));
  }
  it("the date is still read beside a number word", () => {
    assert.deepEqual(norm("कल शाम चार बजे"), { ...norm("कल शाम 4 बजे"), plain: "कल शाम चार बजे" });
  });

  const unread = [
    "chaar paanch baje", "teen ya chaar baje", "teen se chaar baje", "4 paanch baje", "saadhe teen ghante", "kal shaam saadhe teen ghante", "teen sau",
    "half past four pm", "quarter to five pm", "ten minutes to five pm", "twenty five baje", "dedh baje", "five", "kal saadhe teen", "sava 10 ghante",
    "teen baje pandrah minute", "chaar bajkar tees minute", "at five thirty", "Dr Das ke saath kal", "Dr Nau ke saath kal", "Das ke saath book karo", "kal book kar do",
    "बुक कर दो", "what can you do", "one appointment please", "at one clinic",
  ];
  for (const text of unread) it(`${JSON.stringify(text)} → no time, so it is asked`, () => assert.equal(norm(text).time, null));

  it("the message the model sees is not rewritten", () => assert.equal(norm("Dr Das ke saath das baje").plain, "dr das ke saath das baje"));

  it("a 500-character message is read quickly", () => {
    const started = Date.now();
    for (const piece of ["paune ", "das ", "15 december ", "at five ", "monday se ", "9"]) norm(piece.repeat(500).slice(0, 500));
    assert.ok(Date.now() - started < 500);
  });
});
