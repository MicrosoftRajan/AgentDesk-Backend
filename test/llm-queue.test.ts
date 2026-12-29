/* Plan 91: the queue in front of the local model. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { oneAtATime } from "../src/services/llm/one-at-a-time";
import { isLlmError, LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "../src/services/llm/provider";
import { CircuitBreaker, withResilience } from "../src/services/llm/resilience";

const request = (signal: AbortSignal = new AbortController().signal): LlmRequest => ({ system: "s", messages: [{ role: "user", content: "x" }], mode: { kind: "json_object" }, maxTokens: 10, temperature: 0, signal });
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (isLlmError(e) ? e.code : String(e)));

/* A model whose replies are released by hand. */
function slowModel() {
  const open: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  let most = 0;
  let running = 0;
  const provider: LlmProvider = {
    id: "local",
    model: "m",
    caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false },
    complete: () => {
      running += 1;
      most = Math.max(most, running);
      return new Promise<LlmResult>((resolve, reject) =>
        open.push({
          resolve: () => ((running -= 1), resolve({ turn: { kind: "json", value: {} }, provider: "local", model: "m", latencyMs: 1 } as LlmResult)),
          reject: (e) => ((running -= 1), reject(e)),
        }),
      );
    },
  };
  return { provider, open, most: () => most };
}
const tick = () => new Promise((r) => setImmediate(r));

describe("one request at a time (plan 91)", () => {
  it("runs one, lets two wait in order, and refuses the fourth at once", async () => {
    const m = slowModel();
    const p = oneAtATime(m.provider);
    const calls = [1, 2, 3].map(() => code(p.complete(request())));
    assert.equal(await code(p.complete(request())), "busy");
    for (let i = 0; i < 3; i++) {
      await tick();
      assert.equal(m.open.length, i + 1);
      m.open[i]!.resolve();
    }
    assert.deepEqual(await Promise.all(calls), ["ok", "ok", "ok"]);
    assert.equal(m.most(), 1);
    const again = code(p.complete(request()));
    await tick();
    m.open[3]!.resolve();
    assert.equal(await again, "ok");
  });
  it("a waiting request that is cancelled is never sent and frees its place; a failure passes the turn on", async () => {
    const m = slowModel();
    const p = oneAtATime(m.provider);
    const stop = new AbortController();
    const first = code(p.complete(request()));
    const second = code(p.complete(request(stop.signal)));
    const third = code(p.complete(request()));
    stop.abort();
    assert.equal(await second, "busy");
    await tick();
    m.open[0]!.reject(new LlmError("timeout"));
    assert.equal(await first, "timeout");
    await tick();
    assert.equal(m.open.length, 2);
    m.open[1]!.resolve();
    assert.equal(await third, "ok");
  });
  it("busy doesn't open the circuit breaker, and with retry off a failure is one call", async () => {
    const breaker = new CircuitBreaker();
    let calls = 0;
    const failing = (error: "busy" | "network"): LlmProvider => ({ id: "local", model: "m", caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false }, complete: async () => ((calls += 1), Promise.reject(new LlmError(error))) });
    const busy = withResilience(failing("busy"), { breaker, retry: false });
    for (let i = 0; i < 8; i++) await code(busy.complete(request()));
    assert.equal(breaker.state, "closed");
    calls = 0;
    const down = withResilience(failing("network"), { breaker, retry: false });
    assert.equal(await code(down.complete(request())), "network");
    assert.equal(calls, 1);
    for (let i = 0; i < 4; i++) await code(down.complete(request()));
    assert.equal(breaker.state, "open");
  });
});
