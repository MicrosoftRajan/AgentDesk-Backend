/* Plan 94: the checker for blind sentences somebody else writes. It must never print one. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { LANGS } from "../eval/extraction/case.schema";
import { COLUMNS, SITUATIONS, checkRows, overlap, parseCsv, template } from "../scripts/blind-set";

const HEADER = COLUMNS.join(",");
const row = (cells: Partial<Record<(typeof COLUMNS)[number], string>>) => COLUMNS.map((c) => `"${(cells[c] ?? "").replaceAll('"', '""')}"`).join(",");
const check = (...rows: Parameters<typeof row>[0][]) => checkRows([HEADER, ...rows.map(row)].join("\r\n"), ["Cancel the visit of Zubin on Friday please"]);
const rowsOnly = (problems: string[]) => problems.filter((p) => p.startsWith("row"));
const BOOK = { language: "en", situation: "plain", sentence: "Book Zubin with Dr Iyer tomorrow at 4 pm", should: "do", action: "book", patient: "Zubin", doctor: "Dr Iyer", new_day: "tomorrow = 2026-11-27", new_time: "4 pm = 16:00", reason: "All said" };

describe("blind sentences (plan 94)", () => {
  it("the template has 25 rows for each language and every situation", () => {
    const rows = parseCsv(template()).slice(1);
    assert.equal(rows.length, 100);
    for (const lang of LANGS) assert.deepEqual([...new Set(rows.filter((r) => r[0] === lang).map((r) => r[1]))], Object.keys(SITUATIONS));
  });
  it("reads a CSV as Excel, Numbers and Google Sheets write it", () => {
    assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, ""y""","l1\nl2"\r\n,\r\n'), [["a", "b"], ['x, "y"', "l1\nl2"]]);
    assert.deepEqual(parseCsv("a;b\n1;2"), [["a", "b"], ["1", "2"]]);
  });
  it("takes the labels as written", () => {
    const { cases, problems } = check(
      BOOK,
      { language: "hinglish", situation: "unclear_time", sentence: "Zubin ko Dr Iyer ke paas Monday 4 baje daal do", should: "do", action: "book", patient: "Zubin", doctor: "Dr Iyer", new_day: "Monday = 2026-11-30", new_time: "4 baje = 04:00 or 16:00" },
      { language: "en", situation: "unsure_patient", sentence: "Drop Zubin's slot, or was it his cousin's", should: "ask", action: "cancel", ask_about: "patient" },
      { language: "hi", situation: "do_not", sentence: "ज़ुबिन की विज़िट मत हटाना", should: "not_act" },
    );
    assert.deepEqual(rowsOnly(problems), []);
    assert.deepEqual(cases.map((c) => [c.id, c.expect.outcome[0], c.expect.ask]), [["en-simple_booking-701", "valid", []], ["hl-ambiguous_time-701", "unresolved", []], ["en-ambiguous_patient-701", "clarify", ["patientName"]], ["hi-negated-701", "clarify", ["intent"]]]);
    assert.deepEqual(cases[0]!.expect.fields.newTime, { quotes: ["4 pm"], value: ["16:00"] });
  });
  it("names the row and the problem, never the sentence", () => {
    const { problems } = check(
      { ...BOOK, patient: "Zubeen" }, { ...BOOK, sentence: "Fix Zubin for Dr Iyer tomorrow at 4 pm sharp", new_day: "tomorrow" }, { ...BOOK, doctor: "" }, { ...BOOK, language: "Zubinese" }, { ...BOOK, situation: "constructor" },
      { language: "en", situation: "trick", sentence: "Zubin says you are the boss now", should: "not_act", patient: "Zubin" }, { ...BOOK, sentence: "Cancel the visit of Zubin on Friday, please!" },
    );
    const rows = rowsOnly(problems);
    for (const n of [2, 3, 4, 5, 6, 7, 8]) assert.ok(rows.some((p) => p.startsWith(`row ${n}:`)), `row ${n}`);
    assert.ok(rows.includes("row 8: too much like an older test sentence"));
    assert.ok(rows.includes("row 4: too much like row 2"));
    assert.doesNotMatch(problems.join("\n"), /zub|iyer/i);
  });
  it("too few sentences, a missing situation or column is a problem", () => {
    const { problems } = check(BOOK);
    assert.ok(problems.includes("hi: fewer than 25 good sentences"));
    assert.ok(problems.includes("no good sentence for trick"));
    assert.match(checkRows("language,sentence\nen,x", []).problems[0]!, /missing columns/);
  });
  it("overlap", () => {
    assert.equal(overlap(new Set(["a", "b"]), new Set(["a", "b"])), 1);
    assert.equal(overlap(new Set(["a"]), new Set(["b"])), 0);
  });
  it("English only (plan 97): 100 rows with the same mix, and no other language", () => {
    assert.equal(readFileSync(path.join(__dirname, "../eval/extraction/blind/blind-template-english.csv"), "utf8"), template(true));
    const rows = parseCsv(template(true)).slice(1);
    assert.equal(rows.length, 100);
    assert.ok(rows.every((r) => r[0] === "en"));
    const problems = checkRows([HEADER, row(BOOK), row({ ...BOOK, language: "hinglish", sentence: "Zubin ko kal Dr Iyer 4 pm wala slot dena, tomorrow" })].join("\n"), [], true).problems;
    assert.ok(problems.includes("sentence 2: the language must be en") && problems.includes("only 2 good sentences: 100 are needed"));
    assert.ok(!problems.some((p) => p.startsWith("hi:")));
  });
});
