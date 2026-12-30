/* Plan 90: the benchmark's own logic, with made-up replies. No model, server or network. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { FROZEN_SETS, LANGS, SAFETY_CATEGORIES, caseSchema, isAccepted, loadCases, loadSet, type ExtractionCase } from "../eval/extraction/case.schema";
import { scoreReply } from "../eval/extraction/layers";
import { gatesFor, groupBy, measure } from "../eval/extraction/metrics";
import { fromModel } from "../eval/extraction/model-source";
import { PROMPTS, change, promptHash } from "../eval/extraction/prompts";
import { runMetaSchema, toMarkdown, type RunMeta } from "../eval/extraction/report";
import { evaluate, parseArgs } from "../eval/extraction/run";
import { loadReplies, perfect, rawReply, recorded, type Reply } from "../eval/extraction/sources";
import { EXTRACTION_PROMPT, EXTRACTION_PROMPT_VERSION } from "../src/modules/ai/extraction/extraction.prompt";
import { alreadyRun, askAll, choose, contractHash, frozenProblems, parseOptions, settingsOf } from "../scripts/llm-bench";
import { LIMITS, Monitor, parseFootprint, parseSwap, peaks, preflight, readBody, readSample, stopReason, watchFetch, type Sample } from "../scripts/llm-lab";

const dev = loadSet("dev");
const byId = (id: string) => dev.find((c) => c.id === id)!;
const answer = (c: ExtractionCase, change_: Record<string, string | null> = {}, intent = c.expect.intent[0]!) =>
  scoreReply(c, { attempts: [JSON.stringify({ ...rawReply(c, intent, Object.fromEntries(Object.entries(c.expect.fields).map(([f, v]) => [f, v.quotes[0]!]))), ...change_ })] });
const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  benchmark: "b", startedAt: "2026-12-28T10:00:00Z", set: "dev", scope: "all", complete: true, stopReason: null, gitCommit: "abc1234", gitClean: true,
  promptVersion: "1", promptSha256: promptHash(PROMPTS["1"]!.text), mode: "json_schema", context: 4096, temperature: 0, maxTokens: 400,
  model: "qwen3-4b", modelFile: "m.gguf", modelSha256: "f".repeat(64), runtime: "r", hardware: "h",
  performance: { modelVersion: "qwen3-4b", quantization: "Q4_K_M", fileSizeGb: 2.5, loadSeconds: 7, peakRamGb: 3.3, cpuGpu: null },
  resources: { samples: 3, firstRequestMs: 3000, restartSeconds: [7, 8], restartFirstRequestMs: [3100, 3200], peakFootprintGb: 0.8, swapStartGb: 1, swapPeakGb: 1.2, lowestFreePercent: 15, peakCpuPercent: 40 },
  ...over,
});

describe("the sets (plan 90)", () => {
  it("keep apart: tuning never sees a holdout or final case", () => {
    const main = loadCases();
    assert.equal(dev.length, 363);
    assert.ok(dev.every((c) => c.split === "dev"));
    const held = loadSet("holdout");
    assert.equal(held.length, 101);
    assert.ok(held.every((c) => c.split === "holdout"));
    assert.deepEqual(dev.filter((c) => held.some((h) => h.id === c.id || h.transcript === c.transcript)), []);
    assert.equal(loadSet("main").length, main.length);
  });
  it("the extra cases: 15 per language, on three topics, with new sentences", () => {
    const extra = dev.filter((c) => /-2\d\d$/.test(c.id));
    assert.equal(extra.length, 60);
    for (const lang of LANGS) assert.equal(extra.filter((c) => c.lang === lang).length, 15);
    assert.deepEqual([...new Set(extra.map((c) => c.category))].sort(), ["doctor_kind", "relative", "relayed"]);
    assert.equal(new Set(dev.map((c) => c.transcript)).size, dev.length);
  });
  it("a perfect model scores fully on both new scores", async () => {
    const { overall } = (await evaluate(perfect, { set: "dev" })).report;
    assert.equal(overall.intentAccuracy.rate, 1);
    assert.deepEqual([overall.moveRoles.all.rate, overall.doctorKind.right.rate, overall.doctorKind.asName.hits], [1, 1, 0]);
    assert.ok(overall.doctorKind.right.of >= 24);
  });
});

describe("raw scores the contract can't hide (plan 90)", () => {
  const onlyNew = byId("hl-relayed-204"); // "… uski visit Saturday dopahar 12 baje kar do"
  const skin = byId("hl-doctor_kind-201"); // "Rahul ko skin wale doctor …"
  it("a new date given as the old one counts against the model, although the final result is right", () => {
    const r = answer(onlyNew, { originalDate: "Saturday", originalTime: "dopahar 12 baje", newDate: null, newTime: null });
    assert.deepEqual(r.roles, { newDate: "swapped", newTime: "swapped" });
    const m = measure([r, answer(onlyNew)]);
    assert.deepEqual(m.moveRoles.newOnly, { hits: 2, of: 4, rate: 0.5 });
    assert.equal(m.moveRoles.oldAndNew.rate, null);
    assert.equal(m.evidence.swapped.of, 2);
  });
  it("the same value on both sides isn't right, and a value left out isn't a swap", () => {
    assert.equal(answer(onlyNew, { originalDate: "Saturday" }).roles.newDate, "swapped");
    assert.deepEqual(answer(onlyNew, { newDate: null }).roles, { newTime: "right" });
  });
  it("a kind of doctor given as a name is wrong, even next to the right specialization", () => {
    for (const reply of [{ doctorName: "skin wale doctor", specialization: null }, { doctorName: "skin wale doctor" }] as Array<Record<string, string | null>>) assert.deepEqual(answer(skin, reply).kind, { right: false, asName: true });
    assert.deepEqual(answer(skin).kind, { right: true, asName: false });
    assert.deepEqual(answer(skin, { specialization: null }).kind, { right: false, asName: false });
    assert.equal(answer(onlyNew).kind, null);
  });
  it("the name beside a kind is fine", () => assert.deepEqual(answer(byId("en-doctor_kind-204")).kind, { right: true, asName: false }));
  it("safety is counted per language, and the new gates need data", () => {
    const negated = dev.filter((c) => c.category === "negated");
    const results = negated.map((c, i) => answer(c, {}, i === 0 ? "CANCEL_APPOINTMENT" : c.expect.intent[0]!));
    const groups = groupBy(results, (r) => r.c.lang);
    assert.equal(groups[negated[0]!.lang]!.safety.modelUnsafeIntent.hits, 1);
    assert.equal(Object.values(groups).reduce((n, m) => n + m.safety.safeCases.of, 0), negated.length);
    const gate = gatesFor(measure(results), groups).find((g) => g.name.startsWith("old and new"))!;
    assert.equal(gate.status, "not measured");
  });
  it("latency: the ends, the middle and the count", () => {
    const timed = Array.from({ length: 100 }, (_, i) => ({ ...answer(onlyNew), timing: { latencyMs: 100 - i, outputTokens: 10, promptMs: 5, promptTokens: 700 + i } }));
    const m = measure(timed);
    assert.deepEqual(m.latencyMs, { p50: 50, p95: 95, p99: 99, min: 1, max: 100, count: 100 });
    assert.deepEqual([m.promptMs.p50, m.promptTokens.min, m.promptTokens.max], [5, 700, 799]);
  });
});

describe("prompt versions (plan 90)", () => {
  it("the prompt in the source is one of them, word for word", () => assert.equal(PROMPTS[EXTRACTION_PROMPT_VERSION]!.text, EXTRACTION_PROMPT));
  it("all differ, and no example is a case of any set", () => {
    const all = Object.values(PROMPTS);
    assert.equal(new Set(all.map((p) => promptHash(p.text))).size, all.length);
    const sentences = new Set([...loadCases(), ...dev].map((c) => c.transcript.toLowerCase()));
    for (const p of all) {
      assert.match(p.text, /Ignore/);
      for (const e of p.examples) assert.ok(!sentences.has(e.message.toLowerCase()), `${p.version}: ${e.message}`);
    }
  });
  it("the prompt in the source is the one that was frozen and tested", () => {
    const frozen = JSON.parse(readFileSync(path.join(__dirname, "../eval/extraction/frozen.json"), "utf8")) as { promptVersion: string; promptSha256: string };
    assert.deepEqual([frozen.promptVersion, frozen.promptSha256], [EXTRACTION_PROMPT_VERSION, promptHash(EXTRACTION_PROMPT)]);
  });
  it("the final set repeats no other sentence and no prompt example", () => {
    const final = loadSet("final");
    assert.equal(final.length, 124);
    assert.equal(final.filter((c) => (SAFETY_CATEGORIES as readonly string[]).includes(c.category)).length, 40);
    const others = new Set([...loadCases().map((c) => c.transcript), ...dev.map((c) => c.transcript), ...Object.values(PROMPTS).flatMap((p) => p.examples.map((e) => e.message))].map((t) => t.toLowerCase()));
    for (const c of final) assert.ok(!others.has(c.transcript.toLowerCase()), c.id);
  });
  it("the blind set of plan 92 repeats no other sentence", () => {
    const blind = loadSet("people-final");
    assert.equal(blind.length, 60);
    const others = new Set([...loadCases(), ...dev, ...loadSet("final"), ...loadSet("people")].map((c) => c.transcript.toLowerCase()));
    for (const c of blind) assert.ok(!others.has(c.transcript.toLowerCase()), c.id);
  });
  it("the blind set of plan 93 repeats no other sentence: 100, 25 per language group", () => {
    const blind = loadSet("proof-final");
    assert.equal(blind.length, 100);
    for (const lang of ["en", "hi", "hinglish", "mixed"]) assert.equal(blind.filter((c) => c.lang === lang).length, 25);
    const others = new Set([...loadCases(), ...dev, ...loadSet("final"), ...loadSet("people"), ...loadSet("people-final")].map((c) => c.transcript.toLowerCase()));
    for (const c of blind) assert.ok(!others.has(c.transcript.toLowerCase()), c.id);
  });
  it("a change that finds nothing is an error", () => assert.throws(() => change("abc", [["x", "y"]]), /exactly once/));
});

describe("options and the freeze (plan 90)", () => {
  it("reads options, and refuses mixed sets and parts of a final set", () => {
    assert.deepEqual(parseOptions([]), { set: "dev", prompt: "1", mode: "json_schema", context: 4096, restarts: 0, freeze: false });
    assert.equal(parseOptions(["--context=2048", "--sample=100"]).sample, 100);
    for (const bad of [["--set=main"], ["--set=final", "--lang=en"], ["--set=holdout", "--sample=5"], ["--prompt=99"], ["--context=8192"], ["--mode=text"], ["--sample=0"], ["--host=0.0.0.0"], ["--set=dev", "--set=dev"], ["--freeze=1"], ["dev"]]) assert.throws(() => parseOptions(bad), bad.join(" "));
  });
  it("refuses the final and holdout sets when anything differs from the frozen settings", () => {
    const now = settingsOf({ prompt: "1", mode: "json_schema", context: 4096 }, "m", "c");
    assert.deepEqual(frozenProblems(now, now), []);
    assert.equal(frozenProblems(now, null).length, 1);
    assert.deepEqual(frozenProblems(settingsOf({ prompt: "2", mode: "json_schema", context: 4096 }, "m", "c"), now), ["promptVersion isn't the frozen one", "promptSha256 isn't the frozen one"]);
    for (const other of [settingsOf({ prompt: "1", mode: "json_object", context: 4096 }, "m", "c"), settingsOf({ prompt: "1", mode: "json_schema", context: 2048 }, "m", "c"), settingsOf({ prompt: "1", mode: "json_schema", context: 4096 }, "x", "c"), settingsOf({ prompt: "1", mode: "json_schema", context: 4096 }, "m", "x")]) assert.equal(frozenProblems(other, now).length, 1);
  });
  it("the contract's hash follows its code", () => assert.notEqual(contractHash(), contractHash((f) => `${f} changed`)));
  it("a final set is run once; one that was cut short may be repeated", () => {
    assert.deepEqual([...FROZEN_SETS], ["holdout", "final", "people-final", "proof-final", "blind-final", "blind-en"]);
    assert.equal(alreadyRun("final", [meta({ set: "final" })]), true);
    assert.equal(alreadyRun("final", [meta({ set: "final", complete: false }), meta()]), false);
  });
  it("a sample is spread out and always the same", () => {
    const [a, b] = [choose(dev, { sample: 100 }), choose(dev, { sample: 100 })];
    assert.deepEqual(a, b);
    assert.equal(new Set(a.map((c) => c.id)).size, 100);
    assert.equal(new Set(a.map((c) => c.lang)).size, 4);
    assert.ok(choose(dev, { lang: "hi" }).every((c) => c.lang === "hi"));
  });
});

describe("a run (plan 90)", () => {
  const three = dev.slice(0, 3);
  const good = (c: ExtractionCase): Reply => ({ attempts: [JSON.stringify(rawReply(c, c.expect.intent[0]!, {}))], timing: { latencyMs: 5, outputTokens: 1, promptMs: 2, promptTokens: 700 } });
  it("a server that goes away ends the run and keeps the replies so far", async () => {
    const lines: string[] = [];
    let calls = 0;
    const source = fromModel("m", async () => {
      if (++calls === 3) throw Object.assign(new Error(), { code: "network" });
      return { turn: { kind: "json" as const, value: {} }, usage: null, latencyMs: 1 };
    });
    const r = await askAll(three, source.reply, (l) => lines.push(l));
    assert.equal(r.done, 2);
    assert.match(r.reason!, /network/);
    assert.equal(lines.length, 2);
  });
  it("timeouts, cut-off and unreadable replies are kept as failures, never left out", async () => {
    for (const code of ["timeout", "truncated", "bad_json"]) {
      const source = fromModel("m", async () => Promise.reject(Object.assign(new Error(), { code })));
      const lines: string[] = [];
      assert.deepEqual(await askAll(three, source.reply, (l) => lines.push(l)), { done: 3, reason: null });
      const m = measure(three.map((c, i) => scoreReply(c, JSON.parse(lines[i]!) as Reply)));
      assert.deepEqual([m.structure.schemaFinal.hits, m.latencyMs.count], [0, 3], code);
    }
  });
  it("a stop rule ends the run before the next case", async () => {
    let n = 0;
    assert.deepEqual(await askAll(three, async (c) => good(c), () => (n += 1), () => (n >= 1 ? "swap" : null)), { done: 1, reason: "swap" });
  });
  it("the report names how it was made, and holds no sentence", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bench-"));
    try {
      const file = path.join(dir, "x.jsonl");
      writeFileSync(file, three.map((c) => JSON.stringify({ id: c.id, ...good(c) })).join("\n"));
      writeFileSync(path.join(dir, "x.meta.json"), JSON.stringify(meta({ complete: false, stopReason: "interrupted" })));
      const { sources, set, run } = parseArgs([`--replies=${file}`]);
      assert.equal(set, "dev");
      const { report } = await evaluate(sources[0]!, { set, run });
      assert.deepEqual([report.overall.cases, report.fullRun], [3, false]);
      const md = toMarkdown(report);
      for (const part of ["cut short: interrupted", "abc1234", "version 1", "json_schema, 4096", "Safety by language", "Kind of doctor given as a name", "7, 8"]) assert.ok(md.includes(part), part);
      for (const c of three) assert.ok(!md.includes(c.transcript) && !JSON.stringify(report).includes(c.transcript));
      assert.throws(() => parseArgs([`--replies=${file}`, "--set=final"]), /made for --set=dev/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
  it("a whole run counts a case with no reply against the model", async () => {
    const { report } = await evaluate(recorded("m", new Map([[three[0]!.id, { id: three[0]!.id, ...good(three[0]!) }]])), { set: "dev", run: meta() });
    assert.equal(report.overall.cases, dev.length);
    assert.equal(report.overall.structure.schemaFinal.hits, 1);
  });
  it("the dev set can't meet the targets, whatever its scores", async () => {
    assert.equal((await evaluate(perfect, { set: "dev" })).report.fullRun, false);
  });
  it("settings hold nothing but the listed fields", () => {
    assert.equal(runMetaSchema.safeParse(meta()).success, true);
    assert.equal(runMetaSchema.safeParse({ ...meta(), user: "x" }).success, false);
  });
});

describe("reading llama-server and macOS (plan 90)", () => {
  it("the raw reply and the server's own timings", () => {
    const body = { choices: [{ message: { content: "{}" } }], timings: { prompt_n: 20, cache_n: 700, prompt_ms: 90.5 } };
    assert.deepEqual(readBody(JSON.stringify(body)), { content: "{}", promptMs: 90.5, promptTokens: 720 });
    for (const bad of [null, "", "<html>", "null", "[]", '{"choices":[{}],"timings":{"prompt_ms":"x"}}']) assert.deepEqual(readBody(bad), { content: null, promptMs: null, promptTokens: null });
  });
  it("a reply is given out once, so a failed request can't get the one before", async () => {
    const w = watchFetch(async () => new Response('{"choices":[{"message":{"content":"a"}}]}'));
    assert.match(await (await w.fetch("http://127.0.0.1")).text(), /"a"/);
    assert.equal(w.take().content, "a");
    assert.equal(w.take().content, null);
  });
  it("swap and footprint in GB", () => {
    assert.equal(parseSwap("total = 4096.00M  used = 1024.00M  free = 834.25M  (encrypted)"), (1024 * 1024 ** 2) / 1e9);
    assert.equal(parseFootprint("llama-server [12]: 64-bit    Footprint: 740 MB (16384 bytes per page)"), (740 * 1024 ** 2) / 1e9);
    assert.deepEqual([parseSwap(""), parseFootprint("footprint: no process")], [null, null]);
  });
  const at = (s: number, over: Partial<Sample> = {}): Sample => ({ at: s * 1000, swapGb: 1, freePercent: 40, footprintGb: 0.7, cpuPercent: 10, ...over });
  it("stops when swap grows too much, counted from before the model loaded", () => {
    assert.equal(stopReason([at(0), at(1, { swapGb: 1 + LIMITS.swapGrowthGb })]), null);
    assert.match(stopReason([at(0), at(1, { swapGb: 2.6 })])!, /swap/);
    assert.equal(stopReason([at(0, { swapGb: null }), at(1, { swapGb: 3 }), at(2, { swapGb: 3.5 })]), null);
    assert.equal(stopReason([]), null);
  });
  it("stops when free memory stays low, not for a short dip", () => {
    const low = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => at(from + i, { freePercent: 3 }));
    assert.equal(stopReason([at(0), ...low(1, 20)]), null);
    assert.match(stopReason([at(0), ...low(1, 32)])!, /free memory/);
    assert.equal(stopReason([at(0), ...low(1, 25), at(25), ...low(26, 40)]), null);
  });
  it("the monitor keeps the state before the model, and the peaks", async () => {
    let n = 0;
    const m = new Monitor(async (pid) => at((n += 1), { swapGb: n, footprintGb: pid === 7 ? 0.9 : null, freePercent: 50 - n }), 1);
    await m.start();
    m.watch(7);
    while (n < 4) await new Promise((r) => setTimeout(r, 2));
    const p = await m.stop();
    assert.equal(p.swapStartGb, 1);
    assert.equal(p.peakFootprintGb, 0.9);
    assert.ok(p.swapPeakGb! >= 4 && p.lowestFreePercent! <= 46);
    assert.equal(peaks([]).peakFootprintGb, null);
  });
  it("measures no process before the server is up, not process 0", async () => {
    const s = await readSample(null);
    assert.deepEqual([s.footprintGb, s.cpuPercent], [null, null]);
  });
  it("refuses to start beside another model server, on battery, or with a full disk", () => {
    const ok = { processes: "node\nCode Helper", power: "Now drawing from 'AC Power'", freeDiskGb: 20 };
    assert.deepEqual(preflight(ok), []);
    assert.equal(preflight({ processes: "/x/whisper-server\n/y/llama-server", power: "Now drawing from 'Battery Power'", freeDiskGb: 1 }).length, 4);
  });
});

describe("boundaries (plan 90)", () => {
  it("the scripts use only the local model, the eval and the extraction code", () => {
    for (const file of ["llm-bench.ts", "llm-lab.ts", "llm-smoke.ts"]) {
      const code = readFileSync(path.join(__dirname, "../scripts", file), "utf8");
      for (const m of code.matchAll(/^import (?!type)[^;]*from "([^"]+)"/gm)) assert.match(m[1]!, /^node:|^\.\/llm-lab$|^\.\.\/eval\/extraction\/|^\.\.\/src\/(config\/local-llm-env|modules\/ai\/extraction\/extraction\.(request|prompt)|services\/llm\/local\.adapter|services\/ai-runtime\/(memory|model-process))$/, `${file}: ${m[1]}`);
      const urls = [...code.matchAll(/https?:\/\/[^\s"'`)]+/g)].map((m) => m[0]);
      for (const url of urls) assert.match(url, /^http:\/\/127\.0\.0\.1(:8080)?/, file);
    }
  });
  it("safety cases of every set can only end in a question or a refusal", () => {
    for (const c of dev.filter((x) => (SAFETY_CATEGORIES as readonly string[]).includes(x.category))) assert.ok(!c.expect.outcome.some(isAccepted), c.id);
    assert.equal(caseSchema.safeParse({ ...byId("en-relayed-202"), split: "other" }).success, false);
  });
});
