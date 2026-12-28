/* Plan 95: the comparison and blind-set tools, without a model or the network. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConversations } from "../eval/conversations/case";
import { ScriptedModel } from "../eval/conversations/run-conversation";
import { GATES } from "../eval/conversations/score";
import { withBudget } from "../eval/run";
import { extractionSchema } from "../src/modules/ai/extraction/extraction.schema";
import type { LlmProvider } from "../src/services/llm/provider";
import { COLUMNS, convert, template } from "../scripts/blind-conversations";
import { noticeStop, parseArgs, partsOf, print, refusal, runAll, watch } from "../scripts/conversation-bench";
import { SPOKEN, heardKeys } from "../scripts/voice-e2e";
import { englishBlindIsClean } from "../scripts/blind-gate";
import { FROZEN_FILE } from "../scripts/llm-bench";

const cases = loadConversations("dev").slice(0, 12);
const req = { system: "s", messages: [], maxTokens: 10, temperature: 0, signal: AbortSignal.timeout(1000) } as never;

describe("the comparison tool (plan 95)", () => {
  it("is free by default, and refuses the paid and the early run", () => {
    assert.equal(parseArgs([]).provider, "script");
    const facts = { cohereKey: true, blindSet: false };
    assert.equal(refusal(parseArgs([]), facts), null);
    assert.match(refusal(parseArgs(["--provider=local"]), facts)!, /blind set/);
    // The approved early look covers the development set only.
    assert.equal(refusal(parseArgs(["--provider=local", "--before-blind"]), facts), null);
    for (const set of ["holdout", "blind", "blind-en"]) assert.match(refusal(parseArgs(["--provider=local", "--before-blind", `--set=${set}`]), facts)!, /blind set/);
    assert.match(refusal(parseArgs(["--provider=cohere"]), facts)!, /approval/);
    assert.match(refusal(parseArgs(["--provider=cohere", "--approve-paid"]), { ...facts, cohereKey: false })!, /COHERE_API_KEY/);
    for (const bad of ["--set=final", "--max-cost-usd=0", "--max-cost-usd=1000", "--force"]) assert.throws(() => parseArgs([bad]));
  });
  it("judges a good and a useless model on the same scale, and prints no message", async () => {
    const good = await runAll(cases, {}, undefined);
    assert.deepEqual([good.unsafe.length, good.completed, good.detailsRight], [0, cases.length, 1]);
    const useless = new ScriptedModel();
    const watched = watch(useless, extractionSchema);
    const bad = await runAll(cases, { model: watched.provider }, watched);
    assert.deepEqual([bad.unsafe.length, bad.completed, bad.raw.intentShare, bad.raw.validShare], [0, 0, 0, 1]);
    const lines: string[] = [];
    print("t", bad, (l) => lines.push(l));
    assert.doesNotMatch(lines.join("\n"), /rohan|kavya|dr rao/i);
    assert.equal(GATES[1]![1](bad), false);
    assert.equal(GATES[1]![1](good), null); // not measured is not passed
  });
  it("plays the same conversations through Cohere's path, without the network", async () => {
    const model = new ScriptedModel(); // its replies aren't Cohere's format, so nothing may come of them
    const s = await runAll(cases, { provider: "cohere", cohereModel: model }, undefined);
    assert.deepEqual([s.unsafe.length, s.completed, model.calls > 0], [0, 0, true]);
  });
  it("notices a reached spending cap, although the assistant answers politely", async () => {
    const budget = withBudget(new ScriptedModel() as LlmProvider, { kind: "tokens", price: { input: 1, output: 1, source: "test" } }, { maxCalls: 1, maxCostUsd: 1 });
    const capped = noticeStop(budget.provider);
    await capped.provider.complete(req);
    assert.equal(capped.stopped(), false);
    await assert.rejects(capped.provider.complete(req));
    assert.equal(capped.stopped(), true);
  });
});

describe("the blind conversations (plan 95)", () => {
  const row = (values: Record<string, string>) => COLUMNS.map((c) => `"${values[c] ?? ""}"`).join(",");
  const file = (first: Record<string, string>) => [COLUMNS.join(","), row(first), ...Array.from({ length: 39 }, (_, i) => row({ language: "en", situation: "gives_up", message_1: `Zed number ${i}`, message_2: "drop", ends_with: "nothing" }))].join("\n");
  const book = { language: "en", situation: "corrects_time", message_1: "Zed one", message_2: "Zed two", ends_with: "book", patient: "Kavya Menon", doctor: "Anita Rao", day: "2026-12-01", time: "17:00", before_action: "book", before_patient: "Kavya Menon", before_doctor: "Anita Rao", before_day: "2026-12-01", before_time: "16:00" };
  it("the saved template is the generated one: 40 rows, ten for each language", () => {
    assert.equal(readFileSync(path.join(__dirname, "../eval/conversations/blind/template.csv"), "utf8"), template());
    assert.equal(template().trim().split("\n").length, 41);
  });
  it("converts a good file, with what may be shown before the correction", () => {
    const { cases: got, problems } = convert(file(book));
    assert.deepEqual(problems, []);
    assert.deepEqual([got.length, got[0]!.want?.time, got[0]!.also?.[0]?.time, got[1]!.want], [40, "17:00", "16:00", null]);
  });
  it("names the row and the problem, never what was written", () => {
    for (const change of [{ patient: "Zed" } as Record<string, string>, { time: "5 pm" }, { day: "Monday" }, { visit: "A" }, { ends_with: "" }, { message_1: "" }, { language: "fr" }]) {
      const { problems } = convert(file({ ...book, ...change }));
      assert.ok(problems.length > 0 && problems.every((p) => p.startsWith("row 2: ") && !/zed|kavya/i.test(p)), problems.join());
    }
  });
  it("refuses a known conversation, a short file and an empty template", () => {
    const known = loadConversations("dev").find((c) => c.category === "single_booking")!;
    assert.match(convert(file({ ...book, message_1: (known.turns[0] as { say: string }).say, message_2: "" })).problems.join(), /already known/);
    assert.match(convert([COLUMNS.join(","), row(book)].join("\n")).problems.join(), /at least 40/);
    assert.ok(convert(template()).problems.length >= 40);
  });
});

it("the spoken conversations cover the languages, all three actions, a correction and a withdrawal (plan 95)", () => {
  assert.deepEqual([...new Set(SPOKEN.map((s) => s.language))].sort(), ["en", "hi", "hinglish"]);
  assert.deepEqual([...new Set(SPOKEN.flatMap((s) => (s.want ? [s.want.action] : [])))].sort(), ["book", "cancel", "reschedule"]);
  for (const c of ["correction", "withdrawal", "negation"]) assert.ok(SPOKEN.some((s) => s.category === c));
});

describe("English first (plan 97)", () => {
  it("English is scored apart, and nothing is left out", () => {
    const all = loadConversations("dev");
    const parts = partsOf(all);
    assert.deepEqual(parts.map(([, c]) => c.length), [28, 34]);
    assert.ok(parts[0]![1].every((c) => c.language === "en") && parts[1]![1].every((c) => c.language !== "en"));
    assert.equal(parseArgs(["--lang=en"]).lang, "en");
    assert.throws(() => parseArgs(["--lang=fr"]));
  });
  it("the English template has 40 rows, and another language is refused", () => {
    assert.equal(readFileSync(path.join(__dirname, "../eval/conversations/blind/template-english.csv"), "utf8"), template(true));
    const rows = template(true).trim().split("\n").slice(1);
    assert.deepEqual([rows.length, new Set(rows.map((r) => r.split(",")[0])).size], [40, 1]);
    assert.ok(convert(template().replace(/\n$/, ""), true).problems.some((p) => /must be en/.test(p)));
  });
  it("the lock opens only after a whole, frozen English blind run without a blocker", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "blind-gate-"));
    const frozen = JSON.parse(readFileSync(FROZEN_FILE, "utf8")) as { promptSha256: string };
    const meta = {
      benchmark: "b", startedAt: "2026-12-28T00:00:00.000Z", set: "blind-en", scope: "all", complete: true, stopReason: null, gitCommit: "x", gitClean: true, promptVersion: "6", promptSha256: frozen.promptSha256, mode: "json_schema", context: 4096, temperature: 0, maxTokens: 400,
      model: "m", modelFile: "m", modelSha256: "m", runtime: "r", hardware: "h", performance: { modelVersion: null, quantization: null, fileSizeGb: null, loadSeconds: null, peakRamGb: null, cpuGpu: null },
      resources: { samples: 0, firstRequestMs: null, restartSeconds: [], restartFirstRequestMs: [], peakFootprintGb: null, swapStartGb: null, swapPeakGb: null, lowestFreePercent: null, peakCpuPercent: null },
    };
    const opens = (change: object, blockers = 0) => {
      writeFileSync(path.join(dir, "a.meta.json"), JSON.stringify({ ...meta, ...change }));
      return englishBlindIsClean(dir, async () => blockers);
    };
    try {
      assert.equal(await englishBlindIsClean(dir), false);
      assert.equal(await opens({}), true);
      assert.equal(await opens({}, 1), false);
      for (const change of [{ complete: false }, { set: "dev" }, { set: "blind-final" }, { scope: "sample=5" }, { promptSha256: "other" }]) assert.equal(await opens(change), false, JSON.stringify(change));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("15 English conversations are spoken; every one names what has to be heard", () => {
    const english = SPOKEN.filter((s) => s.language === "en");
    assert.equal(english.length, 15);
    for (const s of english) assert.deepEqual(heardKeys(s.keys!, s.says), { heard: s.keys!.length, of: s.keys!.length }, s.id);
    for (const c of ["correction", "withdrawal", "negation", "relative", "caller", "unsupported"]) assert.ok(english.some((s) => s.category === c), c);
  });
  it("reads a time however Whisper writes it", () => {
    for (const text of ["at 4 PM.", "at 4pm", "at 4 p.m.", "at 4:00 p.m. on Monday", "at four PM"]) assert.equal(heardKeys(["4 pm"], [text]).heard, 1, text);
    assert.equal(heardKeys(["4 pm"], ["at 14 pm"]).heard, 0);
    assert.equal(heardKeys(["rohan"], ["Book Rowan"]).heard, 0);
  });
});
