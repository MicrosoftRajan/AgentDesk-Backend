/* Plan 98 step 3: which model reads the patients' messages, when the local one is refused, and its lock. */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { loadCases, loadSet } from "../eval/extraction/case.schema";
import { EnvValidationError } from "../src/config/env";
import { parsePatientProviderEnv } from "../src/config/patient-provider-env";
import { parseStaffProviderEnv } from "../src/config/staff-provider-env";
import { cleanText, findQuote } from "../src/modules/ai/extraction/extraction.evidence";
import { patientExtractionSchema } from "../src/modules/ai/extraction/patient.contract";
import { PATIENT_EXAMPLES, PATIENT_PROMPT } from "../src/modules/ai/extraction/patient.prompt";
import { isLlmError } from "../src/services/llm/provider";
import { createPatientExtraction, createStaffExtraction, describeProviders, LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED } from "../src/services/llm/select";

const local = { AI_PATIENT_PROVIDER: "local", LOCAL_LLM_URL: "http://127.0.0.1:8080", LOCAL_LLM_MODEL: "qwen3-4b", DATABASE_URL: "postgres://app:secret-pw@127.0.0.1:5432/agentdesk_test" };
const refusal = (source: Record<string, string | undefined>): string => {
  try {
    parsePatientProviderEnv(source);
    return "";
  } catch (e) {
    assert.ok(e instanceof EnvValidationError);
    return e.issues.join("\n");
  }
};

describe("AI_PATIENT_PROVIDER", () => {
  it("is Cohere when unset, empty or cohere, whatever else is set, also with staff on local", () => {
    for (const value of [undefined, "", " ", "cohere"]) assert.deepEqual(parsePatientProviderEnv({ ...local, AI_STAFF_PROVIDER: "local", LOCAL_LLM_URL: "nonsense", AI_PATIENT_PROVIDER: value }), { provider: "cohere" });
    assert.equal(createPatientExtraction({ provider: "cohere" }), undefined);
  });
  it("AI_STAFF_PROVIDER alone never moves patients, and the other way round", () => {
    const { AI_PATIENT_PROVIDER: _p, ...rest } = local;
    assert.equal(parsePatientProviderEnv({ ...rest, AI_STAFF_PROVIDER: "local" }).provider, "cohere");
    assert.equal(parseStaffProviderEnv(local).provider, "cohere");
    assert.equal(parsePatientProviderEnv(local).provider, "local");
  });
  const refused: Array<[string, Record<string, string | undefined>, RegExp]> = [
    ["another name", { AI_PATIENT_PROVIDER: "qwen" }, /AI_PATIENT_PROVIDER must be cohere or local/],
    ["staff on local too", { AI_STAFF_PROVIDER: " local " }, /can't both be local/],
    ["production", { NODE_ENV: "production" }, /AI_PATIENT_PROVIDER.*production/],
    ["speech-to-text at the same time", { ASR_URL: "http://127.0.0.1:8090" }, /ASR_URL/],
    ["no model address", { LOCAL_LLM_URL: undefined }, /LOCAL_LLM_URL/],
    ["a model on another machine", { LOCAL_LLM_URL: "http://10.0.0.2:8080" }, /LOCAL_LLM_URL/],
    ["no database", { DATABASE_URL: undefined }, /DATABASE_URL on this computer/],
    ["the hosted database", { DATABASE_URL: "postgres://app:secret-pw@db.abc.supabase.co:5432/postgres" }, /DATABASE_URL on this computer/],
    ["localhost, which can point elsewhere", { DATABASE_URL: "postgres://app:secret-pw@localhost:5432/x" }, /DATABASE_URL on this computer/],
  ];
  for (const [name, change, expected] of refused)
    it(`refuses ${name}, without repeating the value`, () => {
      const message = refusal({ ...local, ...change });
      assert.match(message, expected);
      assert.doesNotMatch(message, /secret-pw|supabase\.co|10\.0\.0\.2|qwen/);
    });
});

describe("the patients' local model", () => {
  it("the lock is on, and the staff lock is a separate one", () => {
    assert.equal(LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED, false);
    assert.equal(createPatientExtraction(parsePatientProviderEnv(local))!.draftsCanBeConfirmed, false);
    assert.equal(createStaffExtraction(parseStaffProviderEnv(local)), undefined);
  });
  it("a failure is one request to this computer and none anywhere else", async () => {
    mock.method(console, "error", () => undefined);
    mock.method(console, "warn", () => undefined);
    const hosts: string[] = [];
    const patients = createPatientExtraction(parsePatientProviderEnv(local), (async (url: string | URL) => {
      hosts.push(new URL(String(url)).host);
      throw new TypeError("fetch failed");
    }) as typeof fetch)!;
    const request = { system: "s", messages: [{ role: "user" as const, content: "x" }], mode: { kind: "json_object" as const }, maxTokens: 10, temperature: 0, signal: new AbortController().signal };
    await assert.rejects(patients.provider.complete(request), (e) => isLlmError(e) && e.code === "network");
    assert.deepEqual(hosts, ["127.0.0.1:8080"]);
    mock.restoreAll();
  });
  it("the start-up line names providers only", () => {
    const line = describeProviders({ provider: "cohere" }, true, parsePatientProviderEnv(local));
    assert.match(line, /staff assistant: cohere; patient assistant: local \(development only, drafts can't be confirmed\); doctor summary: cohere/);
    assert.doesNotMatch(line, /127|qwen|secret/);
  });
});

describe("the patient prompt", () => {
  it("names every key of the reply, and its examples follow its own rules", () => {
    for (const key of Object.keys(patientExtractionSchema.shape)) assert.ok(PATIENT_PROMPT.includes(key), key);
    for (const { message, reply } of PATIENT_EXAMPLES) {
      assert.ok(patientExtractionSchema.safeParse(reply).success, message);
      for (const [key, quote] of Object.entries(reply)) if (key !== "intent" && key !== "language" && quote !== null) assert.ok(findQuote(cleanText(message), quote).length > 0, `${message}: ${quote}`);
    }
    assert.doesNotMatch(PATIENT_PROMPT, /patient ?id|appointment ?id|SQL/i);
  });
  it("repeats no test sentence", () => {
    const told = cleanText(PATIENT_PROMPT);
    for (const c of [...loadCases(), ...loadSet("known")]) assert.ok(!told.includes(cleanText(c.transcript)), c.id);
  });
});
