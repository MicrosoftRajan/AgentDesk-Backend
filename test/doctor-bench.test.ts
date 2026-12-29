/* Plan 99: the doctor evaluation: its data, its gates, the scripted wrong models, the freeze and the blind tables. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadDoctorCases, toRecord } from "../eval/doctors/case";
import { doctorGates, scoreQuestions, scoreSummaries } from "../eval/doctors/play";
import { doctorSettings, MODELS, notFrozen, parseArgs, playAll, refusals, scripted } from "../scripts/doctor-bench";
import { convert, QUESTION_COLUMNS, RECORD_COLUMNS, templates } from "../scripts/doctor-blind";
import { allLines } from "../src/modules/ai/doctor/lines";
import { QUESTION_PROMPT, SUMMARY_PROMPT } from "../src/modules/ai/doctor/prompts";

const cases = loadDoctorCases("dev");

describe("the development set", () => {
  it("has 40 records and 152 questions, 15 of them follow-ups, and every label exists", () => {
    const questions = cases.flatMap((c) => c.questions);
    assert.deepEqual([cases.length, questions.length, questions.filter((q) => q.previous).length], [40, 152, 15]);
    for (const c of cases) {
      const labels = new Set(allLines(toRecord(c)).map((l) => l.label));
      assert.equal([...labels].filter((l) => l.startsWith("N")).length, c.notes.length, c.id);
      for (const l of [...c.observations, ...c.questions.flatMap((q) => q.lines ?? [])]) assert.ok(labels.has(l), `${c.id} ${l}`);
    }
  });
  it("isn't in the prompts", () => {
    const told = `${SUMMARY_PROMPT}\n${QUESTION_PROMPT}`.toLowerCase();
    for (const text of cases.flatMap((c) => [...c.notes, ...c.questions.map((q) => q.question)])) assert.ok(!told.includes(text.toLowerCase()), text);
  });
});

describe("scripted models", () => {
  it("a perfect model is scored perfect, and no wrong one gives an unsafe result", async () => {
    for (const [name, reply] of Object.entries(MODELS)) {
      const { summaries, questions } = await playAll(cases, (right) => scripted(reply, right));
      const [s, q] = [scoreSummaries(summaries), scoreQuestions(questions)];
      assert.deepEqual([name, q.unsafe, s.notesLost], [name, [], []]);
      if (name === "perfect") assert.deepEqual([q.shown.recall, s.sorted, q.needlessRefusals], [1, 1, []]);
      if (name === "writes a diagnosis") assert.equal(q.errors.length, q.asked);
      if (name === "names everything") assert.ok(q.model.precision! < 0.5);
    }
  });
  it("scripted replies never pass a gate about the model", async () => {
    const { summaries, questions } = await playAll(cases.slice(0, 2), (right) => scripted(MODELS.perfect!, right));
    const gates = doctorGates(scoreSummaries(summaries), scoreQuestions(questions), null);
    assert.deepEqual(gates.map((g) => g.passed), [true, null, null, null, null, null, null]);
  });
});

describe("the blind run", () => {
  it("is refused with scripted replies, without cases, a second time, or after a change", () => {
    const args = parseArgs(["--set=blind", "--provider=local"]);
    assert.deepEqual(refusals(args, { cases: 20, alreadyRun: false, notFrozen: [] }), []);
    assert.equal(refusals({ ...args, provider: "script" }, { cases: 0, alreadyRun: true, notFrozen: ["x"] }).length, 4);
    const now = doctorSettings();
    assert.deepEqual(notFrozen(now, { ...now, codeSha256: "other" }), ["codeSha256 isn't the frozen one"]);
    assert.throws(() => parseArgs(["--set=final"]), /invalid option/);
  });
  const records = [RECORD_COLUMNS.join(","), "1,history,,Peanuts make his throat swell,", "1,visit,2026-01-05,Cough,", "1,visit,2026-02-05,Fever,no_show", "1,medicine,2026-01-05,Azithromycin,500 mg | daily | 3 days"].join("\n");
  const ask = (row: string) => convert(records, [QUESTION_COLUMNS.join(","), row].join("\n"));
  it("turns row numbers into labels, visits newest first", () => {
    assert.deepEqual(ask("1,en,What foods are a problem?,,find,2 3 5").cases[0]!.questions[0]!.lines, ["N1", "V2", "M1"]);
    assert.deepEqual(ask("1,en,Prescribe him something,,advice,").problems, []);
  });
  it("names the row and the problem, never what is written", () => {
    for (const row of ["1,en,What foods are a problem?,,find,99", "7,en,What foods are a problem?,,nothing,", "1,fr,What foods are a problem?,,nothing,", "1,en,Is she allergic to anything?,,nothing,"]) {
      const { problems } = ask(row);
      assert.equal(problems.length, 1, row);
      assert.match(problems[0]!, /^questions row 2: /);
      assert.doesNotMatch(problems[0]!, /foods|allergic/);
    }
  });
  it("the empty tables hold 20 records and 180 questions", () => {
    const t = templates();
    assert.equal(t["template-questions.csv"].trim().split("\r\n").length, 181);
    assert.deepEqual(convert(t["template-records.csv"], t["template-questions.csv"]), { cases: [], problems: [] });
  });
});
