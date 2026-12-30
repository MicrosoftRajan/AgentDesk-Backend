/* Plan 100: LOCAL_LLM_URL switches the AI on, when it is refused, what each of the three gets, and that nothing
in the server can ask a hosted model. Replaces the tests of AI_STAFF_, AI_PATIENT_ and AI_DOCTOR_PROVIDER. */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { parseAiEnv, removedAiSettings } from "../src/config/ai-env";
import { EnvValidationError } from "../src/config/env";
import type { LocalLlmEnv } from "../src/config/local-llm-env";
import { localHealth } from "../src/services/llm/local.adapter";
import { isLlmError } from "../src/services/llm/provider";
import { createDoctorLocal, createLocalRuntime, createPatientExtraction, createStaffExtraction, describeAi, LOCAL_DOCTOR_QUESTIONS_ENABLED, LOCAL_DRAFTS_CAN_BE_SENT, LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED } from "../src/services/llm/select";

const good = {
  LOCAL_LLM_URL: "http://127.0.0.1:8080",
  LOCAL_LLM_MODEL: "qwen3-4b",
  DATABASE_URL: "postgres://app:secret-pw@127.0.0.1:5432/agentdesk_test",
};
/* This Mac's own memory must not decide a test. */
const GB = 1024 ** 3;
const parse = (source: Record<string, string | undefined>, memory = 8 * GB) => parseAiEnv(source, memory).local;
const refusal = (source: Record<string, string | undefined>, memory?: number): string => {
  try {
    parse(source, memory);
    return "";
  } catch (e) {
    assert.ok(e instanceof EnvValidationError);
    return e.issues.join("\n");
  }
};

describe("the one AI setting (plan 100)", () => {
  it("is off without an address, whatever else is set, also in production", () => {
    for (const url of [undefined, "", " "]) assert.equal(parse({ ...good, LOCAL_LLM_URL: url, LOCAL_LLM_MODEL: "nonsense!", NODE_ENV: "production" }), undefined);
    assert.equal(parse({ COHERE_API_KEY: "k", AI_PROVIDER: "cohere", AI_STAFF_PROVIDER: "local", DATABASE_URL: "postgres://x:y@db.abc.supabase.co/postgres" }), undefined);
  });
  it("is on with made-up data on this computer", () => {
    for (const host of ["127.0.0.1", "[::1]"]) assert.equal(parse({ ...good, DATABASE_URL: `postgres://app:pw@${host}:5432/x` })?.model, "qwen3-4b");
  });
  const refused: Array<[string, Record<string, string | undefined>, RegExp]> = [
    ["production", { NODE_ENV: "production" }, /production/],
    ["speech-to-text at the same time on a small computer", { ASR_URL: "http://127.0.0.1:8090" }, /ASR_URL/],
    ["a model on another machine", { LOCAL_LLM_URL: "http://10.0.0.2:8080" }, /LOCAL_LLM_URL/],
    ["a hosted model", { LOCAL_LLM_URL: "https://api.example.com" }, /LOCAL_LLM_URL/],
    ["no database", { DATABASE_URL: undefined }, /DATABASE_URL on this computer/],
    ["the hosted database", { DATABASE_URL: "postgres://app:secret-pw@db.abc.supabase.co:5432/postgres" }, /DATABASE_URL on this computer/],
    ["localhost, which can point elsewhere", { DATABASE_URL: "postgres://app:secret-pw@localhost:5432/x" }, /DATABASE_URL on this computer/],
    ["a name that only starts like this computer", { DATABASE_URL: "postgres://app:secret-pw@127.0.0.1.example.com/x" }, /DATABASE_URL on this computer/],
    ["a host parameter that replaces the address", { DATABASE_URL: "postgres://app:secret-pw@127.0.0.1/x?host=db.abc.supabase.co" }, /DATABASE_URL on this computer/],
    ["a broken address", { DATABASE_URL: "secret-pw" }, /DATABASE_URL on this computer/],
  ];
  for (const [name, change, expected] of refused)
    it(`refuses ${name}, without repeating the value`, () => {
      const message = refusal({ ...good, ...change });
      assert.match(message, expected);
      assert.doesNotMatch(message, /secret-pw|supabase\.co|10\.0\.0\.2|example\.com/);
    });
  describe("real data (plan 101)", () => {
    const hosted = { ...good, NODE_ENV: "production", DATABASE_URL: "postgres://app:secret-pw@db.abc.supabase.co:5432/postgres", LOCAL_LLM_URL: "http://host.docker.internal:8080" };
    const real = { ...hosted, LOCAL_LLM_REAL_DATA: "1" };
    it("needs its own switch: without it, all three are refused", () => {
      for (const off of [undefined, "", "0", "true", "yes"]) assert.equal(refusal({ ...hosted, LOCAL_LLM_REAL_DATA: off }).split("\n").length, 3);
    });
    it("with it, the hosted database, the production image and the container's address are accepted", () => {
      const env = parseAiEnv(real, 4 * GB);
      assert.deepEqual([env.local?.baseUrl, env.realData], ["http://host.docker.internal:8080", true]);
      assert.equal(parseAiEnv(good, 8 * GB).realData, false);
    });
    it("the switch alone turns nothing on", () => assert.deepEqual(parseAiEnv({ ...real, LOCAL_LLM_URL: "" }), { local: undefined, realData: false }));
    it("not with the patients' assistant, and not with speech-to-text on a small computer", () => {
      assert.match(refusal({ ...real, AI_PATIENT_ASSISTANT: "1" }), /AI_PATIENT_ASSISTANT/);
      assert.equal(refusal({ ...real, AI_PATIENT_ASSISTANT: "0" }), "");
      assert.match(refusal({ ...real, ASR_URL: "http://ai-service:8090" }), /ASR_URL/);
    });
    it("no other address is accepted", () => {
      for (const url of ["http://host.docker.internal:8081", "https://host.docker.internal:8080", "http://host.docker.internal.example.com:8080", "http://host.docker.internal:8080/v1", "http://x@host.docker.internal:8080", "http://10.0.0.2:8080", "https://api.example.com"])
        assert.match(refusal({ ...real, LOCAL_LLM_URL: url }), /LOCAL_LLM_URL must be/, url);
    });
    it("the locks stay on, and requests go to that address only", async () => {
      mock.method(console, "error", () => undefined);
      const env = parseAiEnv(real, 4 * GB).local!;
      assert.equal(createStaffExtraction(env).draftsCanBeSent, false);
      assert.equal(createPatientExtraction(env).draftsCanBeConfirmed, false);
      const urls: string[] = [];
      const fetchImpl = (async (url: string | URL) => { urls.push(String(url)); throw new TypeError("fetch failed"); }) as typeof fetch;
      await assert.rejects(createStaffExtraction(env, fetchImpl).provider.complete({ system: "s", messages: [{ role: "user", content: "x" }], mode: { kind: "json_object" }, maxTokens: 10, temperature: 0, signal: new AbortController().signal }));
      assert.equal(await localHealth(env.baseUrl, fetchImpl, true), false);
      assert.deepEqual(urls, ["http://host.docker.internal:8080/v1/chat/completions", "http://host.docker.internal:8080/health"]);
      mock.restoreAll();
    });
    it("the start-up line says so", () => assert.match(describeAi(true, true), /REAL DATA.*drafts can't be sent or confirmed/));
  });
  describe("real data for patients (plan 102)", () => {
    const real = { ...good, NODE_ENV: "production", DATABASE_URL: "postgres://app:secret-pw@db.abc.supabase.co:5432/postgres", LOCAL_LLM_URL: "http://host.docker.internal:8080", LOCAL_LLM_REAL_DATA: "1", AI_PATIENT_ASSISTANT: "1" };
    const patients = (source: Record<string, string | undefined>) => ((e) => e.local !== undefined && e.realPatients)(parseAiEnv(source, 4 * GB));
    it("needs a switch of its own", () => {
      for (const off of [undefined, "", "0", "true", "yes"]) assert.match(refusal({ ...real, LOCAL_LLM_REAL_DATA_PATIENTS: off }), /AI_PATIENT_ASSISTANT/);
      assert.equal(patients({ ...real, LOCAL_LLM_REAL_DATA_PATIENTS: "1" }), true);
    });
    it("doesn't replace the other switches, and says nothing about patients who are off", () => {
      assert.equal(refusal({ ...real, LOCAL_LLM_REAL_DATA_PATIENTS: "1", LOCAL_LLM_REAL_DATA: "0" }).split("\n").length, 3);
      assert.equal(patients({ ...real, LOCAL_LLM_REAL_DATA_PATIENTS: "1", AI_PATIENT_ASSISTANT: "0" }), false);
      assert.match(refusal({ ...real, LOCAL_LLM_REAL_DATA_PATIENTS: "1", AI_TEST_UNLOCK: "1" }), /AI_TEST_UNLOCK can't be used/);
    });
    it("all three locks stay on", () => {
      const env = parseAiEnv({ ...real, LOCAL_LLM_REAL_DATA_PATIENTS: "1" }, 4 * GB).local!;
      const runtime = createLocalRuntime(env, { monitor: () => ({ start() {}, stop() {}, healthy: () => true }) });
      assert.deepEqual([runtime.staff.draftsCanBeSent, runtime.patients.draftsCanBeConfirmed, runtime.doctorQuestions], [false, false, false]);
    });
    it("the start-up line says so", () => {
      assert.match(describeAi(true, true, false, true), /REAL DATA.*patients' assistant ON, not validated: drafts can't be sent or confirmed/);
      assert.match(describeAi(true, true), /patients' assistant off/);
    });
  });
  describe("the test unlock (plan 104)", () => {
    const test = { ...good, DATABASE_URL: "postgresql://agentdesk_app:secret-pw@127.0.0.1:5555/agentdesk_local", AI_TEST_UNLOCK: "1", AI_PATIENT_ASSISTANT: "1", ASR_URL: "http://127.0.0.1:8090" };
    const unlocked = (source: Record<string, string | undefined>) => ((e) => e.local !== undefined && e.testUnlock)(parseAiEnv(source, 8 * GB));
    it("only with 1, and with the throwaway database; it also allows Whisper next to Qwen on 8 GB", () => {
      assert.equal(unlocked(test), true);
      for (const off of [undefined, "", "0", "true", "yes"]) assert.equal(unlocked({ ...test, ASR_URL: undefined, AI_TEST_UNLOCK: off }), false);
      assert.match(refusal({ ...test, AI_TEST_UNLOCK: "0" }), /ASR_URL/);
    });
    const elsewhere = ["postgres://app:secret-pw@db.abc.supabase.co:5432/agentdesk_local", "postgres://app:secret-pw@127.0.0.1:5432/postgres", "postgres://app:secret-pw@127.0.0.1:5432/agentdesk_local2", "postgres://app:secret-pw@localhost:5432/agentdesk_local", "postgres://app:secret-pw@127.0.0.1/agentdesk_local?host=db.abc.supabase.co", "postgres://app:secret-pw@127.0.0.1/agentdesk_local?port=6543", "secret-pw", undefined];
    for (const [i, url] of elsewhere.entries())
      it(`refuses another database (${i + 1}), without repeating it`, () => {
        const message = refusal({ ...test, DATABASE_URL: url });
        assert.match(message, /AI_TEST_UNLOCK needs the throwaway database/);
        assert.doesNotMatch(message, /secret-pw|supabase\.co/);
      });
    it("refuses real data and production", () => {
      assert.match(refusal({ ...test, LOCAL_LLM_REAL_DATA: "1" }), /AI_TEST_UNLOCK can't be used with LOCAL_LLM_REAL_DATA/);
      assert.match(refusal({ ...test, NODE_ENV: "production" }), /AI_TEST_UNLOCK is refused/);
    });
    it("no Docker file sets it", () => {
      for (const file of ["../docker-compose.yml", "../docker-compose.qwen.yml", "Dockerfile"]) {
        const path = join(__dirname, "..", file);
        if (existsSync(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /AI_TEST_UNLOCK/, file); // the compose files live outside this repository
      }
    });
    it("the start-up line says so", () => assert.match(describeAi(true, false, true), /TEST UNLOCK: made-up data only/));
  });
  it("speech-to-text and the language model need 16 GB together", () => {
    const both = { ...good, ASR_URL: "http://127.0.0.1:8090" };
    assert.match(refusal(both, 14 * GB), /less than 16 GB/);
    for (const memory of [15.5 * GB, 16 * GB, 64 * GB]) assert.equal(refusal(both, memory), "");
  });
  it("reports every problem at once", () => assert.equal(refusal({ ...good, NODE_ENV: "production", ASR_URL: "x", DATABASE_URL: "x", LOCAL_LLM_MODEL: "" }).split("\n").length, 4));
  it("old settings are named at start-up, never their values, and only when they hold something", () => {
    const line = removedAiSettings({ ...good, COHERE_API_KEY: "secret-1", HF_TOKEN: "secret-2", AI_DOCTOR_PROVIDER: "secret-3", AI_PROVIDER: "cohere", COHERE_MODEL: " " })!;
    assert.match(line, /AI_DOCTOR_PROVIDER, AI_PROVIDER, COHERE_API_KEY, HF_TOKEN\. /);
    assert.doesNotMatch(line, /secret|COHERE_MODEL|LOCAL_LLM/);
    assert.equal(removedAiSettings({ ...good, AI_PATIENT_ASSISTANT: "1", COHERE_API_KEY: "" }), null);
  });
  it("the start-up line holds no setting's value", () => {
    assert.match(describeAi(true), /development only: drafts can't be sent or confirmed/);
    assert.match(describeAi(false), /off/);
  });
});

describe("staff, patients and doctors (plan 100)", () => {
  afterEach(() => mock.restoreAll());
  it("both locks are on, and doctors' questions are off", () => {
    assert.deepEqual([LOCAL_DRAFTS_CAN_BE_SENT, LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED, LOCAL_DOCTOR_QUESTIONS_ENABLED], [false, false, false]);
    assert.equal(createStaffExtraction(parse(good)!).draftsCanBeSent, false);
    assert.equal(createPatientExtraction(parse(good)!).draftsCanBeConfirmed, false);
  });
  const request = { system: "s", messages: [{ role: "user" as const, content: "x" }], mode: { kind: "json_object" as const }, maxTokens: 10, temperature: 0, signal: new AbortController().signal };
  for (const [name, create] of [["staff", createStaffExtraction], ["patients", createPatientExtraction], ["doctors", createDoctorLocal]] as const)
    it(`${name}: a failure is one request to this computer and none anywhere else`, async () => {
      mock.method(console, "error", () => undefined);
      mock.method(console, "warn", () => undefined);
      const hosts: string[] = [];
      const fetchImpl = (async (url: string | URL) => {
        hosts.push(new URL(String(url)).host);
        throw new TypeError("fetch failed");
      }) as typeof fetch;
      await assert.rejects(create(parse(good)!, fetchImpl).provider.complete(request), (e) => isLlmError(e) && e.code === "network");
      assert.deepEqual(hosts, ["127.0.0.1:8080"]);
    });
  it("an address that skipped the settings check is still refused", () => {
    for (const baseUrl of ["https://api.cohere.com", "https://router.huggingface.co/v1", "http://10.0.0.2:8080"]) assert.throws(() => createStaffExtraction({ ...parse(good)!, baseUrl } as LocalLlmEnv));
  });
});

describe("no hosted model is left (plan 100)", () => {
  const root = join(__dirname, "..");
  const files = ["src", "scripts"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((f) => /\.(?:ts|js|mjs|sh)$/.test(f)).map((f) => join(dir, f)));
  /* Its list of old names is what the start-up warning needs. */
  const WARNING_LIST = "src/config/ai-env.ts";
  const HOSTED = /cohere|hugging ?face|\bHF_|hf_token|hf\.co|openai\.com|api\.anthropic|openrouter|generativelanguage/i;
  it("no address, import, key or comment of one in src/ or scripts/", () => {
    assert.ok(files.length > 100);
    assert.deepEqual(files.filter((f) => f !== WARNING_LIST && HOSTED.test(readFileSync(join(root, f), "utf8"))), []);
    assert.equal(readFileSync(join(root, WARNING_LIST), "utf8").match(new RegExp(HOSTED.source, "gi"))!.length, 2);
  });
  it("no package of one", () => {
    const { dependencies, devDependencies, scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.doesNotMatch(JSON.stringify([dependencies, devDependencies, scripts]), /cohere|huggingface|openai|anthropic|hf:/i);
  });
  it("only the local adapter talks to a language model", () => {
    const asks = files.filter((f) => f.startsWith("src/") && /chat\/completions|\/v2\/chat|\/v1\/messages/.test(readFileSync(join(root, f), "utf8")));
    assert.deepEqual(asks, ["src/services/llm/local.adapter.ts"]);
    const calls = files.filter((f) => f.startsWith("src/services/llm") && /\bfetch(?:Impl)?\(/.test(readFileSync(join(root, f), "utf8")));
    assert.deepEqual(calls, ["src/services/llm/local.adapter.ts"]);
  });
});
