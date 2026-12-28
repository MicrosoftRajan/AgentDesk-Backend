/* Plan 99 step 3: AI_DOCTOR_PROVIDER, and the summary route on the local model. */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { EnvValidationError } from "../src/config/env";
import { parseDoctorProviderEnv } from "../src/config/doctor-provider-env";
import { parsePatientProviderEnv } from "../src/config/patient-provider-env";
import { parseStaffProviderEnv } from "../src/config/staff-provider-env";
import { isLlmError } from "../src/services/llm/provider";
import { createDoctorLocal, describeProviders } from "../src/services/llm/select";

const local = { AI_DOCTOR_PROVIDER: "local", LOCAL_LLM_URL: "http://127.0.0.1:8080", LOCAL_LLM_MODEL: "qwen3-4b", DATABASE_URL: "postgres://app:secret-pw@127.0.0.1:5432/agentdesk_test" };
const refusal = (source: Record<string, string | undefined>): string => {
  try {
    parseDoctorProviderEnv(source);
    return "";
  } catch (e) {
    assert.ok(e instanceof EnvValidationError);
    return e.issues.join("\n");
  }
};

describe("AI_DOCTOR_PROVIDER", () => {
  it("is Cohere when unset, empty or cohere, whatever else is set", () => {
    for (const value of [undefined, "", " ", "cohere"]) assert.deepEqual(parseDoctorProviderEnv({ ...local, AI_STAFF_PROVIDER: "local", LOCAL_LLM_URL: "nonsense", AI_DOCTOR_PROVIDER: value }), { provider: "cohere" });
    assert.equal(createDoctorLocal({ provider: "cohere" }), undefined);
  });
  it("moves only doctors, and no other setting moves them", () => {
    assert.equal(parseDoctorProviderEnv(local).provider, "local");
    assert.equal(parseStaffProviderEnv(local).provider, "cohere");
    assert.equal(parsePatientProviderEnv(local).provider, "cohere");
    const { AI_DOCTOR_PROVIDER: _d, ...rest } = local;
    assert.equal(parseDoctorProviderEnv({ ...rest, AI_PATIENT_PROVIDER: "local" }).provider, "cohere");
  });
  const refused: Array<[string, Record<string, string | undefined>, RegExp]> = [
    ["another name", { AI_DOCTOR_PROVIDER: "qwen" }, /AI_DOCTOR_PROVIDER must be cohere or local/],
    ["staff on local too", { AI_STAFF_PROVIDER: " local " }, /together with AI_STAFF_PROVIDER/],
    ["patients on local too", { AI_PATIENT_PROVIDER: "local" }, /together with AI_PATIENT_PROVIDER/],
    ["production", { NODE_ENV: "production" }, /AI_DOCTOR_PROVIDER.*production/],
    ["speech-to-text at the same time", { ASR_URL: "http://127.0.0.1:8090" }, /ASR_URL/],
    ["a model on another machine", { LOCAL_LLM_URL: "http://10.0.0.2:8080" }, /LOCAL_LLM_URL/],
    ["the hosted database", { DATABASE_URL: "postgres://app:secret-pw@db.abc.supabase.co:5432/postgres" }, /DATABASE_URL on this computer/],
  ];
  for (const [name, change, expected] of refused)
    it(`refuses ${name}, without repeating the value`, () => {
      const message = refusal({ ...local, ...change });
      assert.match(message, expected);
      assert.doesNotMatch(message, /secret-pw|supabase\.co|10\.0\.0\.2|qwen/);
    });
  it("a failure is one request to this computer and none anywhere else", async () => {
    mock.method(console, "error", () => undefined);
    const hosts: string[] = [];
    const doctors = createDoctorLocal(parseDoctorProviderEnv(local), (async (url: string | URL) => {
      hosts.push(new URL(String(url)).host);
      throw new TypeError("fetch failed");
    }) as typeof fetch)!;
    await assert.rejects(doctors.provider.complete({ system: "s", messages: [{ role: "user", content: "x" }], mode: { kind: "json_object" }, maxTokens: 10, temperature: 0, signal: new AbortController().signal }), (e) => isLlmError(e) && e.code === "network");
    assert.deepEqual(hosts, ["127.0.0.1:8080"]);
    mock.restoreAll();
  });
  it("the start-up line names providers only", () => {
    const line = describeProviders({ provider: "cohere" }, true, { provider: "cohere" }, parseDoctorProviderEnv(local));
    assert.match(line, /staff assistant: cohere; patient assistant: cohere; doctor summary: local \(development only\)/);
    assert.doesNotMatch(line, /127|qwen|secret/);
  });
});
