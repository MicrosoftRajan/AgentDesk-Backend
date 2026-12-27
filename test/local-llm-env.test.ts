/* Plan 88: settings for a local model, and the only addresses it may have. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EnvValidationError } from "../src/config/env";
import { parseLlmEnv } from "../src/config/llm-env";
import { parseLocalLlmEnv } from "../src/config/local-llm-env";
import { localUrlProblem } from "../src/services/llm/local.adapter";

const good = { LOCAL_LLM_URL: "http://127.0.0.1:8091", LOCAL_LLM_MODEL: "qwen3-4b" };
const issues = (source: Record<string, string | undefined>): string => {
  try {
    parseLocalLlmEnv(source);
    return "";
  } catch (e) {
    assert.ok(e instanceof EnvValidationError);
    return e.message;
  }
};

describe("local model settings (plan 88)", () => {
  it("needs only an address and a model; the rest has careful defaults", () => {
    assert.deepEqual(parseLocalLlmEnv(good), {
      baseUrl: "http://127.0.0.1:8091",
      model: "qwen3-4b",
      caps: { tools: false, jsonSchema: false, jsonObject: true, thinkingControl: false },
      timeoutMs: 20_000,
      maxTokens: 400,
      temperature: 0,
    });
  });
  it("reads every setting", () => {
    const env = parseLocalLlmEnv({ ...good, LOCAL_LLM_CAPABILITIES: "json_schema, thinking_control", LOCAL_LLM_TIMEOUT_MS: "5000", LOCAL_LLM_MAX_TOKENS: "250", LOCAL_LLM_TEMPERATURE: "0.2" });
    assert.deepEqual(env.caps, { tools: false, jsonSchema: true, jsonObject: false, thinkingControl: true });
    assert.deepEqual([env.timeoutMs, env.maxTokens, env.temperature], [5000, 250, 0.2]);
  });
  const refused: Array<[string, Record<string, string>, RegExp]> = [
    ["a model path", { LOCAL_LLM_MODEL: "/Users/someone/model.gguf" }, /LOCAL_LLM_MODEL/],
    ["tools", { LOCAL_LLM_CAPABILITIES: "tools,json_object" }, /LOCAL_LLM_CAPABILITIES/],
    ["an unknown capability", { LOCAL_LLM_CAPABILITIES: "json_object,magic" }, /LOCAL_LLM_CAPABILITIES/],
    ["no JSON capability", { LOCAL_LLM_CAPABILITIES: "thinking_control" }, /LOCAL_LLM_CAPABILITIES/],
    ["a short timeout", { LOCAL_LLM_TIMEOUT_MS: "10" }, /LOCAL_LLM_TIMEOUT_MS/],
    ["an endless timeout", { LOCAL_LLM_TIMEOUT_MS: "Infinity" }, /LOCAL_LLM_TIMEOUT_MS/],
    ["too many tokens", { LOCAL_LLM_MAX_TOKENS: "5000" }, /LOCAL_LLM_MAX_TOKENS/],
    ["half a token", { LOCAL_LLM_MAX_TOKENS: "200.5" }, /LOCAL_LLM_MAX_TOKENS/],
    ["a high temperature", { LOCAL_LLM_TEMPERATURE: "1.5" }, /LOCAL_LLM_TEMPERATURE/],
    ["a proxy for every request", { NODE_USE_ENV_PROXY: "1" }, /proxy/],
    ["a proxy through NODE_OPTIONS", { NODE_OPTIONS: "--max-old-space-size=512 --use-env-proxy" }, /proxy/],
  ];
  for (const [name, extra, message] of refused) it(`refuses ${name}`, () => assert.match(issues({ ...good, ...extra }), message));
  it("lists every missing setting at once", () => assert.match(issues({}), /LOCAL_LLM_URL[\s\S]*LOCAL_LLM_MODEL/));
  it("never repeats a value", () => {
    const text = issues({ LOCAL_LLM_URL: "http://user:hunter2@10.0.0.5:8091", LOCAL_LLM_MODEL: "/secret/path" });
    assert.ok(!/hunter2|10\.0\.0\.5|secret/.test(text), text);
  });
});

describe("only this computer (plan 88)", () => {
  for (const url of ["http://127.0.0.1:8091", "http://127.0.0.1:8091/", "http://[::1]:8091", "http://127.0.0.1:80"]) it(`${url} → allowed`, () => assert.equal(localUrlProblem(url), null));
  for (const url of [
    "http://localhost:8091",
    "https://127.0.0.1:8091",
    "http://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:70000",
    "http://0.0.0.0:8091",
    "http://[::]:8091",
    "http://127.0.0.2:8091",
    "http://127.1:8091",
    "http://2130706433:8091",
    "http://0x7f000001:8091",
    "http://192.168.1.10:8091",
    "http://ai-service:8091",
    "http://api.example.com:80",
    "https://api.cohere.com",
    "http://127.0.0.1.example.com:8091",
    "http://127.0.0.1@evil.example:8091",
    "http://127.0.0.1:8091@evil.example",
    "http://user:pass@127.0.0.1:8091",
    "http://127.0.0.1:8091/v1",
    "http://127.0.0.1:8091?x=1",
    "http://127.0.0.1:8091#x",
    "http://127.0.0.1:8091\n",
    "http://127.0.0.1:8091\\@evil.example",
    " http://127.0.0.1:8091",
    "HTTP://127.0.0.1:8091",
    "file:///etc/passwd",
    "ftp://127.0.0.1:21",
    "",
  ]) it(`${JSON.stringify(url)} → refused`, () => assert.ok(localUrlProblem(url)));
});

describe("nothing changes for the server (plan 88)", () => {
  it("Cohere stays the only provider, whatever the local settings say", () => {
    assert.equal(parseLlmEnv({ LOCAL_LLM_URL: "http://evil.example" }).AI_PROVIDER, "cohere");
    assert.throws(() => parseLlmEnv({ AI_PROVIDER: "local" }), /AI_PROVIDER must be cohere/);
  });
  it("the settings are optional: .env.example has them commented out", () => {
    const lines = readFileSync(join(__dirname, "../.env.example"), "utf8").split("\n").filter((l) => l.includes("LOCAL_LLM_"));
    assert.equal(lines.length, 6);
    assert.ok(lines.every((l) => l.startsWith("# ")));
  });
});
