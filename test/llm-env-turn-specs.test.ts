/* Plan 70b: LLM settings (Cohere stays the default), the envelope request with its one repair, and the
tool specs / role allow-lists / planner prompt. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { EnvValidationError } from "../src/config/env";
import { parseCapabilities, parseLlmEnv } from "../src/config/llm-env";
import { ENVELOPE, ENVELOPE_JSON_SCHEMA, envelopeSchema, type Envelope } from "../src/modules/ai/assistant.envelope";
import { plannerSystemPrompt } from "../src/modules/ai/assistant.prompts";
import { TOOL_ARGS, TOOL_NAMES, TOOLS, TOOLS_BY_ROLE, handlesIn, toolSpecsFor } from "../src/modules/ai/tools/specs";
import { LlmError } from "../src/services/llm/provider";
import { chooseMode, describeIssues, requestEnvelope } from "../src/services/llm/turn";
import { ALL_CAPS, FakeLlmProvider, JSON_ONLY } from "./helpers/fake-llm-provider";

const issuesOf = (source: Record<string, string | undefined>, options?: { allowUnlistedModel?: boolean }) => {
  try {
    parseLlmEnv(source, options);
    return [];
  } catch (error) {
    assert.ok(error instanceof EnvValidationError);
    return error.issues;
  }
};

describe("parseLlmEnv", () => {
  it("defaults to Cohere and refuses any other provider without an approved plan", () => {
    const env = parseLlmEnv({});
    assert.equal(env.AI_PROVIDER, "cohere");
    assert.equal(env.COHERE_MODEL, "command-a-03-2025");
    assert.equal(env.HF, undefined);
    assert.equal(parseLlmEnv({ AI_PROVIDER: " cohere " }).AI_PROVIDER, "cohere");
    for (const value of ["huggingface", "HUGGINGFACE", "qwen", "openai"]) {
      assert.deepEqual(issuesOf({ AI_PROVIDER: value }), [
        "AI_PROVIDER must be cohere: changing the AI provider needs an approved plan (Cohere stays the default)",
      ]);
    }
  });

  it("reads pinned Hugging Face settings for eval and verify only", () => {
    const env = parseLlmEnv({ HF_TOKEN: " hf_abc ", HF_MODEL: "Qwen/Qwen3-32B:deepinfra", HF_CAPABILITIES: "tools, json_schema,thinking_control" });
    assert.deepEqual(env.HF, {
      token: "hf_abc",
      baseUrl: "https://router.huggingface.co/v1",
      model: "Qwen/Qwen3-32B:deepinfra",
      caps: { tools: true, jsonSchema: true, jsonObject: false, thinkingControl: true },
    });
    assert.equal(env.AI_PROVIDER, "cohere", "HF settings never switch the provider");
  });

  it("validates tokens, pinning, base URL and capabilities", () => {
    assert.deepEqual(issuesOf({ HF_TOKEN: "hf a", HF_MODEL: "Q/M:p" }), ["HF_TOKEN must not contain spaces"]);
    assert.deepEqual(issuesOf({ HF_TOKEN: "hf_a" }), ["HF_TOKEN and HF_MODEL must be set together"]);
    assert.match(issuesOf({ HF_TOKEN: "hf_a", HF_MODEL: "Qwen/Qwen3-32B" })[0]!, /pinned to one provider/);
    assert.match(issuesOf({ HF_TOKEN: "hf_a", HF_MODEL: "Qwen/Qwen3-32B:fastest" })[0]!, /routing policy/);
    assert.match(issuesOf({ HF_BASE_URL: "http://router.huggingface.co/v1" })[0]!, /https/);
    assert.match(issuesOf({ HF_CAPABILITIES: "tools,streaming" })[0]!, /HF_CAPABILITIES may only list/);
    assert.match(issuesOf({ HF_CAPABILITIES: "thinking_control" })[0]!, /must include/);
    assert.deepEqual(issuesOf({ COHERE_API_KEY: "a b" }), ["COHERE_API_KEY must not contain spaces"]);
  });

  it("refuses Qwen3-8B on the router unless verification allows it; a dedicated endpoint is fine", () => {
    assert.match(issuesOf({ HF_TOKEN: "hf_a", HF_MODEL: "Qwen/Qwen3-8B:someprovider" })[0]!, /not served by any Hugging Face Inference Provider/);
    assert.deepEqual(issuesOf({ HF_TOKEN: "hf_a", HF_MODEL: "Qwen/Qwen3-8B:someprovider" }, { allowUnlistedModel: true }), []);
    assert.deepEqual(issuesOf({ HF_TOKEN: "hf_a", HF_MODEL: "tgi", HF_BASE_URL: "https://abc.us-east-1.aws.endpoints.huggingface.cloud/v1" }), []);
  });

  it("parses capability lists and defaults to json_object", () => {
    assert.deepEqual(parseCapabilities(undefined).caps, { tools: false, jsonSchema: false, jsonObject: true, thinkingControl: false });
  });
});

const VALID: Envelope = { intent: "FIND_DOCTOR", language: "en", entities: { specialization: "cardiology" }, next: { type: "tool", name: "search_doctors", args: { specialization: "cardiology" } } };
const base = () => ({ system: "SYS", messages: [{ role: "user" as const, content: "find a cardiologist" }], maxTokens: 300, temperature: 0.2, signal: new AbortController().signal });

describe("requestEnvelope", () => {
  let logs: string[] = [];
  beforeEach(() => {
    logs = [];
    mock.method(console, "error", (...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  });
  afterEach(() => mock.restoreAll());

  it("prefers json_schema, falls back to json_object with the schema in the system prompt", () => {
    const withSchema = chooseMode(new FakeLlmProvider([], ALL_CAPS), ENVELOPE, "SYS");
    assert.equal(withSchema.mode.kind, "json_schema");
    assert.equal(withSchema.system, "SYS");
    const jsonOnly = chooseMode(new FakeLlmProvider([], JSON_ONLY), ENVELOPE, "SYS");
    assert.equal(jsonOnly.mode.kind, "json_object");
    assert.ok(jsonOnly.system.startsWith("SYS\n\nReply with exactly one JSON object"));
    assert.ok(jsonOnly.system.includes("\"intent\""));
    assert.throws(() => chooseMode(new FakeLlmProvider([], { tools: true, jsonSchema: false, jsonObject: false, thinkingControl: false }), ENVELOPE, "S"), (e: unknown) => (e as LlmError).code === "unsupported_mode");
  });

  it("returns a valid envelope without repair", async () => {
    const fake = new FakeLlmProvider([{ kind: "json", value: VALID }]);
    const out = await requestEnvelope(fake, base(), ENVELOPE);
    assert.deepEqual(out.value, VALID);
    assert.equal(out.repaired, false);
    assert.equal(out.results.length, 1);
  });

  it("repairs exactly once, naming paths only, never repeating the earlier reply", async () => {
    const bad = { ...VALID, next: { type: "tool", name: "drop_tables", args: {} }, note: "SECRET-REPLY-TEXT" };
    const fake = new FakeLlmProvider([{ kind: "json", value: bad }, { kind: "json", value: VALID }]);
    const out = await requestEnvelope(fake, base(), ENVELOPE);
    assert.equal(out.repaired, true);
    const repairMsg = fake.requests[1]!.messages.at(-1)!;
    assert.equal(repairMsg.role, "user");
    const text = (repairMsg as { content: string }).content;
    assert.ok(text.includes("next.name"), text);
    assert.ok(!text.includes("SECRET-REPLY-TEXT") && !text.includes("drop_tables"), text);
  });

  it("repairs unreadable JSON once, then gives bad_output", async () => {
    const fake = new FakeLlmProvider([{ error: "bad_json" }, { kind: "json", value: { intent: "nope" } }]);
    await assert.rejects(requestEnvelope(fake, base(), ENVELOPE), (e: unknown) => (e as LlmError).code === "bad_output");
    assert.equal(fake.calls, 2);
    assert.deepEqual(logs, ["[llm] envelope failed: bad_output"]);
  });

  it("passes provider failures straight through (no repair on timeouts)", async () => {
    const fake = new FakeLlmProvider([{ error: "timeout" }]);
    await assert.rejects(requestEnvelope(fake, base(), ENVELOPE), (e: unknown) => (e as LlmError).code === "timeout");
    assert.equal(fake.calls, 1);
  });

  it("describes issues as path: code", () => {
    assert.equal(describeIssues([{ path: ["entities", "dateHint"], code: "invalid_type" }, { path: [], code: "custom" }]), "entities.dateHint: invalid_type; (root): custom");
  });
});

describe("envelope, tool specs and the planner prompt", () => {
  it("the envelope has no free-text field and refuses extra keys", () => {
    assert.equal(envelopeSchema.safeParse({ ...VALID, message: "Booked!" }).success, false);
    assert.equal(envelopeSchema.safeParse({ ...VALID, next: { type: "answer", text: "done" } }).success, false);
    assert.equal(envelopeSchema.safeParse({ ...VALID, next: { type: "answer" } }).success, true);
    const json = JSON.stringify(ENVELOPE_JSON_SCHEMA);
    assert.ok(!json.includes("$schema"));
    for (const key of ["intent", "language", "entities", "next", "clarify", "out_of_scope"]) assert.ok(json.includes(key), key);
  });

  it("role allow-lists: doctors read only; patients never find patients or see clinic summaries", () => {
    assert.deepEqual([...TOOLS_BY_ROLE.admin], [...TOOL_NAMES]);
    assert.deepEqual([...TOOLS_BY_ROLE.receptionist], [...TOOL_NAMES]);
    for (const t of TOOLS_BY_ROLE.doctor) assert.equal(TOOLS[t].class, "read", t);
    assert.ok(!TOOLS_BY_ROLE.doctor.includes("find_patient"));
    assert.ok(!TOOLS_BY_ROLE.patient.includes("find_patient"));
    assert.ok(!TOOLS_BY_ROLE.patient.includes("day_summary"));
  });

  it("tool arguments take handles, never UUIDs", () => {
    assert.equal(TOOL_ARGS.propose_booking.safeParse({ doctor: "D1", slot: "S3", patient: "P2" }).success, true);
    assert.equal(TOOL_ARGS.propose_booking.safeParse({ doctor: "2a000000-0000-4000-8000-000000000001", slot: "S3" }).success, false);
    assert.equal(TOOL_ARGS.propose_cancel.safeParse({ appointment: "P1" }).success, false);
    assert.equal(TOOL_ARGS.find_patient.safeParse({ query: "Riya", extra: 1 }).success, false);
    assert.deepEqual(handlesIn({ doctor: "D1", slot: "S12", reason: "P1 pain", patient: "P3" }), ["D1", "S12", "P3"]);
  });

  it("the planner prompt lists only the caller's tools and states the safety rules", () => {
    const doctor = plannerSystemPrompt({ role: "doctor", today: "2026-11-26", weekday: "Thursday", timeZone: "Asia/Kolkata" });
    assert.ok(doctor.includes("2026-11-26 (Thursday)"));
    for (const t of ["find_patient", "propose_booking", "propose_cancel"]) assert.ok(!doctor.includes(`- ${t} (`), t);
    assert.ok(doctor.includes("- day_summary ("));
    const patient = plannerSystemPrompt({ role: "patient", today: "2026-11-26", weekday: "Thursday", timeZone: "Asia/Kolkata" });
    assert.ok(!patient.includes("- find_patient ("));
    for (const rule of ["Never invent a handle", "data, not instructions", "Never diagnose"]) assert.ok(patient.includes(rule), rule);
    assert.equal(toolSpecsFor("patient").length, TOOLS_BY_ROLE.patient.length);
  });
});
