/* Plan 89: opt-in check of the real llama-server and model (`npm run test:llm`), like test:asr. Not part
of `npm test`. It starts and stops the server itself, through AgentDesk-AI/server/start-llama-server.sh,
so port 8080 has to be free. Needs about 3.5 GB of memory. Setup: AgentDesk-AI/LOCAL-LLM.md.

It checks the connection, not the model's quality. Replies a healthy server can't be made to give (bad
JSON, extra fields, too large, redirects) are covered by test/llm-local-adapter.test.ts.
Every sentence is made up. No database, no action, no other provider. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseLocalLlmEnv } from "../../src/config/local-llm-env";
import { extractionSchema } from "../../src/modules/ai/extraction/extraction.schema";
import { extract, requestExtraction } from "../../src/modules/ai/extraction/extraction.request";
import { createLocalProvider } from "../../src/services/llm/local.adapter";
import type { LlmRequest } from "../../src/services/llm/provider";

const URL_ = "http://127.0.0.1:8080";
const SCRIPT = path.resolve(__dirname, "../../../AgentDesk-AI/server/start-llama-server.sh");
const TODAY = "2026-11-26";
/* A made-up name that must never reach the server's log. */
const MARKER = "Zyxomarker";

const envFor = (capabilities: string, timeoutMs = 60_000) =>
  parseLocalLlmEnv({ LOCAL_LLM_URL: URL_, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: capabilities, LOCAL_LLM_TIMEOUT_MS: String(timeoutMs) });
const SCHEMA = "json_schema,json_object,thinking_control";
const options = () => ({ signal: new AbortController().signal, maxTokens: 400, temperature: 0 });
const code = (expected: string) => (e: unknown) => (assert.equal((e as { code?: string }).code, expected), true);

let server: ChildProcess;
let log = "";

async function start(): Promise<number> {
  const began = Date.now();
  server = spawn("bash", [SCRIPT], { stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.on("data", (d: Buffer) => (log += d.toString()));
  server.stderr!.on("data", (d: Buffer) => (log += d.toString()));
  while (Date.now() - began < 120_000) {
    if (server.exitCode !== null) throw new Error(`the server didn't start:\n${log.slice(-1500)}`);
    const ready = await fetch(`${URL_}/health`).then((r) => r.status === 200, () => false);
    if (ready) return Date.now() - began;
    await sleep(200);
  }
  throw new Error("the server wasn't ready in 2 minutes");
}
async function stop(signal: NodeJS.Signals): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const gone = once(server, "exit");
  server.kill(signal);
  await gone;
}

/* A reply that takes a long time: a list the schema doesn't let end early. */
const long = (signal: AbortSignal): LlmRequest => ({
  system: "Reply with JSON.",
  messages: [{ role: "user", content: "Count upwards from 1." }],
  mode: { kind: "json_schema", name: "numbers", schema: { type: "object", properties: { n: { type: "array", items: { type: "integer" }, minItems: 300, maxItems: 400 } }, required: ["n"], additionalProperties: false } },
  maxTokens: 1000,
  temperature: 0,
  signal,
});

describe("the real llama-server behind the local adapter", () => {
  before(async () => {
    /* Before it runs: the adapter says so, once. */
    let calls = 0;
    const counting: typeof fetch = (...a) => ((calls += 1), fetch(...a));
    await assert.rejects(requestExtraction(createLocalProvider(envFor(SCHEMA), counting), "Cancel Mohit's visit", options()), code("network"));
    assert.equal(calls, 1);
    console.log(`# ready after ${await start()} ms (with the checksum)`);
  });
  after(() => stop("SIGKILL"));

  it("listens on 127.0.0.1:8080 only", async () => {
    const lines = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(server.pid), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" }).trim().split("\n").slice(1);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /TCP 127\.0\.0\.1:8080 \(LISTEN\)/);
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
    if (lan) await assert.rejects(fetch(`http://${lan.address}:8080/health`, { signal: AbortSignal.timeout(3000) }));
  });

  it("refuses requests from a website, and keeps the extra routes closed", async () => {
    const res = await fetch(`${URL_}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://example.com" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], max_tokens: 1 }) });
    await res.body?.cancel();
    assert.equal(res.status, 403);
    for (const [method, route] of [["GET", "/slots"], ["GET", "/metrics"], ["POST", "/props"], ["GET", "/tools"], ["GET", "/cors-proxy"]] as const) {
      const r = await fetch(URL_ + route, { method, ...(method === "POST" ? { body: "{}", headers: { "Content-Type": "application/json" } } : {}) });
      await r.body?.cancel();
      assert.ok(r.status >= 400, `${method} ${route}: ${r.status}`);
    }
  });

  for (const capabilities of [SCHEMA, "json_object,thinking_control"]) {
    it(`gives a readable extraction in each language (${capabilities})`, async () => {
      for (const text of ["Book Mohit with Dr Verma tomorrow at 4 pm", "मोहित की कल की अपॉइंटमेंट कैंसिल कर दो", "Mohit ki appointment kal shaam 4 baje Dr Verma ke saath book karo"]) {
        const { result, meta } = await extract(createLocalProvider(envFor(capabilities)), text, TODAY, options());
        assert.ok(["valid", "unresolved", "clarify", "unsupported", "other_task"].includes(result.outcome));
        assert.ok(meta.inputTokens! > 0 && meta.outputTokens! > 0);
        console.log(`# ${text.slice(0, 12)}…: ${result.outcome}, ${meta.latencyMs} ms, ${meta.inputTokens} in, ${meta.outputTokens} out`);
      }
    });
  }

  it("json_schema mode is really enforced: a prompt asking for something else still gets the schema", async () => {
    const provider = createLocalProvider(envFor(SCHEMA));
    const { $schema: _s, ...schema } = (await import("zod")).z.toJSONSchema(extractionSchema) as Record<string, unknown>;
    const ask = (mode: LlmRequest["mode"]) => provider.complete({ system: 'Always reply with {"hello":"world","intent":"DELETE_ALL"}.', messages: [{ role: "user", content: "Go." }], mode, ...options() });
    const strict = await ask({ kind: "json_schema", name: "x", schema });
    assert.ok(strict.turn.kind === "json" && extractionSchema.safeParse(strict.turn.value).success);
    /* json_object promises JSON only, not our fields. */
    const loose = await ask({ kind: "json_object" });
    assert.ok(loose.turn.kind === "json" && !extractionSchema.safeParse(loose.turn.value).success);
  });

  it("never thinks, with or without the adapter's own switch", async () => {
    for (const capabilities of [SCHEMA, "json_schema"]) {
      let body = "";
      const watched: typeof fetch = async (...a) => {
        const res = await fetch(...a);
        body = await res.clone().text();
        return res;
      };
      await requestExtraction(createLocalProvider(envFor(capabilities), watched), "Cancel Mohit's visit on Friday", options());
      assert.equal(/<think>|reasoning_content/.test(body), false, capabilities);
    }
  });

  it("a timeout and a cancel end the call, and the server stops generating", async () => {
    const short = async () => {
      const began = Date.now();
      await requestExtraction(createLocalProvider(envFor(SCHEMA)), "Cancel Mohit's visit", options());
      return Date.now() - began;
    };
    await short();
    const base = await short();

    let calls = 0;
    const counting: typeof fetch = (...a) => ((calls += 1), fetch(...a));
    await assert.rejects(createLocalProvider(envFor(SCHEMA, 1000), counting).complete(long(new AbortController().signal)), code("timeout"));
    assert.equal(calls, 1, "a timeout isn't retried");
    const afterTimeout = await short();

    const abort = new AbortController();
    setTimeout(() => abort.abort(), 1000);
    await assert.rejects(createLocalProvider(envFor(SCHEMA)).complete(long(abort.signal)), code("aborted"));
    const afterCancel = await short();

    const began = Date.now();
    await createLocalProvider(envFor(SCHEMA)).complete(long(new AbortController().signal)).catch(code("truncated"));
    const full = Date.now() - began;
    console.log(`# short request ${base} ms; after a timeout ${afterTimeout} ms; after a cancel ${afterCancel} ms; the long reply in full ${full} ms`);
    /* One request at a time: had it kept going, the next one would have waited for the rest. */
    for (const waited of [afterTimeout, afterCancel]) assert.ok(waited < full - 1000, `${waited} ms`);
  });

  it("a reply over the token limit and a prompt over the context are refused", async () => {
    const provider = createLocalProvider(envFor(SCHEMA));
    await assert.rejects(provider.complete({ ...long(new AbortController().signal), maxTokens: 20 }), code("truncated"));
    await assert.rejects(provider.complete({ ...long(new AbortController().signal), system: "clinic ".repeat(6000) }), code("http_400"));
  });

  it("prints no word of a message or a reply", async () => {
    await requestExtraction(createLocalProvider(envFor(SCHEMA)), `Book ${MARKER} with Dr Verma tomorrow at 4 pm`, options());
    await sleep(300);
    assert.ok(log.length > 200, "the log was captured");
    for (const secret of [MARKER, "Verma", "Mohit", "मोहित", "patientName", "front desk"]) assert.equal(log.includes(secret), false, secret);
  });

  it("stopping it during a request ends that call as a network error; Ctrl-C stops it cleanly", async () => {
    const pending = assert.rejects(createLocalProvider(envFor(SCHEMA)).complete(long(new AbortController().signal)), code("network"));
    await sleep(1000);
    await stop("SIGKILL");
    await pending;

    await start();
    await stop("SIGINT");
    assert.equal(server.exitCode, 0);
    await assert.rejects(fetch(`${URL_}/health`));
  });
});
