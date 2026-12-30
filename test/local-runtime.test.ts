/* Plan 100: one local model for staff, patients and doctors: its queue, health, shutdown, and taking turns with
speech-to-text. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { parseAiEnv } from "../src/config/ai-env";
import { createAsrHealthMonitor } from "../src/modules/asr/asr.health";
import type { AsrProvider } from "../src/services/asr/provider";
import { localHealth } from "../src/services/llm/local.adapter";
import { createModelGate } from "../src/services/llm/one-at-a-time";
import { isLlmError, LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "../src/services/llm/provider";
import { createLocalRuntime } from "../src/services/llm/select";
import { randomUUID } from "node:crypto";
import { NOTHING, startLocalAssistant, type Who } from "./helpers/local-assistant";

const env = parseAiEnv({ LOCAL_LLM_URL: "http://127.0.0.1:8080", LOCAL_LLM_MODEL: "qwen3-4b", DATABASE_URL: "postgres://app:pw@127.0.0.1:5432/x" }).local!;
const request = (text = "x", signal: AbortSignal = new AbortController().signal): LlmRequest => ({ system: "s", messages: [{ role: "user", content: text }], mode: { kind: "json_object" }, maxTokens: 10, temperature: 0, signal });
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (isLlmError(e) ? e.code : String(e)));
const tick = () => new Promise((r) => setImmediate(r));

/* Every request, in the order the model got it, released by hand. */
function slowModel() {
  const order: string[] = [];
  const release: Array<() => void> = [];
  const provider: LlmProvider = {
    id: "local", model: "m", caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false },
    complete: (req) => {
      order.push((req.messages[0] as { content: string }).content);
      return new Promise<LlmResult>((resolve, reject) => {
        release.push(() => resolve({ turn: { kind: "json", value: {} }, provider: "local", model: "m", latencyMs: 1 } as LlmResult));
        req.signal.addEventListener("abort", () => reject(new LlmError("aborted")));
      });
    },
  };
  return { provider, order, release };
}
const finishAll = async (m: ReturnType<typeof slowModel>, count: number) => {
  for (let i = 0; i < count; i++) {
    await tick();
    m.release[i]!();
  }
};

describe("one gate for every model on this computer (plan 100)", () => {
  it("staff and doctors go before a patient who came first", async () => {
    const m = slowModel();
    const gate = createModelGate();
    const [clinic, patient] = [gate.model(m.provider, "clinic"), gate.model(m.provider, "patient")];
    const all = [clinic.complete(request("first")), patient.complete(request("patient")), clinic.complete(request("doctor"))];
    await finishAll(m, 3);
    await Promise.all(all);
    assert.deepEqual(m.order, ["first", "doctor", "patient"]);
  });
  it("patients can't take the last waiting place", async () => {
    const m = slowModel();
    const gate = createModelGate();
    const [clinic, patient] = [gate.model(m.provider, "clinic"), gate.model(m.provider, "patient")];
    const a = patient.complete(request("p1"));
    const b = patient.complete(request("p2"));
    assert.equal(await code(patient.complete(request("p3"))), "busy");
    const c = clinic.complete(request("staff"));
    assert.equal(await code(clinic.complete(request("staff 2"))), "busy");
    await finishAll(m, 3);
    await Promise.all([a, b, c]);
    assert.deepEqual(m.order, ["p1", "staff", "p2"]);
  });
  it("speech-to-text waits for the language model and the other way round, and is never refused", async () => {
    const m = slowModel();
    const gate = createModelGate();
    const clinic = gate.model(m.provider);
    const heard: Array<() => void> = [];
    const whisper = gate.speech({ id: "fake", health: async () => true, transcribe: () => (m.order.push("speech"), new Promise((r) => heard.push(() => r({ text: "t", language: "en", latencyMs: 1 })))) } satisfies AsrProvider);
    const first = clinic.complete(request("one"));
    const waiting = [clinic.complete(request("two")), clinic.complete(request("three"))];
    const speech = whisper.transcribe({ wav: new Uint8Array(1), language: "en" });
    await tick();
    assert.deepEqual(m.order, ["one"]);
    m.release[0]!();
    await first;
    m.release[1]!();
    await waiting[0];
    await tick();
    assert.equal(m.order.at(-1), "three");
    m.release[2]!();
    await waiting[1];
    await tick();
    assert.equal(m.order.at(-1), "speech");
    const after = clinic.complete(request("after"));
    await tick();
    assert.equal(m.order.length, 4);
    heard[0]!();
    await speech;
    await tick();
    m.release[3]!();
    await after;
  });
  it("shutdown refuses who waits and who comes, and lets the running one finish", async () => {
    const m = slowModel();
    const gate = createModelGate();
    const p = gate.model(m.provider);
    const [running, waiting] = [code(p.complete(request())), code(p.complete(request()))];
    await tick();
    const closed = gate.close(1000);
    assert.equal(await waiting, "busy");
    assert.equal(await code(p.complete(request())), "busy");
    m.release[0]!();
    assert.equal(await running, "ok");
    await closed;
  });
  it("shutdown cancels a request that takes too long, and doesn't wait for a stuck transcription", async () => {
    const m = slowModel();
    const gate = createModelGate();
    const running = code(gate.model(m.provider).complete(request()));
    await tick();
    await gate.close(10);
    assert.equal(await running, "aborted");
    const stuck = createModelGate();
    void stuck.speech({ id: "fake", health: async () => true, transcribe: () => new Promise(() => {}) }).transcribe({ wav: new Uint8Array(1), language: "en" });
    await stuck.close(10);
  });
});

describe("the shared runtime (plan 100)", () => {
  beforeEach(() => void mock.method(console, "error", () => undefined));
  afterEach(() => mock.restoreAll());
  const monitor = (target: { health: () => Promise<boolean> }) => createAsrHealthMonitor({ provider: target, intervalMs: 20 });

  it("staff, patients and doctors share one queue and one breaker, both locks stay on, and only this computer is called", async () => {
    let now = 0;
    let most = 0;
    const hosts = new Set<string>();
    const runtime = createLocalRuntime(env, {
      monitor,
      fetchImpl: (async (url: string | URL) => {
        hosts.add(new URL(String(url)).host);
        most = Math.max(most, ++now);
        await tick();
        now -= 1;
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    const { staff, patients, doctors } = runtime;
    assert.deepEqual([staff.draftsCanBeSent, patients.draftsCanBeConfirmed], [false, false]);
    for (let i = 0; i < 2; i++) assert.deepEqual(await Promise.all([staff, patients, doctors].map((x) => code(x.provider.complete(request())))), ["network", "network", "network"]);
    /* Failures of all three together opened it, for all three. */
    assert.equal(most, 1);
    assert.deepEqual([...hosts], ["127.0.0.1:8080"]);
    assert.deepEqual([staff, patients, doctors].map((x) => x.breaker.state), ["open", "open", "open"]);
    assert.equal(await code(doctors.provider.complete(request())), "circuit_open");
  });
  it("everything is locked by default, and the test unlock opens all three (plan 104)", () => {
    const locks = (r: ReturnType<typeof createLocalRuntime>) => [r.staff.draftsCanBeSent, r.patients.draftsCanBeConfirmed, r.doctorQuestions];
    assert.deepEqual(locks(createLocalRuntime(env, { monitor })), [false, false, false]);
    assert.deepEqual(locks(createLocalRuntime(env, { monitor, unlocked: false })), [false, false, false]);
    assert.deepEqual(locks(createLocalRuntime(env, { monitor, unlocked: true })), [true, true, true]);
  });
  it("health follows the model: loading, ready, stopped", async () => {
    let status = 503;
    const runtime = createLocalRuntime(env, { monitor, fetchImpl: (async () => (status === 0 ? Promise.reject(new TypeError("fetch failed")) : new Response("{}", { status }))) as typeof fetch });
    const becomes = async (want: boolean) => {
      for (let i = 0; i < 100 && runtime.staff.healthy!() !== want; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.staff.healthy!(), want);
    };
    assert.equal(runtime.staff.healthy!(), false);
    runtime.start();
    await new Promise((r) => setTimeout(r, 30));
    await becomes(false);
    status = 200;
    await becomes(true);
    status = 0;
    await becomes(false);
    await runtime.drain();
  });
  it("the health check never leaves this computer and never throws", async () => {
    let calls = 0;
    const count = (async () => ((calls += 1), new Response(null, { status: 302, headers: { location: "http://example.com" } }))) as typeof fetch;
    assert.equal(await localHealth("http://10.0.0.2:8080", count), false);
    assert.equal(calls, 0);
    assert.equal(await localHealth("http://127.0.0.1:8080", count), false);
    assert.equal(calls, 1);
  });
});

describe("the assistant on the shared runtime (plan 100)", () => {
  for (const [who, surface, patients] of [["reception", "staff", undefined], ["patient", "patient", { confirm: false }]] as const) {
    it(`${surface}: a second message while the first is answered is refused, and other people aren't held up`, async () => {
      const release: Array<() => void> = [];
      const model: LlmProvider = {
        id: "local", model: "m", caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false },
        complete: () => new Promise((resolve) => release.push(() => resolve({ turn: { kind: "json", value: NOTHING }, usage: null, provider: "local", model: "m", finishReason: "stop", latencyMs: 1 }))),
      };
      const app = await startLocalAssistant({ model, ...(patients ? { patients } : {}) });
      const arrives = async (count: number) => {
        for (let i = 0; i < 200 && release.length < count; i++) await new Promise((r) => setTimeout(r, 5));
        assert.equal(release.length, count);
      };
      try {
        const send = (person: Who, talk: { id: string; version: () => number }) => app.call(person, "POST", `/conversations/${talk.id}/messages`, { clientMessageId: randomUUID(), version: talk.version(), text: "I need something for the visit" });
        const other: Who = patients ? "patient2" : "admin";
        const [mine, theirs] = [await app.talk(who), await app.talk(other)];
        const first = send(who, mine);
        await arrives(1);
        const refused = await send(who, mine);
        assert.deepEqual([refused.status, refused.json.error.code], [409, "MESSAGE_IN_PROGRESS"]);
        const someoneElse = send(other, theirs);
        await arrives(2);
        release.forEach((r) => r());
        const done = await first;
        assert.deepEqual([done.status, (await someoneElse).status], [200, 200]);
        const again = send(who, { id: mine.id, version: () => done.json.data.version });
        await arrives(3);
        release[2]!();
        assert.equal((await again).status, 200);
      } finally {
        await app.close();
      }
    });
    it(`${surface}: a stopped model shows as unavailable, and access rules stay`, async () => {
      let healthy = false;
      const app = await startLocalAssistant({ healthy: () => healthy, ...(patients ? { patients } : {}) });
      try {
        const status = async () => (await app.call(who, "GET", "/status")).json.data;
        const key = patients ? "patient" : "available";
        assert.equal((await status())[key], false);
        assert.deepEqual(((r) => [r.status, r.json.error.code])(await app.call(who, "POST", "/conversations", { surface })), [503, "AI_UNAVAILABLE"]);
        assert.equal((await app.call(patients ? "reception" : "patient", "POST", "/conversations", { surface })).status, 403);
        healthy = true;
        assert.equal((await status())[key], true);
        assert.equal(app.snapshot(), app.untouched);
      } finally {
        await app.close();
      }
    });
  }
});
