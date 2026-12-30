/* Plan 96: what `npm run dev:local-ai` hands to each part, without starting anything. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAiEnv, removedAiSettings } from "../src/config/ai-env";
import { backendEnv, blockers, readOptions, webEnv } from "../scripts/dev-local-ai";
import { doctorSeedSql, openDays, seedSql } from "../scripts/dev-local-ai-seed";

const shell = {
  PATH: "/bin", HOME: "/h", COHERE_API_KEY: "secret", SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "secret", ASR_URL: "http://127.0.0.1:8090",
  DATABASE_URL: "postgresql://hosted.example/db", AI_PATIENT_ASSISTANT: "1", RESEND_API_KEY: "re_secret", NODE_OPTIONS: "--env-file=.env", EXPO_PUBLIC_DEMO_DATA: "1",
};
const db = { port: 5555, password: "pw", caPath: "/tmp/ca.pem" };

describe("the local AI setup (plan 96)", () => {
  it("gives the backend no cloud, speech or hosted-database setting, even when the shell has them", () => {
    const env = backendEnv(shell, db);
    for (const name of ["COHERE_API_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "ASR_URL", "AI_PATIENT_ASSISTANT", "NODE_OPTIONS"]) assert.equal(name in env, false, name);
    assert.doesNotMatch(JSON.stringify([env, webEnv(shell)]), /secret|hosted\.example|supabase/);
    assert.equal(new URL(env.DATABASE_URL!).hostname, "127.0.0.1");
  });
  it("passes the server's own check for the local model", () => assert.ok(parseAiEnv(backendEnv(shell, db)).local));
  for (const mode of ["patient", "doctor", "all"] as const)
    it(`--${mode}: the one local model, and nothing left of a hosted one (plan 100)`, () => {
      const env = backendEnv({ ...shell, AI_STAFF_PROVIDER: "cohere", HF_TOKEN: "secret" }, db, mode);
      assert.ok(parseAiEnv(env).local);
      assert.deepEqual([removedAiSettings(env), "ASR_URL" in env, env.AI_PATIENT_ASSISTANT], [null, false, mode === "doctor" ? undefined : "1"]);
    });
  it("the made-up patient and visits are there", () => {
    assert.equal(webEnv(shell, true).EXPO_PUBLIC_PATIENT_AI, "1");
    assert.match(seedSql("h", new Date("2026-11-26T06:00:00Z")), /'kavya@agentdesk\.test'[\s\S]*'Kavya Menon', 'patient'/);
    assert.match(doctorSeedSql(new Date("2026-11-26T06:00:00Z")), /'2026-10-17', '10:00', '10:30', 'completed', 'Palpitations'/);
  });
  it("shows the live assistant, never sample data", () => {
    const env = webEnv(shell);
    assert.deepEqual([env.EXPO_PUBLIC_AI_ASSISTANT, env.EXPO_PUBLIC_DEMO_DATA, env.EXPO_PUBLIC_PATIENT_AI], ["1", "0", "0"]);
  });
  it("--all --unlock opens the locks, and only then (plan 104)", () => {
    const env = backendEnv(shell, db, "all", true);
    const parsed = parseAiEnv(env, 8 * 1024 ** 3);
    assert.deepEqual([parsed.local && parsed.testUnlock, env.AI_TEST_UNLOCK, env.ASR_URL], [true, "1", "http://127.0.0.1:8090"]);
    for (const mode of ["staff", "patient", "doctor", "all"] as const) {
      const locked = backendEnv({ ...shell, AI_TEST_UNLOCK: "1" }, db, mode);
      const off = parseAiEnv(locked);
      assert.deepEqual([off.local && off.testUnlock, "AI_TEST_UNLOCK" in locked], [false, false]);
    }
    assert.deepEqual(readOptions(["--all", "--unlock"]), { mode: "all", unlock: true, mic: true, managed: true });
    assert.deepEqual(readOptions(["--all", "--unlock", "--no-mic"]), { mode: "all", unlock: true, mic: false, managed: true });
    assert.equal("ASR_URL" in backendEnv(shell, db, "all", true, false), false);
    assert.deepEqual([readOptions([]), readOptions(["--all"])], [{ mode: "staff", unlock: false, mic: false, managed: true }, { mode: "all", unlock: false, mic: false, managed: true }]);
    for (const wrong of [["--unlock"], ["--patient", "--unlock"], ["--unlock", "--all"], ["--all", "--unlock", "--x"], ["--x"], ["--all", "--no-mic"]]) assert.throws(() => readOptions(wrong));
  });
  it("the backend loads the models one at a time, except with --both-loaded (plan 105)", () => {
    const managed = parseAiEnv(backendEnv(shell, db, "all", true), 8 * 1024 ** 3);
    assert.deepEqual(managed.local && managed.managed, { idleMs: 60_000 });
    const both = backendEnv(shell, db, "all", true, true, false);
    assert.equal("AI_MANAGED_MODELS" in both, false);
    assert.deepEqual(readOptions(["--all", "--unlock", "--both-loaded"]), { mode: "all", unlock: true, mic: true, managed: false });
    assert.deepEqual(readOptions(["--both-loaded"]), { mode: "staff", unlock: false, mic: false, managed: false });
    assert.throws(() => readOptions(["--both-loaded", "--all"]));
  });
  it("ignores battery power only", () => assert.deepEqual(blockers(["the Mac isn't plugged in", "Whisper is running"]), ["Whisper is running"]));
  it("puts visits on the next open days in India", () => {
    assert.deepEqual(openDays(new Date("2026-11-27T20:00:00Z"), 2), ["2026-11-30", "2026-12-01"]); // already Saturday in India
    assert.match(seedSql("h", new Date("2026-11-26T06:00:00Z")), /'2026-11-27', '10:00'/);
  });
});
