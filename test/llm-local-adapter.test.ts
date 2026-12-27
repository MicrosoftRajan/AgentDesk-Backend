/* Plan 88: the local llama-server adapter. A fake fetch, and for real HTTP behaviour a small server inside
this test on 127.0.0.1. No model, and nothing leaves this computer. */
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createLocalProvider, LOCAL_REPLY_MAX_BYTES, type LocalLlmSettings } from "../src/services/llm/local.adapter";
import { LlmError, type LlmRequest } from "../src/services/llm/provider";

const NAME = "Zubeida";
const settings: LocalLlmSettings = { baseUrl: "http://127.0.0.1:8091", model: "test-model", caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: true }, timeoutMs: 1000 };
const SCHEMA: LlmRequest["mode"] = { kind: "json_schema", name: "x", schema: { type: "object" } };
const req = (extra: Partial<LlmRequest> = {}): LlmRequest => ({ system: `prompt ${NAME}`, messages: [{ role: "user", content: `${NAME} ko book karo` }], mode: SCHEMA, maxTokens: 400, temperature: 0, signal: new AbortController().signal, ...extra });

const chat = (content: unknown, extra: object = {}, finish: unknown = "stop") => ({ choices: [{ finish_reason: finish, message: { role: "assistant", content, ...extra } }], usage: { prompt_tokens: 210, completion_tokens: 42 }, model: `/Users/${NAME}/model.gguf` });
type Call = { url: string; init: RequestInit };
const answer = (body: unknown, init: ResponseInit = {}, calls: Call[] = []) =>
  (async (url: string, request: RequestInit) => {
    calls.push({ url, init: request });
    return new Response(typeof body === "string" || body === null ? (body as string | null) : JSON.stringify(body), { headers: { "Content-Type": "application/json; charset=utf-8" }, ...init });
  }) as unknown as typeof fetch;

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) mock.method(console, m, (...args: unknown[]) => void logs.push(args.map(String).join(" ")));
});
afterEach(() => mock.restoreAll());

/* The call fails with this code, once, and neither the log nor the error says anything else. */
async function fails(run: Promise<unknown>, code: string) {
  await assert.rejects(run, (e: unknown) => {
    assert.ok(e instanceof LlmError);
    assert.equal(e.code, code);
    assert.ok(!`${e.message} ${e.stack} ${JSON.stringify(e)} ${String(e.cause)}`.includes(NAME));
    return true;
  });
  assert.deepEqual(logs, [`[llm] local failed: ${code}`]);
}

describe("request (plan 88)", () => {
  it("sends one request with exactly these fields, no key, and follows no redirect", async () => {
    const calls: Call[] = [];
    await createLocalProvider(settings, answer(chat("{}"), {}, calls)).complete(req());
    assert.equal(calls.length, 1);
    const { url, init } = calls[0]!;
    assert.equal(url, "http://127.0.0.1:8091/v1/chat/completions");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { "Content-Type": "application/json", Accept: "application/json" });
    assert.deepEqual(JSON.parse(String(init.body)), {
      model: "test-model",
      messages: [{ role: "system", content: `prompt ${NAME}` }, { role: "user", content: `${NAME} ko book karo` }],
      temperature: 0,
      max_tokens: 400,
      stream: false,
      response_format: { type: "json_schema", json_schema: { name: "x", schema: { type: "object" }, strict: false } },
      chat_template_kwargs: { enable_thinking: false },
    });
  });
  it("sends only what the capabilities allow", async () => {
    const calls: Call[] = [];
    const jsonOnly = { ...settings, caps: { tools: true, jsonSchema: false, jsonObject: true, thinkingControl: false } };
    const provider = createLocalProvider(jsonOnly, answer(chat("{}"), {}, calls));
    assert.equal(provider.caps.tools, false);
    await provider.complete(req({ mode: { kind: "json_object" } }));
    const body = JSON.parse(String(calls[0]!.init.body));
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.ok(!("chat_template_kwargs" in body));
    await fails(provider.complete(req()), "unsupported_mode");
    logs = [];
    await fails(provider.complete(req({ mode: { kind: "tools", tools: [], required: false } })), "unsupported_mode");
    assert.equal(calls.length, 1);
  });
  it("refuses another address even when the settings were skipped", () => {
    for (const baseUrl of ["https://api.example.com", "http://localhost:8091", "http://127.0.0.1@evil.example:80"]) assert.throws(() => createLocalProvider({ ...settings, baseUrl }), /LOCAL_LLM_URL/);
  });
});

describe("reply (plan 88)", () => {
  it("returns the JSON, token counts and our own model name; reasoning and the server's file path are dropped", async () => {
    const r = await createLocalProvider(settings, answer(chat('{"a":1}', { reasoning_content: `${NAME} wants` }))).complete(req());
    assert.deepEqual({ ...r, latencyMs: 0 }, { turn: { kind: "json", value: { a: 1 } }, usage: { inputTokens: 210, outputTokens: 42 }, provider: "local", model: "test-model", finishReason: "stop", latencyMs: 0 });
    assert.deepEqual(logs, []);
  });
  it("missing or odd token counts become null", async () => {
    for (const usage of [undefined, null, {}, { prompt_tokens: "9", completion_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 1 }]) {
      assert.equal((await createLocalProvider(settings, answer({ ...chat("{}"), usage })).complete(req())).usage, null);
    }
  });
  const json = { "Content-Type": "application/json" };
  const rows: Array<[string, unknown, ResponseInit, string]> = [
    ["HTTP 400", { error: { message: NAME } }, { status: 400, headers: json }, "http_400"],
    ["HTTP 404", { error: { message: NAME } }, { status: 404, headers: json }, "http_404"],
    ["HTTP 429", {}, { status: 429, headers: json }, "rate_limited"],
    ["HTTP 500", NAME, { status: 500 }, "http_500"],
    ["HTTP 503, loading", { error: { message: "Loading model" } }, { status: 503, headers: json }, "http_503"],
    ["HTTP 204", null, { status: 204 }, "http_204"],
    ["a redirect", null, { status: 307, headers: { Location: "http://evil.example/" } }, "redirected"],
    ["an HTML page", `<html>${NAME}</html>`, { headers: { "Content-Type": "text/html" } }, "bad_json"],
    ["JSON sent as plain text", chat("{}"), { headers: { "Content-Type": "text/plain" } }, "bad_json"],
    ["no body", "", { headers: json }, "empty_reply"],
    ["a body that isn't JSON", `oops ${NAME}`, { headers: json }, "bad_json"],
    ["no choices", { choices: [] }, {}, "empty_reply"],
    ["a list instead of an object", [], {}, "empty_reply"],
    ["null content", chat(null), {}, "empty_reply"],
    ["blank content", chat("  \n"), {}, "empty_reply"],
    ["only reasoning", chat("", { reasoning_content: NAME }), {}, "empty_reply"],
    ["prose", chat(`Sure! ${NAME} is booked.`), {}, "bad_json"],
    ["prose around JSON", chat(`Here you go: {"a":"${NAME}"}`), {}, "bad_json"],
    ["a code fence", chat(`\`\`\`json\n{"a":"${NAME}"}\n\`\`\``), {}, "bad_json"],
    ["thinking before the JSON", chat(`<think>${NAME}</think>{"a":1}`), {}, "bad_json"],
    ["two JSON objects", chat('{"a":1}{"a":2}'), {}, "bad_json"],
    ["cut-off JSON", chat(`{"a":"${NAME}`), {}, "bad_json"],
    ["cut off by the token limit", chat(`{"a":"${NAME}`, {}, "length"), {}, "truncated"],
    ["cut off, though readable", chat('{"a":1}', {}, "length"), {}, "truncated"],
    ["a tool call", chat(null, { tool_calls: [{ function: { name: NAME } }] }, "tool_calls"), {}, "bad_output"],
    ["no finish reason", chat("{}", {}, null), {}, "bad_output"],
    ["a body over the limit", chat(`"${"x".repeat(LOCAL_REPLY_MAX_BYTES)}"`), {}, "reply_too_large"],
  ];
  for (const [name, body, init, code] of rows) {
    it(`${name} → ${code}, after one call`, async () => {
      const calls: Call[] = [];
      await fails(createLocalProvider(settings, answer(body, init, calls)).complete(req()), code);
      assert.equal(calls.length, 1);
    });
  }
});

describe("over real HTTP on this computer (plan 88)", () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = undefined;
  });
  async function serve(listener: RequestListener): Promise<LocalLlmSettings> {
    server = createServer(listener);
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    return { ...settings, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }
  const JSON_HEAD = { "Content-Type": "application/json" };

  it("a good reply", async () => {
    const at = await serve((_, res) => res.writeHead(200, JSON_HEAD).end(JSON.stringify(chat('{"name":"फ़रहान"}'))));
    assert.deepEqual((await createLocalProvider(at).complete(req())).turn, { kind: "json", value: { name: "फ़रहान" } });
  });
  it("a redirect isn't followed, not even to this computer", async () => {
    const paths: string[] = [];
    const at = await serve((q, res) => {
      paths.push(q.url!);
      res.writeHead(307, { Location: "/elsewhere" }).end();
    });
    await fails(createLocalProvider(at).complete(req()), "redirected");
    assert.deepEqual(paths, ["/v1/chat/completions"]);
  });
  it("nothing is listening", async () => {
    const at = await serve(() => {});
    await new Promise((done) => server!.close(done));
    server = undefined;
    await fails(createLocalProvider(at).complete(req()), "network");
  });
  it("the connection breaks halfway", async () => {
    const at = await serve((_, res) => {
      res.writeHead(200, { ...JSON_HEAD, "Content-Length": "500" });
      res.write('{"choices":', () => res.destroy());
    });
    await fails(createLocalProvider(at).complete(req()), "network");
  });
  it("an endless body is cut off at the limit", async () => {
    let sent = 0;
    const at = await serve((_, res) => {
      res.writeHead(200, JSON_HEAD);
      const more = () => {
        while (!res.destroyed && res.write("x".repeat(16_384))) sent += 16_384;
      };
      res.on("drain", more);
      more();
    });
    await fails(createLocalProvider({ ...at, timeoutMs: 5000 }).complete(req()), "reply_too_large");
    assert.ok(sent < 50_000_000);
  });
  it("no answer in time, before or during the body: timeout, once, and the server sees the hang-up", async () => {
    for (const start of [false, true]) {
      logs = [];
      let asked = 0;
      let hungUp!: () => void;
      const gone = new Promise<void>((done) => (hungUp = done));
      const at = await serve((_, res) => {
        asked += 1;
        res.on("close", hungUp);
        if (start) res.writeHead(200, JSON_HEAD).write('{"choices"');
      });
      await fails(createLocalProvider({ ...at, timeoutMs: 80 }).complete(req()), "timeout");
      await gone;
      assert.equal(asked, 1);
      server!.closeAllConnections();
      await new Promise((done) => server!.close(done));
      server = undefined;
    }
  });
  it("the caller cancels: aborted; a caller's own deadline: timeout", async () => {
    const at = await serve(() => {});
    const cancel = new AbortController();
    const pending = createLocalProvider(at).complete(req({ signal: cancel.signal }));
    setTimeout(() => cancel.abort(), 20);
    await fails(pending, "aborted");
    logs = [];
    await fails(createLocalProvider(at).complete(req({ signal: AbortSignal.timeout(20) })), "timeout");
  });
  it("a request that was already cancelled is never sent", async () => {
    let asked = 0;
    const at = await serve(() => void (asked += 1));
    await fails(createLocalProvider(at).complete(req({ signal: AbortSignal.abort() })), "aborted");
    assert.equal(asked, 0);
    logs = [];
    const calls: Call[] = [];
    await fails(createLocalProvider(settings, answer(chat("{}"), {}, calls)).complete(req({ signal: AbortSignal.abort() })), "aborted");
    assert.equal(calls.length, 0);
  });
});
