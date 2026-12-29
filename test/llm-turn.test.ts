/* Plans 70b and 100: how the reply's shape is asked for, and reading what the server can do. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCapabilities } from "../src/config/local-llm-env";
import { EXTRACTION } from "../src/modules/ai/extraction/extraction.schema";
import { isLlmError } from "../src/services/llm/provider";
import { chooseMode } from "../src/services/llm/turn";
import { ALL_CAPS, FakeLlmProvider, JSON_ONLY } from "./helpers/fake-llm-provider";

describe("chooseMode", () => {
  it("prefers json_schema, and falls back to json_object with the schema in the system prompt", () => {
    const withSchema = chooseMode(new FakeLlmProvider([], ALL_CAPS), EXTRACTION, "SYS");
    assert.deepEqual([withSchema.mode.kind, withSchema.system], ["json_schema", "SYS"]);
    const jsonOnly = chooseMode(new FakeLlmProvider([], JSON_ONLY), EXTRACTION, "SYS");
    assert.equal(jsonOnly.mode.kind, "json_object");
    assert.ok(jsonOnly.system.startsWith("SYS\n\nReply with exactly one JSON object"));
    assert.ok(jsonOnly.system.includes('"intent"'));
  });
  it("a provider with neither is refused", () => {
    const none = { tools: true, jsonSchema: false, jsonObject: false, thinkingControl: false };
    assert.throws(() => chooseMode(new FakeLlmProvider([], none), EXTRACTION, "S"), (e) => isLlmError(e) && e.code === "unsupported_mode");
  });
});

describe("parseCapabilities", () => {
  it("reads a list, in any case and spacing, and names what it doesn't know", () => {
    assert.deepEqual(parseCapabilities(" JSON_Schema, thinking_control ,streaming"), { caps: { tools: false, jsonSchema: true, jsonObject: false, thinkingControl: true }, unknown: ["streaming"] });
    assert.deepEqual(parseCapabilities("").caps, { tools: false, jsonSchema: false, jsonObject: false, thinkingControl: false });
  });
});
