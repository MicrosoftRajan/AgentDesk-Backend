/* Plan 70b: deadline, one retry and the circuit breaker, with a fake clock, sleep and random. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LlmError, type LlmRequest } from "../src/services/llm/provider";
import { CircuitBreaker, withResilience } from "../src/services/llm/resilience";
import { FakeLlmProvider } from "./helpers/fake-llm-provider";

const OK = { kind: "json", value: { ok: true } } as const;

function clockKit() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    advance: (ms: number) => void (now += ms),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

const req = (signal = new AbortController().signal): LlmRequest => ({
  system: "s",
  messages: [{ role: "user", content: "u" }],
  mode: { kind: "json_object" },
  maxTokens: 10,
  temperature: 0,
  signal,
});

describe("withResilience", () => {
  it("retries once on retriable codes (timeout, network, rate_limited, 5xx) after a 300–800 ms jitter", async () => {
    for (const code of ["timeout", "network", "rate_limited", "http_502"] as const) {
      const k = clockKit();
      const fake = new FakeLlmProvider([{ error: code }, OK]);
      const p = withResilience(fake, { clock: k.clock, sleep: k.sleep, random: () => 0.5 });
      const r = await p.complete(req());
      assert.equal(r.retries, 1, code);
      assert.equal(fake.calls, 2);
      assert.deepEqual(k.sleeps, [550]);
    }
    const k = clockKit();
    const low = withResilience(new FakeLlmProvider([{ error: "network" }, OK]), { clock: k.clock, sleep: k.sleep, random: () => 0 });
    await low.complete(req());
    const high = withResilience(new FakeLlmProvider([{ error: "network" }, OK]), { clock: k.clock, sleep: k.sleep, random: () => 0.9999 });
    await high.complete(req());
    assert.deepEqual(k.sleeps, [300, 799]);
  });

  it("retries at most once", async () => {
    const k = clockKit();
    const fake = new FakeLlmProvider([{ error: "http_500" }, { error: "http_500" }, OK]);
    const p = withResilience(fake, { clock: k.clock, sleep: k.sleep, random: () => 0 });
    await assert.rejects(p.complete(req()), (e: unknown) => (e as LlmError).code === "http_500");
    assert.equal(fake.calls, 2);
  });

  it("never retries other 4xx, bad output, unsupported mode or a cancelled request", async () => {
    for (const code of ["http_400", "http_401", "bad_output", "bad_json", "unsupported_mode", "empty_reply"] as const) {
      const k = clockKit();
      const fake = new FakeLlmProvider([{ error: code }, OK]);
      await assert.rejects(withResilience(fake, { clock: k.clock, sleep: k.sleep }).complete(req()), (e: unknown) => (e as LlmError).code === code);
      assert.equal(fake.calls, 1, code);
    }
    const k = clockKit();
    const cancel = new AbortController();
    cancel.abort();
    const fake = new FakeLlmProvider([{ error: "timeout" }, OK]);
    await assert.rejects(withResilience(fake, { clock: k.clock, sleep: k.sleep }).complete(req(cancel.signal)));
    assert.equal(fake.calls, 1);
  });

  it("does not retry when the wait would pass the deadline", async () => {
    const k = clockKit();
    const fake = new FakeLlmProvider([
      () => {
        k.advance(19_800);
        throw new LlmError("timeout");
      },
      OK,
    ]);
    const p = withResilience(fake, { deadlineMs: 20_000, clock: k.clock, sleep: k.sleep, random: () => 0 });
    await assert.rejects(p.complete(req()), (e: unknown) => (e as LlmError).code === "timeout");
    assert.equal(fake.calls, 1);
  });

  it("gives each call a signal bounded by the remaining deadline", async () => {
    const k = clockKit();
    let seen: AbortSignal | undefined;
    const fake = new FakeLlmProvider([
      (r) => {
        seen = r.signal;
        return OK;
      },
    ]);
    await withResilience(fake, { deadlineMs: 5, clock: k.clock, sleep: k.sleep }).complete(req());
    assert.ok(seen);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(seen!.aborted, true);
  });
});

describe("CircuitBreaker", () => {
  it("opens after 5 provider failures within 60 s, refuses for 30 s, then lets one trial through", async () => {
    const k = clockKit();
    const breaker = new CircuitBreaker({ clock: k.clock });
    const fake = new FakeLlmProvider(Array.from({ length: 5 }, () => ({ error: "http_503" as const })));
    const p = withResilience(fake, { clock: k.clock, sleep: async () => {}, random: () => 0, breaker });
    // 5 failures: each complete() makes 2 attempts (retry), so 3 calls give 5+ failures.
    for (let i = 0; i < 3 && breaker.state === "closed"; i++) {
      await assert.rejects(p.complete(req()));
    }
    assert.equal(breaker.state, "open");
    const before = fake.calls;
    await assert.rejects(p.complete(req()), (e: unknown) => (e as LlmError).code === "circuit_open");
    assert.equal(fake.calls, before, "no call while open");

    k.advance(30_000);
    assert.equal(breaker.state, "half_open");
    fake.push(OK);
    await p.complete(req());
    assert.equal(breaker.state, "closed");
  });

  it("re-opens when the half-open trial fails, and only one trial runs at a time", () => {
    const k = clockKit();
    const b = new CircuitBreaker({ clock: k.clock, threshold: 2 });
    b.failure();
    b.failure();
    assert.equal(b.state, "open");
    k.advance(30_000);
    b.admit();
    assert.throws(() => b.admit(), (e: unknown) => (e as LlmError).code === "circuit_open");
    b.failure();
    assert.equal(b.state, "open");
  });

  it("ignores failures older than the window, and bad model output doesn't count", async () => {
    const k = clockKit();
    const b = new CircuitBreaker({ clock: k.clock });
    for (let i = 0; i < 4; i++) b.failure();
    k.advance(61_000);
    b.failure();
    assert.equal(b.state, "closed");

    const breaker = new CircuitBreaker({ clock: k.clock, threshold: 1 });
    const p = withResilience(new FakeLlmProvider([{ error: "bad_output" }]), { clock: k.clock, breaker });
    await assert.rejects(p.complete(req()));
    assert.equal(breaker.state, "closed");
  });
});
