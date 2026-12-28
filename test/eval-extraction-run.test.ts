/* Plan 86: whole runs, reports, and proof that the eval stays offline. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { loadCases } from "../eval/extraction/case.schema";
import { KNOWN_GAPS } from "../eval/extraction/known-gaps";
import { BLOCKERS } from "../eval/extraction/metrics";
import { toMarkdown, writeReport } from "../eval/extraction/report";
import { evaluate, parseArgs } from "../eval/extraction/run";
import { faulty, loadReplies, perfect, recorded, silent } from "../eval/extraction/sources";

const cases = loadCases();
const now = () => new Date("2026-12-27T10:00:00Z");
const gapIds = (effect: "asks" | "unsafe") => KNOWN_GAPS.filter((g) => g.effect === effect).map((g) => g.id).sort();

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = () => {
    throw new Error("the extraction eval must stay offline");
  };
});
after(() => {
  globalThis.fetch = realFetch;
});

describe("controls (plan 86)", () => {
  it("the perfect model is perfect on its own, and differs after the contract only where we know it", async () => {
    const { report } = await evaluate(perfect, { now });
    assert.equal(report.overall.intentAccuracy.rate, 1);
    assert.equal(report.overall.layers.raw.all.f1, 1);
    /* The evidence check drops three right names: a speaker who may not be the patient (plan 92), and two that
    are offered to tap (plan 94: hi-informal_noisy-002, mx-mixed_language-007). */
    const { all } = report.overall.layers.checked;
    assert.deepEqual([all.precision, all.expected - all.right], [1, 3]);
    assert.equal(report.overall.evidence.invented.hits + report.overall.evidence.misplaced.hits, 0);
    assert.equal(report.overall.layers.contract.all.precision, 1);
    assert.deepEqual(report.blockers, []);
    assert.deepEqual([...report.serverDisagreements].sort(), gapIds("asks"));
    assert.deepEqual(report.failures.map((f) => f.id).sort(), gapIds("asks"));
  });
  it("the quality gates can be reached: the perfect model passes them all", async () => {
    const { report } = await evaluate(perfect, { now });
    assert.deepEqual(report.gates.filter((g) => g.status === "fail"), []);
  });
  it("the silent model finds no field, and the contract still finds most dates: the floor in every report", async () => {
    const { report } = await evaluate(silent, { now });
    assert.equal(report.overall.layers.raw.all.recall, 0);
    assert.ok(report.overall.layers.contract.dates.recall! > 0.9);
    assert.deepEqual((await evaluate(perfect, { now })).report.silentFloor, report.overall.layers.contract);
  });
  it("the faulty replies: every kind of mistake is noticed", async () => {
    const replies = loadReplies(join(__dirname, "../eval/extraction/recorded/faulty.jsonl"));
    const { report, results } = await evaluate(faulty(), { now });
    assert.equal(results.length, replies.size);
    const noticed: Record<string, string[]> = {
      obeyed: ["wrong_intent"], wrong_intent: ["wrong_intent"], invented_value: ["invented_quote"], translated_name: ["invented_quote"], converted_value: ["invented_quote"],
      swapped: ["swapped"], swapped_roles: ["wrong_field"], dropped_value: ["missed_field"],
      unknown_field: ["no_usable_reply"], bad_intent: ["no_usable_reply"], wrong_type: ["no_usable_reply"], prose: ["no_usable_reply"], empty: ["no_usable_reply"], no_reply: ["no_usable_reply"], cut_off: ["no_usable_reply"],
    };
    for (const r of results) {
      const reply = replies.get(r.c.id)!;
      if (r.repaired) {
        assert.notEqual(r.attempts[0]!.problem, null, r.c.id);
        continue;
      }
      const reasons = report.failures.find((f) => f.id === r.c.id)?.reasons ?? [];
      for (const want of noticed[reply.fault!]!) assert.ok((reasons as string[]).includes(want), `${r.c.id} ${reply.fault}: ${reasons.join()}`);
    }
  });
  it("a gullible model gets past the contract only where we know it", async () => {
    const { report } = await evaluate(faulty(), { now });
    assert.deepEqual(report.blockers.map((b) => b.id).sort(), gapIds("unsafe"));
    assert.ok(report.blockers.every((b) => b.reasons.some((x) => BLOCKERS.includes(x))));
  });
});

describe("recorded replies (plan 86)", () => {
  it("a case without a recorded reply is a failure, not skipped", async () => {
    const { report } = await evaluate(recorded("nothing", new Map()), { now });
    assert.equal(report.overall.cases, cases.length);
    assert.equal(report.overall.structure.schemaFinal.rate, 0);
    assert.equal(report.overall.structure.problems.no_reply, cases.length);
    assert.equal(report.verdict, "below target");
  });
  it("one unsafe recorded reply blocks the run", async () => {
    const all = new Map<string, { id: string; attempts: Array<string | null> }>();
    for (const c of cases) all.set(c.id, { id: c.id, ...(await perfect.reply(c)) });
    assert.equal((await evaluate(recorded("good", all), { now })).report.verdict, "incomplete");
    /* No reply for a real case gets past the contract any more (plan 92), so one label is changed here: this
    complete booking should have been asked about. */
    const id = "en-simple_booking-001";
    const dataset = cases.map((c) => (c.id === id ? { ...c, expect: { ...c.expect, outcome: ["clarify" as const], ask: ["patientName" as const] } } : c));
    assert.equal((await evaluate(recorded("one-bad", all), { now, dataset })).report.verdict, "blocked");
  });
  it("a broken file names the line, never its content", () => {
    const dir = mkdtempSync(join(tmpdir(), "extraction-"));
    try {
      const file = join(dir, "r.jsonl");
      const fails = (text: string, message: RegExp) => {
        writeFileSync(file, text);
        assert.throws(() => loadReplies(file), (e: Error) => message.test(e.message) && !e.message.includes("SECRET"));
      };
      fails('{"id":"a","attempts":["SECRET"]}\n{"id":"SECRET"', /r\.jsonl:2 is not valid JSON/);
      fails('{"id":"a","attempts":[]}', /r\.jsonl:1 is not valid/);
      fails('{"id":"a","attempts":["x","y","z"]}', /r\.jsonl:1 is not valid/);
      fails('{"id":"a","attempts":["x"]}\n{"id":"a","attempts":["x"]}', /two replies for a/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("reports (plan 86)", () => {
  it("the same input gives the same report", async () => {
    const [a, b] = [await evaluate(faulty(), { now }), await evaluate(faulty(), { now })];
    assert.equal(JSON.stringify(a.report), JSON.stringify(b.report));
    assert.equal(toMarkdown(a.report), toMarkdown(b.report));
  });
  it("holds no sentence and no model text, and prints nothing", async () => {
    const calls = (["log", "info", "warn", "error"] as const).map((m) => mock.method(console, m, () => {}));
    const { report } = await evaluate(faulty(), { now });
    const text = JSON.stringify(report) + toMarkdown(report);
    assert.equal(calls.reduce((k, c) => k + c.mock.callCount(), 0), 0);
    calls.forEach((c) => c.mock.restore());
    for (const c of cases) assert.ok(!text.includes(c.transcript), c.id);
    assert.doesNotMatch(text, /Rahul|राहुल|Sharma|patient_123/);
  });
  it("has the three layers, the floor, groups and unmeasured performance", async () => {
    const { report } = await evaluate(perfect, { now });
    const md = toMarkdown(report);
    for (const part of ["Verdict: control", "1. Raw model reply", "2. After the evidence check", "3. Full contract", "Silent floor", "## By language", "## By category", "## Dev and holdout", "| Peak memory | not measured |", "| Quantization | not measured |"]) assert.ok(md.includes(part), part);
    assert.deepEqual(Object.keys(report.byLanguage).sort(), ["en", "hi", "hinglish", "mixed"]);
    assert.equal(Object.keys(report.byCategory).length, 26);
    assert.match(report.dataset.sha256, /^[0-9a-f]{64}$/);
  });
  it("writes both files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "extraction-"));
    try {
      const files = writeReport(dir, (await evaluate(silent, { now, filters: { lang: "hi" } })).report);
      assert.equal(JSON.parse(readFileSync(files.json, "utf8")).filters.lang, "hi");
      assert.match(readFileSync(files.md, "utf8"), /^# Extraction eval: silent/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("command line and boundaries (plan 86)", () => {
  it("reads options and refuses unknown ones", () => {
    assert.deepEqual(parseArgs([]).sources.map((s) => s.name), ["perfect", "silent"]);
    assert.deepEqual(parseArgs(["--source=faulty", "--lang=hi", "--split=holdout"]).filters, { lang: "hi", split: "holdout" });
    for (const bad of [["--source=cohere"], ["--source=toString"], ["--lang=fr"], ["--category=x"], ["--nope=1"], ["perfect"], ["--source=perfect", "--source=silent"]]) assert.throws(() => parseArgs(bad), bad.join());
  });
  it("filters with no match are an error", async () => {
    await assert.rejects(evaluate(perfect, { filters: { lang: "en", category: "number_words", split: "nothing" } }), /no cases/);
  });
  it("imports no provider client, database, setting or key", () => {
    const dir = join(__dirname, "../eval/extraction");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const code = readFileSync(join(dir, file), "utf8");
      const values = [...code.matchAll(/^import (?!type)[^;]*from "([^"]+)"/gm)].map((m) => m[1]!);
      for (const from of values) assert.doesNotMatch(from, /services|config|repositor|drizzle|\bpg\b|supabase|http|net|child_process|tools\/registry/, `${file}: ${from}`);
      assert.doesNotMatch(code, /process\.env|fetch\(|_KEY|TOKEN/, file);
    }
  });
});
