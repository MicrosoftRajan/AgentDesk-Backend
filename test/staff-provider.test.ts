/* Plans 91 and 93: which model reads the front desk's messages, when the local one is refused, and the
queue in front of it. */
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { EnvValidationError } from "../src/config/env";
import { parseStaffProviderEnv } from "../src/config/staff-provider-env";
import { oneAtATime } from "../src/services/llm/one-at-a-time";
import { isLlmError, LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "../src/services/llm/provider";
import { CircuitBreaker, withResilience } from "../src/services/llm/resilience";
import { createStaffExtraction, describeProviders, LOCAL_DRAFTS_CAN_BE_SENT } from "../src/services/llm/select";

const local = {
  AI_STAFF_PROVIDER: "local",
  LOCAL_LLM_URL: "http://127.0.0.1:8080",
  LOCAL_LLM_MODEL: "qwen3-4b",
  DATABASE_URL: "postgres://app:secret-pw@127.0.0.1:5432/agentdesk_test",
};
const refusal = (source: Record<string, string | undefined>): string => {
  try {
    parseStaffProviderEnv(source);
    return "";
  } catch (e) {
    assert.ok(e instanceof EnvValidationError);
    return e.issues.join("\n");
  }
};

describe("AI_STAFF_PROVIDER (plans 91 and 93)", () => {
  it("is Cohere when unset, empty or cohere, whatever else is set", () => {
    for (const value of [undefined, "", " ", "cohere"]) assert.deepEqual(parseStaffProviderEnv({ ...local, LOCAL_LLM_URL: "nonsense", AI_STAFF_PROVIDER: value }), { provider: "cohere" });
  });
  it("accepts local with made-up data on this computer", () => {
    for (const host of ["127.0.0.1", "[::1]"]) assert.equal(parseStaffProviderEnv({ ...local, DATABASE_URL: `postgres://app:pw@${host}:5432/x` }).provider, "local");
  });
  const refused: Array<[string, Record<string, string | undefined>, RegExp]> = [
    ["another name", { AI_STAFF_PROVIDER: "Local" }, /must be cohere or local/],
    ["production", { NODE_ENV: "production" }, /production/],
    ["speech-to-text at the same time", { ASR_URL: "http://127.0.0.1:8090" }, /ASR_URL/],
    ["no model address", { LOCAL_LLM_URL: undefined }, /LOCAL_LLM_URL/],
    ["a model on another machine", { LOCAL_LLM_URL: "http://10.0.0.2:8080" }, /LOCAL_LLM_URL/],
    ["no database", { DATABASE_URL: undefined }, /DATABASE_URL on this computer/],
    ["the hosted database", { DATABASE_URL: "postgres://app:secret-pw@db.abc.supabase.co:5432/postgres" }, /DATABASE_URL on this computer/],
    ["localhost, which can point elsewhere", { DATABASE_URL: "postgres://app:secret-pw@localhost:5432/x" }, /DATABASE_URL on this computer/],
    ["a name that only starts like this computer", { DATABASE_URL: "postgres://app:secret-pw@127.0.0.1.example.com/x" }, /DATABASE_URL on this computer/],
    ["a host parameter that replaces the address", { DATABASE_URL: "postgres://app:secret-pw@127.0.0.1/x?host=db.abc.supabase.co" }, /DATABASE_URL on this computer/],
    ["a broken address", { DATABASE_URL: "secret-pw" }, /DATABASE_URL on this computer/],
  ];
  for (const [name, change, expected] of refused)
    it(`refuses ${name}, without repeating the value`, () => {
      const message = refusal({ ...local, ...change });
      assert.match(message, expected);
      assert.doesNotMatch(message, /secret-pw|supabase\.co|10\.0\.0\.2/);
    });
  it("reports every problem at once", () => assert.equal(refusal({ ...local, NODE_ENV: "production", ASR_URL: "x", DATABASE_URL: "x", LOCAL_LLM_MODEL: "" }).split("\n").length, 4));
});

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

describe("choosing the provider (plans 91 and 93)", () => {
  afterEach(() => mock.restoreAll());
  it("the lock is on: a local draft can't be sent", () => {
    assert.equal(LOCAL_DRAFTS_CAN_BE_SENT, false);
    assert.equal(createStaffExtraction(parseStaffProviderEnv(local))!.draftsCanBeSent, false);
  });
  it("Cohere: nothing local is created", () => assert.equal(createStaffExtraction({ provider: "cohere" }), undefined));
  it("local: a failure is one request to this computer and none anywhere else", async () => {
    mock.method(console, "error", () => undefined);
    mock.method(console, "warn", () => undefined);
    const hosts: string[] = [];
    const staff = createStaffExtraction(parseStaffProviderEnv(local), (async (url: string | URL) => {
      hosts.push(new URL(String(url)).host);
      throw new TypeError("fetch failed");
    }) as typeof fetch)!;
    assert.equal(await code(staff.provider.complete(request())), "network");
    assert.deepEqual(hosts, ["127.0.0.1:8080"]);
  });
  it("the start-up line names providers and no setting's value", () => {
    assert.match(describeProviders(parseStaffProviderEnv(local), true), /staff assistant: local \(development only, drafts can't be sent\); patient assistant: cohere; doctor summary: cohere/);
    assert.match(describeProviders({ provider: "cohere" }, false), /staff assistant: off/);
    assert.doesNotMatch(describeProviders(parseStaffProviderEnv(local), true), /127|qwen|secret/);
  });
});
