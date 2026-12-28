/* Plan 96: what `npm run dev:local-ai` hands to each part, without starting anything. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDoctorProviderEnv } from "../src/config/doctor-provider-env";
import { parsePatientProviderEnv } from "../src/config/patient-provider-env";
import { parseStaffProviderEnv } from "../src/config/staff-provider-env";
import { backendEnv, blockers, webEnv } from "../scripts/dev-local-ai";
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
  it("passes the server's own check for the local model", () => assert.equal(parseStaffProviderEnv(backendEnv(shell, db)).provider, "local"));
  it("--patient: the model serves patients and not staff (plan 98)", () => {
    const env = backendEnv(shell, db, "patient");
    assert.deepEqual([parsePatientProviderEnv(env).provider, parseStaffProviderEnv(env).provider, env.AI_PATIENT_ASSISTANT, "COHERE_API_KEY" in env, "ASR_URL" in env], ["local", "cohere", "1", false, false]);
    assert.equal(parsePatientProviderEnv(backendEnv(shell, db)).provider, "cohere");
    assert.equal(webEnv(shell, true).EXPO_PUBLIC_PATIENT_AI, "1");
    assert.match(seedSql("h", new Date("2026-11-26T06:00:00Z")), /'kavya@agentdesk\.test'[\s\S]*'Kavya Menon', 'patient'/);
  });
  it("--doctor: the model serves doctors only (plan 99)", () => {
    const env = backendEnv(shell, db, "doctor");
    assert.deepEqual([parseDoctorProviderEnv(env).provider, parseStaffProviderEnv(env).provider, parsePatientProviderEnv(env).provider, "COHERE_API_KEY" in env], ["local", "cohere", "cohere", false]);
    assert.match(doctorSeedSql(new Date("2026-11-26T06:00:00Z")), /'2026-10-17', '10:00', '10:30', 'completed', 'Palpitations'/);
  });
  it("shows the live assistant, never sample data", () => {
    const env = webEnv(shell);
    assert.deepEqual([env.EXPO_PUBLIC_AI_ASSISTANT, env.EXPO_PUBLIC_DEMO_DATA, env.EXPO_PUBLIC_PATIENT_AI], ["1", "0", "0"]);
  });
  it("ignores battery power only", () => assert.deepEqual(blockers(["the Mac isn't plugged in", "Whisper is running"]), ["Whisper is running"]));
  it("puts visits on the next open days in India", () => {
    assert.deepEqual(openDays(new Date("2026-11-27T20:00:00Z"), 2), ["2026-11-30", "2026-12-01"]); // already Saturday in India
    assert.match(seedSql("h", new Date("2026-11-26T06:00:00Z")), /'2026-11-27', '10:00'/);
  });
});
