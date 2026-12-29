/* Plan 88: the eval can score any provider. Fake providers only. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadCases } from "../eval/extraction/case.schema";
import { fromModel, type Ask } from "../eval/extraction/model-source";
import { evaluate, parseArgs } from "../eval/extraction/run";
import { perfect } from "../eval/extraction/sources";
import { requestExtraction } from "../src/modules/ai/extraction/extraction.request";
import { LlmError, type LlmErrorCode } from "../src/services/llm/provider";
import { FakeLlmProvider } from "./helpers/fake-llm-provider";

const now = () => new Date("2026-12-27T10:00:00Z");
const cases = loadCases();
const byText = new Map(cases.map((c) => [c.transcript, c]));
const askWith = (provider: FakeLlmProvider): Ask => (text) => requestExtraction(provider, text, { signal: new AbortController().signal, maxTokens: 400, temperature: 0 });
const failing = (code: LlmErrorCode): Ask => async () => {
  throw new LlmError(code);
};

describe("a model as a reply source (plan 88)", () => {
  it("perfect answers through the provider layer score exactly like the perfect control", async () => {
    const answerOf = async (text: string) => JSON.parse((await perfect.reply(byText.get(text)!)).attempts[0]!);
    const provider = new FakeLlmProvider(cases.map(() => async (req) => ({ kind: "json" as const, value: await answerOf((req.messages[0] as { content: string }).content) })));
    const { report } = await evaluate(fromModel("fake", askWith(provider)), { now });
    const control = (await evaluate(perfect, { now })).report;
    assert.equal(provider.calls, cases.length);
    assert.deepEqual(report.overall.layers, control.overall.layers);
    assert.deepEqual(report.blockers, []);
    assert.equal(report.source.kind, "model");
    assert.equal(report.overall.latencyMs.p95, 1);
    assert.equal(report.verdict, "incomplete"); // memory and load time weren't measured
  });
  it("bad replies and timeouts count against the model, with their duration", async () => {
    const problems: Array<[LlmErrorCode, string]> = [["bad_json", "not_json"], ["truncated", "not_json"], ["reply_too_large", "not_json"], ["empty_reply", "no_reply"], ["timeout", "no_reply"]];
    for (const [code, problem] of problems) {
      const { results } = await evaluate(fromModel("fake", failing(code)), { now, filters: { category: "simple_cancel" } });
      assert.ok(results.length > 0 && results.every((r) => r.attempts[0]!.problem === problem && r.outcome === "clarify" && r.timing !== null), code);
    }
  });
  it("a schema mistake keeps its own reason", async () => {
    const provider = new FakeLlmProvider(cases.map(() => ({ kind: "json" as const, value: { patientId: 1 } })));
    const { report } = await evaluate(fromModel("fake", askWith(provider)), { now });
    assert.equal(report.overall.structure.problems.unknown_field, cases.length);
  });
  it("a server that is down, busy, loading or misconfigured stops the run", async () => {
    for (const code of ["network", "rate_limited", "http_503", "http_400", "redirected", "aborted", "unsupported_mode"] as const) {
      await assert.rejects(evaluate(fromModel("fake", failing(code)), { now }), new RegExp(`the run stopped at [a-z0-9_-]+: ${code}$`));
    }
    await assert.rejects(evaluate(fromModel("fake", async () => Promise.reject(new Error("Rahul"))), { now }), (e: Error) => !e.message.includes("Rahul"));
  });
  it("no command starts a model yet", () => assert.throws(() => parseArgs(["--source=local"]), /--source must be one of/));
});
