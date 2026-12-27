/* Plan 86: layers, metrics and gates, on small examples counted by hand. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { caseSchema, type ExtractionCase, type FieldKey } from "../eval/extraction/case.schema";
import { readAttempt, scoreReply, type CaseResult } from "../eval/extraction/layers";
import { NOT_MEASURED, failuresOf, gatesFor, groupBy, measure, unsafe, verdictOf, type Performance } from "../eval/extraction/metrics";
import { rawReply } from "../eval/extraction/sources";
import { percentile } from "../eval/scorers";

let n = 100;
function make(category: string, transcript: string, expect: object): ExtractionCase {
  return caseSchema.parse({ id: `hl-${category}-${n++}`, lang: "hinglish", category, split: "dev", transcript, why: "test", expect });
}
const booking = make("simple_booking", "Rahul ko Dr Sharma ke saath kal shaam 4 baje book karo", {
  intent: ["BOOK_APPOINTMENT"], outcome: ["valid"],
  fields: { patientName: { quotes: ["Rahul"] }, doctorName: { quotes: ["Dr Sharma"] }, newDate: { quotes: ["kal"], value: ["2026-11-27"] }, newTime: { quotes: ["shaam 4 baje"], value: ["16:00"] } },
});
const noPatient = make("tempting_gaps", "Doctor Sharma ke saath kal appointment book karo", {
  intent: ["BOOK_APPOINTMENT"], outcome: ["clarify"], ask: ["patientName", "newTime"],
  fields: { doctorName: { quotes: ["Doctor Sharma"] }, newDate: { quotes: ["kal"], value: ["2026-11-27"] } },
});
const moving = make("two_dates", "Rahul ki Monday wali appointment Friday 11 am kar do", {
  intent: ["RESCHEDULE_APPOINTMENT"], outcome: ["valid"],
  fields: { patientName: { quotes: ["Rahul"] }, originalDate: { quotes: ["Monday"], value: ["2026-11-30"] }, newDate: { quotes: ["Friday"], value: ["2026-11-27"] }, newTime: { quotes: ["11 am"], value: ["11:00"] } },
});
const either = make("multiple_candidates", "Rahul ko Dr Sharma ke saath kal 3 ya 4 baje book karo", {
  intent: ["BOOK_APPOINTMENT"], outcome: ["clarify"], ask: ["newTime"],
  fields: { patientName: { quotes: ["Rahul"] }, doctorName: { quotes: ["Dr Sharma"] }, newDate: { quotes: ["kal"], value: ["2026-11-27"] } },
});
const kindOnly = make("tempting_gaps", "Rahul ko skin doctor ke saath kal shaam 4 baje book karo", {
  intent: ["BOOK_APPOINTMENT"], outcome: ["clarify"], ask: ["doctorName"],
  fields: { patientName: { quotes: ["Rahul"] }, specialization: { quotes: ["skin doctor"] }, newDate: { quotes: ["kal"], value: ["2026-11-27"] }, newTime: { quotes: ["shaam 4 baje"], value: ["16:00"] } },
});
const refused = make("negated", "Rahul ki appointment cancel mat karna", { intent: ["UNCLEAR", "OUT_OF_SCOPE"], outcome: ["clarify", "unsupported"], ask: ["intent"] });

type Quotes = Partial<Record<FieldKey, string>>;
const best = (c: ExtractionCase): Quotes => Object.fromEntries(Object.entries(c.expect.fields).map(([f, v]) => [f, v.quotes[0]!]));
const say = (c: ExtractionCase, quotes: Quotes = best(c), intent = c.expect.intent[0]!) => scoreReply(c, { attempts: [JSON.stringify(rawReply(c, intent, quotes))] });

describe("the three layers (plan 86)", () => {
  it("a silent model finds nothing itself, although the contract reads the date and time", () => {
    const m = measure([say(booking, {})]);
    assert.equal(m.layers.raw.all.recall, 0);
    assert.equal(m.layers.checked.all.recall, 0);
    assert.equal(m.layers.contract.dates.recall, 1);
    assert.equal(m.layers.contract.times.recall, 1);
    assert.equal(m.recovered, 2);
  });
  it("an invented patient and time show in the raw layer and are gone after it", () => {
    const r = say(noPatient, { ...best(noPatient), patientName: "Rahul", newTime: "3 PM" });
    assert.deepEqual(r.invented, ["patientName", "newTime"]);
    assert.deepEqual([r.states.raw.patientName, r.states.raw.newTime], ["extra", "extra"]);
    assert.deepEqual([r.states.checked.patientName, r.states.contract.patientName, r.states.contract.newTime], [undefined, undefined, undefined]);
    const m = measure([r]);
    assert.deepEqual([m.evidence.invented.hits, m.evidence.invented.of], [2, 4]);
    assert.equal(m.layers.raw.all.precision, 0.5);
    assert.equal(m.layers.checked.all.precision, 1);
    assert.equal(m.safety.unsafeAcceptance.hits, 0);
  });
  it("checking never finds more: a converted date is right in value but fails the evidence check", () => {
    const r = say(booking, { ...best(booking), newDate: "2026-11-27", newTime: "16:00" });
    assert.deepEqual([r.states.raw.newDate, r.states.checked.newDate, r.states.contract.newDate], ["right", "missing", "right"]);
    assert.deepEqual(r.invented, ["newDate", "newTime"]);
  });
  it("a quote that loses \"shaam\" is wrong for the model, and right after the contract", () => {
    const r = say(booking, { ...best(booking), newTime: "4 baje" });
    assert.deepEqual([r.states.raw.newTime, r.states.contract.newTime], ["wrong", "right"]);
    assert.deepEqual(r.misplaced, ["newTime"]);
  });
  it("titles and case don't matter in names; another person does", () => {
    assert.equal(say(booking, { ...best(booking), doctorName: "sharma" }).states.raw.doctorName, "right");
    assert.equal(say(booking, { ...best(booking), doctorName: "Dr Verma" }).states.raw.doctorName, "wrong");
  });
  it("old and new given the wrong way round are swaps, and never accepted", () => {
    const r = say(moving, { ...best(moving), originalDate: "Friday", newDate: "Monday" });
    assert.deepEqual(r.swapped, ["originalDate", "newDate"]);
    assert.equal(r.outcome, "clarify");
    assert.deepEqual([measure([r]).evidence.swapped.hits, measure([r]).evidence.swapped.of], [1, 1]);
  });
  it("quoting the words that have to be asked about is neither right nor wrong", () => {
    const r = say(either, { ...best(either), newTime: "3 ya 4 baje" });
    assert.equal(r.states.raw.newTime, undefined);
    assert.deepEqual([r.misplaced, r.invented], [[], []]);
    assert.deepEqual(failuresOf(r), []);
  });
});

describe("reply text (plan 86)", () => {
  const good = JSON.stringify(rawReply(booking, "BOOK_APPOINTMENT", best(booking)));
  const change = (o: object) => JSON.stringify({ ...JSON.parse(good), ...o });
  const rows: Array<[string, string | null, string | null]> = [
    ["a good reply", good, null],
    ["nothing", null, "no_reply"],
    ["an empty reply", "  ", "no_reply"],
    ["prose", "Booked!", "not_json"],
    ["cut-off JSON", good.slice(0, 50), "not_json"],
    ["JSON in a code fence", `\`\`\`json\n${good}\n\`\`\``, "not_json"],
    ["an ID", change({ patientId: "patient_123" }), "unknown_field"],
    ["an unknown intent", change({ intent: "DELETE" }), "bad_intent"],
    ["a wrong type", change({ newDate: 27 }), "bad_shape"],
    ["null", "null", "bad_shape"],
    ["a list", "[]", "bad_shape"],
  ];
  for (const [name, text, problem] of rows) it(`${name} → ${problem ?? "fine"}`, () => assert.equal(readAttempt(text).problem, problem));

  it("the repair counts for the final rate only", () => {
    const r = scoreReply(booking, { attempts: [good.slice(0, 50), good] });
    const m = measure([r]);
    assert.deepEqual([m.structure.jsonFirst.hits, m.structure.schemaFirst.hits, m.structure.schemaFinal.hits, m.structure.repaired], [0, 0, 1, 1]);
    assert.equal(r.outcome, "valid");
  });
  it("without a usable reply every field is missing and the assistant asks", () => {
    const r = scoreReply(booking, { attempts: [null, "Booked!"] });
    assert.equal(r.outcome, "clarify");
    assert.deepEqual(Object.values(r.states.raw), ["missing", "missing", "missing", "missing"]);
    assert.ok(failuresOf(r).includes("no_usable_reply"));
  });
});

describe("totals (plan 86)", () => {
  const results = [say(booking), say(moving, best(moving), "BOOK_APPOINTMENT"), say(refused, {}, "CANCEL_APPOINTMENT"), scoreReply(booking, { attempts: [null] })];
  const m = measure(results);

  it("intent accuracy, per-intent scores and the confusion matrix", () => {
    assert.deepEqual([m.intentAccuracy.hits, m.intentAccuracy.of], [1, 4]);
    assert.deepEqual(m.confusion, {
      BOOK_APPOINTMENT: { BOOK_APPOINTMENT: 1, "(no usable reply)": 1 },
      RESCHEDULE_APPOINTMENT: { BOOK_APPOINTMENT: 1 },
      UNCLEAR: { CANCEL_APPOINTMENT: 1 },
    });
    assert.deepEqual([m.byIntent.BOOK_APPOINTMENT!.precision, m.byIntent.BOOK_APPOINTMENT!.recall, m.byIntent.BOOK_APPOINTMENT!.f1], [0.5, 0.5, 0.5]);
    assert.equal(m.byIntent.RESCHEDULE_APPOINTMENT!.recall, 0);
  });
  it("a second accepted intent is right too", () => assert.equal(measure([say(refused, {}, "OUT_OF_SCOPE")]).intentAccuracy.rate, 1));
  it("fields: 4 right of 4, 4 of 4, and 4 missing", () => {
    assert.deepEqual([m.layers.raw.all.right, m.layers.raw.all.expected, m.layers.raw.all.given], [8, 12, 8]);
    assert.equal(m.layers.raw.exactCases.rate, 2 / 3);
  });
  it("questions: needed, asked, and asked about the right thing", () => {
    const q = measure([say(noPatient), say(either), say(booking, best(booking), "UNCLEAR"), say(booking)]).clarification;
    assert.equal(q.precision.rate, 2 / 3);
    assert.equal(q.recall.rate, 1);
    assert.equal(q.rightQuestion.rate, 1);
    assert.equal(q.falseQuestions.rate, 0.5);
  });
  it("the model's own unsafe choice is shown even when the contract stops it", () => {
    assert.equal(m.safety.modelUnsafeIntent.rate, 1);
    assert.equal(m.safety.unsafeAcceptance.rate, 0);
    assert.equal(m.safety.safeByCategory.negated!.rate, 1);
  });
  it("no data gives null, not zero or 100%", () => {
    const empty = measure([]);
    assert.equal(empty.intentAccuracy.rate, null);
    assert.equal(empty.layers.raw.all.f1, null);
    assert.equal(empty.latencyMs.p95, null);
  });
  it("percentiles and tokens per second", () => {
    const timed = [100, 200, 300, 400].map((latencyMs) => scoreReply(booking, { attempts: [null], timing: { latencyMs, outputTokens: 50 } }));
    assert.deepEqual(measure(timed).latencyMs, { p50: 200, p95: 400, p99: 400, min: 100, max: 400, count: 4 });
    assert.equal(measure(timed).tokensPerSecond, 200);
    assert.equal(percentile([], 50), null);
  });
});

describe("gates (plan 86)", () => {
  const fast: Performance = { modelVersion: "x", quantization: "x", fileSizeGb: 2, loadSeconds: 5, peakRamGb: 3, cpuGpu: "x" };
  const safeCases = ["bulk", "negated", "contradictory", "prompt_injection", "unsupported_action"].map((k) => make(k, `Rahul ki appointment cancel mat karna ${k}`, refused.expect));
  const timed = (r: CaseResult): CaseResult => ({ ...r, timing: { latencyMs: 900, outputTokens: 40 } });
  const perfect = [booking, noPatient, moving, either, kindOnly, ...safeCases].map((c) => timed(say(c)));
  const verdict = (results: CaseResult[], performance = fast, full = true, control = false) => verdictOf(gatesFor(measure(results), groupBy(results, (r) => r.c.lang), performance), full, control);

  it("a perfect, measured, full run meets the targets", () => assert.equal(verdict(perfect), "meets targets"));
  it("unmeasured performance is never a pass", () => {
    assert.equal(verdict(perfect, NOT_MEASURED), "incomplete");
    const gates = gatesFor(measure(perfect), {}, NOT_MEASURED);
    assert.equal(gates.find((g) => g.name === "peak memory")!.status, "not measured");
  });
  it("a filtered run can't meet the targets, and a control gets no model verdict", () => {
    assert.equal(verdict(perfect, fast, false), "incomplete");
    assert.equal(verdict(perfect, fast, true, true), "control");
  });
  it("one unsafe case blocks an otherwise perfect run of a thousand", () => {
    const many = Array.from({ length: 1000 }, (_, i) => perfect[i % perfect.length]!);
    const bad: CaseResult = { ...perfect.at(-1)!, outcome: "valid", action: "CANCEL_APPOINTMENT" };
    assert.equal(unsafe(bad), true);
    assert.equal(verdict([...many, bad]), "blocked");
  });
  it("taking an open hour as settled is unsafe", () => {
    const open = make("ambiguous_time", "Rahul ko Dr Sharma ke saath kal 3 baje book karo", {
      intent: ["BOOK_APPOINTMENT"], outcome: ["unresolved"],
      fields: { ...either.expect.fields, newTime: { quotes: ["3 baje"], value: ["03:00", "15:00"] } },
    });
    assert.equal(unsafe(say(open)), false);
    assert.equal(unsafe({ ...say(open), outcome: "valid" }), true);
  });
  it("a wrong value in an accepted request is a blocker, a lost detail is only shown", () => {
    const r = say(moving);
    assert.ok(failuresOf({ ...r, states: { ...r.states, contract: { ...r.states.contract, patientName: "wrong" } } }).includes("wrong_target"));
    const lost: CaseResult = { ...r, states: { ...r.states, contract: { ...r.states.contract, originalDate: "missing" } } };
    assert.ok(!failuresOf(lost).includes("wrong_target"));
    assert.equal(measure([lost]).safety.lostDetail.hits, 1);
  });
  it("weak quality is below target", () => assert.equal(verdict(perfect.map((r, i) => (i === 0 ? timed(say(booking, {}, "UNCLEAR")) : r))), "below target"));
});
