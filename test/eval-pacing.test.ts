/* Eval-only --per-minute pacing (eval/pacing.ts, 2026-12-13). Fake clock and sleep: no real waiting. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withPacing } from "../eval/pacing";
import { PRICES_USD_PER_1M } from "../eval/prices";
import { toMarkdown } from "../eval/report";
import { loadCases, runEval } from "../eval/run";
import { EvalBudgetStop } from "../eval/simulator";
import { LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "../src/services/llm/provider";
import { FakeLlmProvider, JSON_ONLY } from "./helpers/fake-llm-provider";

const FREE = PRICES_USD_PER_1M["fake-oracle"]!;
const cases = loadCases();
const byId = (id: string) => cases.find((c) => c.id === id)!;
const env = (next: object, intent = "BOOK_APPOINTMENT") => ({ kind: "json" as const, value: { intent, language: "en", entities: {}, next } });
const answer = env({ type: "answer" }, "LIST_APPOINTMENTS");

function fakeTime() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
    sleeps,
  };
}

const req = (signal = new AbortController().signal): LlmRequest => ({ system: "s", messages: [{ role: "user", content: "x" }], mode: { kind: "json_object" }, maxTokens: 10, temperature: 0, signal });

describe("eval pacing: spacing", () => {
  it("starts calls at least 60 s / perMinute apart, and does not wait when the gap has already passed", async () => {
    const t = fakeTime();
    const starts: number[] = [];
    const step = () => (starts.push(t.clock()), answer);
    const inner = new FakeLlmProvider([step, step, step, step], JSON_ONLY);
    const paced = withPacing(inner, { perMinute: 15, clock: t.clock, sleep: t.sleep });
    await paced.provider.complete(req());
    await paced.provider.complete(req());
    await paced.provider.complete(req());
    t.advance(10_000); // longer than the 4 s interval: no wait needed
    await paced.provider.complete(req());
    assert.deepEqual(starts, [0, 4_000, 8_000, 18_000]);
    assert.deepEqual(t.sleeps, [4_000, 4_000]);
    assert.equal(paced.stats().calls, 4);
    assert.equal(paced.stats().waitedMs, 8_000);
  });

  it("paces every model call of a multi-call case, not just each case", async () => {
    const t = fakeTime();
    const starts: number[] = [];
    const at = (step: ReturnType<typeof env>) => () => (starts.push(t.clock()), step);
    const inner = new FakeLlmProvider(
      [
        at(env({ type: "tool", name: "search_doctors", args: { name: "Tara Fixture" } })),
        at(env({ type: "tool", name: "check_free_times", args: { doctor: "D1", dateHint: "tomorrow" } })),
        at(env({ type: "tool", name: "propose_booking", args: { doctor: "D1", slot: "S5" } })),
      ],
      JSON_ONLY,
    );
    const { report, runs } = await runEval({ provider: inner, cases: [byId("en-single_turn-003")], price: FREE, pace: { perMinute: 20, clock: t.clock, sleep: t.sleep } });
    assert.equal(runs[0]!.error, null);
    assert.equal(inner.calls, 3);
    assert.deepEqual(starts, [0, 3_000, 6_000]);
    assert.deepEqual(report.pacing, { perMinute: 20, calls: 3, rateLimited: 0, waitedMs: 6_000 });
  });

  it("refuses a non-positive rate", () => {
    for (const perMinute of [0, -5, Number.NaN, Infinity]) assert.throws(() => withPacing(new FakeLlmProvider(), { perMinute }), /--per-minute must be a positive number/);
  });

  it("gives each call a fresh abort timeout once its wait is over", async () => {
    const t = fakeTime();
    const seen: AbortSignal[] = [];
    const inner = new FakeLlmProvider([(r) => (seen.push(r.signal), answer)], JSON_ONLY);
    const expired = AbortSignal.abort();
    await withPacing(inner, { perMinute: 10, clock: t.clock, sleep: t.sleep }).provider.complete(req(expired));
    assert.equal(seen[0]!.aborted, false);
  });
});

describe("eval pacing: concurrency", () => {
  it("runs one call at a time even when several are sent at once", async () => {
    const t = fakeTime();
    let active = 0;
    let peak = 0;
    const inner: LlmProvider = {
      id: "fake",
      model: "fake-model",
      caps: JSON_ONLY,
      async complete(): Promise<LlmResult> {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setImmediate(r));
        active -= 1;
        return { turn: { kind: "json", value: {} }, latencyMs: 1, retries: 0 } as LlmResult;
      },
    };
    const paced = withPacing(inner, { perMinute: 60, clock: t.clock, sleep: t.sleep });
    await Promise.all([1, 2, 3, 4].map(() => paced.provider.complete(req())));
    assert.equal(peak, 1);
    assert.deepEqual(t.sleeps, [1_000, 1_000, 1_000]);
  });

  it("runEval runs a paced run with a single worker and refuses a higher concurrency", async () => {
    const t = fakeTime();
    const subset = cases.filter((c) => c.category === "out_of_scope").slice(0, 4);
    let active = 0;
    let peak = 0;
    const inner = new FakeLlmProvider(
      subset.map(() => async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setImmediate(r));
        active -= 1;
        return env({ type: "out_of_scope" }, "OUT_OF_SCOPE");
      }),
      JSON_ONLY,
    );
    await runEval({ provider: inner, cases: subset, price: FREE, pace: { perMinute: 30, clock: t.clock, sleep: t.sleep } });
    assert.equal(peak, 1);
    await assert.rejects(runEval({ provider: inner, cases: subset, price: FREE, concurrency: 2, pace: { perMinute: 30 } }), /one call at a time/);
  });

  it("leaves an unpaced run as it was: two workers, no pacing in the report", async () => {
    const subset = cases.filter((c) => c.category === "out_of_scope").slice(0, 4);
    const inner = new FakeLlmProvider(subset.map(() => env({ type: "out_of_scope" }, "OUT_OF_SCOPE")), JSON_ONLY);
    const { report } = await runEval({ provider: inner, cases: subset, price: FREE });
    assert.equal(report.pacing, null);
    assert.doesNotMatch(toMarkdown(report), /Paced:/);
  });
});

describe("eval pacing: HTTP 429", () => {
  it("cools down once after a 429, then retries exactly once", async () => {
    const t = fakeTime();
    const inner = new FakeLlmProvider([{ error: "rate_limited" }, answer], JSON_ONLY);
    const paced = withPacing(inner, { perMinute: 15, clock: t.clock, sleep: t.sleep });
    const result = await paced.provider.complete(req());
    assert.equal(result.turn.kind, "json");
    assert.equal(inner.calls, 2);
    assert.deepEqual(t.sleeps, [60_000]); // the cool-down, never a sub-second retry
    assert.equal(paced.stats().rateLimited, 1);
  });

  it("stops the run on a second 429 in a row and makes no further calls", async () => {
    const t = fakeTime();
    const inner = new FakeLlmProvider([{ error: "rate_limited" }, { error: "rate_limited" }], JSON_ONLY);
    const paced = withPacing(inner, { perMinute: 15, clock: t.clock, sleep: t.sleep });
    await assert.rejects(paced.provider.complete(req()), (e: unknown) => e instanceof EvalBudgetStop && /provider rate limit/.test(e.reason));
    await assert.rejects(paced.provider.complete(req()), EvalBudgetStop);
    assert.equal(inner.calls, 2);
  });

  it("does not retry other provider errors: they fail that case as before", async () => {
    const t = fakeTime();
    const inner = new FakeLlmProvider([{ error: "http_503" }, answer], JSON_ONLY);
    const paced = withPacing(inner, { perMinute: 15, clock: t.clock, sleep: t.sleep });
    await assert.rejects(paced.provider.complete(req()), (e: unknown) => e instanceof LlmError && e.code === "http_503");
    await paced.provider.complete(req());
    assert.equal(paced.stats().rateLimited, 0);
  });

  it("runEval: a 429 mid-run recovers; a persistent 429 stops early without a cascade of failed cases", async () => {
    const subset = cases.filter((c) => c.category === "out_of_scope").slice(0, 5);
    const ok = env({ type: "out_of_scope" }, "OUT_OF_SCOPE");

    const t1 = fakeTime();
    const recovering = new FakeLlmProvider([ok, { error: "rate_limited" }, ok, ok, ok, ok], JSON_ONLY);
    const good = await runEval({ provider: recovering, cases: subset, price: FREE, pace: { perMinute: 15, clock: t1.clock, sleep: t1.sleep } });
    assert.equal(good.report.stoppedEarly, null);
    assert.equal(good.report.overall.cases, 5);
    assert.equal(good.report.overall.providerErrorRate, 0);
    assert.equal(good.report.pacing!.rateLimited, 1);

    const t2 = fakeTime();
    const limited = new FakeLlmProvider([ok, { error: "rate_limited" }, { error: "rate_limited" }], JSON_ONLY);
    const bad = await runEval({ provider: limited, cases: subset, price: FREE, pace: { perMinute: 15, clock: t2.clock, sleep: t2.sleep } });
    assert.match(bad.report.stoppedEarly ?? "", /provider rate limit/);
    assert.equal(bad.report.overall.cases, 1); // the case in progress is dropped, not scored as an error
    assert.equal(bad.report.overall.providerErrorRate, 0);
    assert.equal(bad.report.gatesPassed, false);
    assert.equal(limited.calls, 3); // nothing more was sent to the limited key
    const md = toMarkdown(bad.report);
    assert.match(md, /Paced: at most 15 model calls a minute, one at a time\. Rate-limit replies \(HTTP 429\): 2\./);
    assert.match(md, /Stopped early: provider rate limit/);
  });
});
