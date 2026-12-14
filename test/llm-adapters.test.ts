/* Plan 70b: the Cohere and Hugging Face adapters, with a fake fetch. Nothing here calls a real API. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { COHERE_CHAT_URL } from "../src/services/cohere";
import { buildCohereBody, COHERE_CAPS, createCohereProvider } from "../src/services/llm/cohere.adapter";
import { chooseMode } from "../src/services/llm/turn";
import { ENVELOPE } from "../src/modules/ai/assistant.envelope";
import { buildHfBody, createHuggingFaceProvider, pinningProblem, stripThinking } from "../src/services/llm/huggingface.adapter";
import { LlmError, type Capabilities, type LlmRequest } from "../src/services/llm/provider";

const KEY = "sk-secret-key-123";
const PROMPT = "SYSTEM PROMPT with Riya Testwal";
const USER_TEXT = "Riya ka kal 4 baje book karo";
const TOOL_ARG = "Riya Testwal";
const ALL: Capabilities = { tools: true, jsonSchema: true, jsonObject: true, thinkingControl: true };

type Captured = { url: string; init: RequestInit };

function fakeFetch(reply: unknown, status = 200, captured: Captured[] = []) {
  return (async (url: string, init: RequestInit) => {
    captured.push({ url, init });
    return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

const req = (mode: LlmRequest["mode"], extra: Partial<LlmRequest> = {}): LlmRequest => ({
  system: PROMPT,
  messages: [{ role: "user", content: USER_TEXT }],
  mode,
  maxTokens: 300,
  temperature: 0.2,
  signal: new AbortController().signal,
  ...extra,
});

const TOOLS_MODE: LlmRequest["mode"] = {
  kind: "tools",
  required: true,
  tools: [{ name: "find_patient", description: "Find", parameters: { type: "object", properties: { query: { type: "string" } } } }],
};
const SCHEMA_MODE: LlmRequest["mode"] = { kind: "json_schema", name: "env", schema: { type: "object" } };

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    mock.method(console, m, (...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
});
afterEach(() => mock.restoreAll());

function assertNothingSensitiveLogged() {
  const all = logs.join("\n");
  for (const secret of [KEY, PROMPT, USER_TEXT, TOOL_ARG, "provider said"]) assert.ok(!all.includes(secret), `log leaked: ${secret}`);
}

describe("Cohere adapter", () => {
  it("sends OpenAI-shaped tools with strict_tools and REQUIRED, and never response_format with tools", () => {
    const body = buildCohereBody("command-a-03-2025", req(TOOLS_MODE));
    assert.deepEqual(body.tools, [
      { type: "function", function: { name: "find_patient", description: "Find", parameters: { type: "object", properties: { query: { type: "string" } } } } },
    ]);
    assert.equal(body.strict_tools, true);
    assert.equal(body.tool_choice, "REQUIRED");
    assert.equal(body.response_format, undefined);
    assert.deepEqual((body.messages as unknown[])[0], { role: "system", content: PROMPT });
  });

  it("sends response_format json_object + json_schema for a schema request, without tools", () => {
    const body = buildCohereBody("m", req(SCHEMA_MODE));
    assert.deepEqual(body.response_format, { type: "json_object", json_schema: { type: "object" } });
    assert.equal(body.tools, undefined);
  });

  it("maps tool results and assistant tool calls to Cohere's message shapes", () => {
    const body = buildCohereBody("m", req(TOOLS_MODE, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", toolCalls: [{ id: "c1", name: "find_patient", args: { query: "x" } }] },
        { role: "tool", toolCallId: "c1", content: "{\"results\":[]}" },
      ],
    }));
    const messages = body.messages as Array<Record<string, unknown>>;
    assert.deepEqual(messages[2], { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "find_patient", arguments: "{\"query\":\"x\"}" } }] });
    assert.deepEqual(messages[3], { role: "tool", tool_call_id: "c1", content: [{ type: "document", document: { data: "{\"results\":[]}" } }] });
  });

  it("parses tool calls (arguments as a JSON string), drops tool_plan, reads billed usage; the key is only in the header", async () => {
    const captured: Captured[] = [];
    const reply = {
      finish_reason: "TOOL_CALL",
      message: { tool_plan: "I will search for Riya Testwal", tool_calls: [{ id: "t1", type: "function", function: { name: "find_patient", arguments: "{\"query\":\"Riya\"}" } }] },
      usage: { billed_units: { input_tokens: 120, output_tokens: 15 }, tokens: { input_tokens: 999, output_tokens: 999 } },
    };
    const p = createCohereProvider({ apiKey: KEY, model: "command-a-03-2025", fetchImpl: fakeFetch(reply, 200, captured) });
    const r = await p.complete(req(TOOLS_MODE));
    assert.deepEqual(r.turn, { kind: "tool_calls", calls: [{ id: "t1", name: "find_patient", args: { query: "Riya" } }] });
    assert.ok(!JSON.stringify(r).includes("I will search"));
    assert.deepEqual(r.usage, { inputTokens: 120, outputTokens: 15 });
    assert.equal(r.finishReason, "TOOL_CALL");
    assert.equal(captured[0]!.url, COHERE_CHAT_URL);
    assert.equal((captured[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
    assert.ok(!String(captured[0]!.init.body).includes(KEY));
  });

  it("parses a JSON reply (fenced or not) and falls back to usage.tokens", async () => {
    const reply = { message: { content: [{ type: "text", text: "```json\n{\"a\":1}\n```" }] }, usage: { tokens: { input_tokens: 5, output_tokens: 2 } } };
    const r = await createCohereProvider({ apiKey: KEY, model: "m", fetchImpl: fakeFetch(reply) }).complete(req(SCHEMA_MODE));
    assert.deepEqual(r.turn, { kind: "json", value: { a: 1 } });
    assert.deepEqual(r.usage, { inputTokens: 5, outputTokens: 2 });
  });

  it("maps every failure to a code and logs nothing sensitive", async () => {
    const cases: Array<[unknown, number, string]> = [
      ["{\"message\":\"provider said Riya Testwal\"}", 401, "http_401"],
      ["{}", 429, "rate_limited"],
      ["provider said boom", 500, "http_500"],
      ["not json", 200, "bad_json"],
      [{ message: { content: [] } }, 200, "empty_reply"],
      [{ message: { content: [{ type: "text", text: "not json" }] } }, 200, "bad_json"],
      [{ message: { tool_calls: [{ function: { name: "find_patient", arguments: "{bad" } }] } }, 200, "bad_output"],
    ];
    for (const [reply, status, code] of cases) {
      const mode = code === "bad_output" ? TOOLS_MODE : SCHEMA_MODE;
      await assert.rejects(
        createCohereProvider({ apiKey: KEY, model: "m", fetchImpl: fakeFetch(reply, status) }).complete(req(mode)),
        (e: unknown) => e instanceof LlmError && e.code === code,
        code,
      );
    }
    const down = (async () => {
      throw new TypeError("fetch failed: provider said Riya Testwal");
    }) as unknown as typeof fetch;
    await assert.rejects(createCohereProvider({ apiKey: KEY, model: "m", fetchImpl: down }).complete(req(SCHEMA_MODE)), (e: unknown) => (e as LlmError).code === "network");
    const slow = ((_: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    await assert.rejects(
      createCohereProvider({ apiKey: KEY, model: "m", fetchImpl: slow }).complete(req(SCHEMA_MODE, { signal: AbortSignal.timeout(5) })),
      (e: unknown) => (e as LlmError).code === "timeout",
    );
    const cancel = new AbortController();
    const pending = createCohereProvider({ apiKey: KEY, model: "m", fetchImpl: slow }).complete(req(SCHEMA_MODE, { signal: cancel.signal }));
    cancel.abort();
    await assert.rejects(pending, (e: unknown) => (e as LlmError).code === "aborted");
    assert.ok(logs.every((l) => /^\[llm\] cohere failed: [a-z_0-9]+$/.test(l)), logs.join("\n"));
    assertNothingSensitiveLogged();
  });
});

describe("Hugging Face adapter", () => {
  it("requires the router model to be pinned to one provider", () => {
    const router = "https://router.huggingface.co/v1";
    assert.equal(pinningProblem(router, "Qwen/Qwen3-32B:deepinfra"), null);
    for (const bad of ["Qwen/Qwen3-32B", "Qwen/Qwen3-32B:auto", "Qwen/Qwen3-32B:fastest", "Qwen/Qwen3-32B:cheapest", "qwen3", "Qwen/Qwen3-32B:deep infra"]) {
      assert.ok(pinningProblem(router, bad), bad);
    }
    assert.equal(pinningProblem("https://abc123.us-east-1.aws.endpoints.huggingface.cloud/v1", "tgi"), null);
    assert.throws(() => createHuggingFaceProvider({ token: KEY, model: "Qwen/Qwen3-32B:auto", caps: ALL }), /routing policy/);
    assert.throws(() => createHuggingFaceProvider({ token: KEY, model: "Qwen/Qwen3-32B", caps: ALL }), /pinned/);
  });

  it("builds tools, json_schema and json_object bodies; chat_template_kwargs only with thinking control", () => {
    const tools = buildHfBody("Q:p", ALL, req(TOOLS_MODE));
    assert.equal(tools.tool_choice, "required");
    assert.equal((tools.tools as unknown[]).length, 1);
    assert.deepEqual(tools.chat_template_kwargs, { enable_thinking: false });
    assert.equal(tools.stream, false);
    const schema = buildHfBody("Q:p", { ...ALL, thinkingControl: false }, req({ ...SCHEMA_MODE, strict: true } as LlmRequest["mode"]));
    assert.deepEqual(schema.response_format, { type: "json_schema", json_schema: { name: "env", schema: { type: "object" }, strict: true } });
    assert.equal(schema.chat_template_kwargs, undefined);
    assert.deepEqual(buildHfBody("Q:p", ALL, req({ kind: "json_object" })).response_format, { type: "json_object" });
  });

  it("strips <think> blocks, closed or not", () => {
    assert.equal(stripThinking("<think>Riya is P1</think>\n{\"a\":1}"), "{\"a\":1}");
    assert.equal(stripThinking("{\"a\":1}<think>unfinished"), "{\"a\":1}");
    assert.equal(stripThinking("<THINK></THINK>ok"), "ok");
  });

  it("parses replies, tool calls and usage, posts to <base>/chat/completions with the pinned model", async () => {
    const captured: Captured[] = [];
    const reply = {
      choices: [{ finish_reason: "stop", message: { content: "<think>hmm</think>{\"intent\":\"BOOK_APPOINTMENT\"}" } }],
      usage: { prompt_tokens: 210, completion_tokens: 30 },
    };
    const p = createHuggingFaceProvider({ token: KEY, model: "Qwen/Qwen3-32B:deepinfra", caps: ALL, fetchImpl: fakeFetch(reply, 200, captured) });
    const r = await p.complete(req(SCHEMA_MODE));
    assert.deepEqual(r.turn, { kind: "json", value: { intent: "BOOK_APPOINTMENT" } });
    assert.deepEqual(r.usage, { inputTokens: 210, outputTokens: 30 });
    assert.equal(captured[0]!.url, "https://router.huggingface.co/v1/chat/completions");
    assert.equal(JSON.parse(String(captured[0]!.init.body)).model, "Qwen/Qwen3-32B:deepinfra");
    assert.equal((captured[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);

    const toolReply = { choices: [{ message: { content: null, tool_calls: [{ id: "x", function: { name: "find_patient", arguments: { query: "Riya" } } }] } }] };
    const t = await createHuggingFaceProvider({ token: KEY, model: "Q/M:p", caps: ALL, fetchImpl: fakeFetch(toolReply) }).complete(req(TOOLS_MODE));
    assert.deepEqual(t.turn, { kind: "tool_calls", calls: [{ id: "x", name: "find_patient", args: { query: "Riya" } }] });
  });

  it("refuses a mode the probed capabilities don't include, without calling the network", async () => {
    let called = false;
    const p = createHuggingFaceProvider({
      token: KEY,
      model: "Q/M:p",
      caps: { tools: false, jsonSchema: false, jsonObject: true, thinkingControl: false },
      fetchImpl: (async () => {
        called = true;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    await assert.rejects(p.complete(req(TOOLS_MODE)), (e: unknown) => (e as LlmError).code === "unsupported_mode");
    await assert.rejects(p.complete(req(SCHEMA_MODE)), (e: unknown) => (e as LlmError).code === "unsupported_mode");
    assert.equal(called, false);
  });

  it("maps failures to codes (a reply that is only thinking is empty) and logs nothing sensitive", async () => {
    const cases: Array<[unknown, number, string]> = [
      ["{\"error\":\"provider said Riya Testwal\"}", 400, "http_400"],
      ["{}", 429, "rate_limited"],
      ["{}", 503, "http_503"],
      [{ choices: [{ message: { content: "<think>Riya Testwal is P1" } }] }, 200, "empty_reply"],
      [{ choices: [{ message: { content: "Sure! Riya Testwal" } }] }, 200, "bad_json"],
    ];
    for (const [reply, status, code] of cases) {
      await assert.rejects(
        createHuggingFaceProvider({ token: KEY, model: "Q/M:p", caps: ALL, fetchImpl: fakeFetch(reply, status) }).complete(req(SCHEMA_MODE)),
        (e: unknown) => e instanceof LlmError && e.code === code,
        code,
      );
    }
    assert.ok(logs.every((l) => /^\[llm\] huggingface failed: [a-z_0-9]+$/.test(l)), logs.join("\n"));
    assertNothingSensitiveLogged();
  });
});

describe("Cohere and the decision envelope (fixed after the first live eval, 2026-12-13)", () => {
  it("the envelope goes to Cohere as json_object with the schema in the prompt, never as json_schema", () => {
    // Cohere's JSON Schema mode answers HTTP 400 to oneOf, min/maxLength and min/maxItems, which the envelope uses.
    const provider = createCohereProvider({ apiKey: "k", model: "command-a-03-2025" });
    assert.equal(COHERE_CAPS.jsonSchema, false);
    const { mode, system } = chooseMode(provider, ENVELOPE, "SYS");
    assert.deepEqual(mode, { kind: "json_object" });
    assert.match(system, /^SYS\n\nReply with exactly one JSON object that matches this JSON Schema/);
    const body = buildCohereBody("command-a-03-2025", { system, messages: [{ role: "user", content: "x" }], mode, maxTokens: 400, temperature: 0, signal: new AbortController().signal });
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.ok(!JSON.stringify(body.response_format).includes("oneOf"));
  });
});
