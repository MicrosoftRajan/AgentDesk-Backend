/* Plan 39e: POST /api/v1/patients/:id/ai-summary — the doctor's read-only "Ask AI" summary. */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { createApp } from "../src/app";
import type { AiSummaryStatus } from "../src/models/ai-summary-requests";
import type { UserRole } from "../src/models/enums";
import { ageOn } from "../src/modules/ai/patient-summary";
import type { SummaryAuditRepository } from "../src/modules/ai/summary-audit.repository";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { ALL_CAPS, FakeLlmProvider, type Step } from "./helpers/fake-llm-provider";
import { FakeMedicalRecordsRepository } from "./helpers/fake-medical-records-repository";
import { FakePatientsRepository, type AppointmentRow } from "./helpers/fake-patients-repository";
import { FakePrescriptionsRepository } from "./helpers/fake-prescriptions-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";

const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  rao: "d0000000-0000-4000-8000-0000000000d1",
  kumar: "d0000000-0000-4000-8000-0000000000d2",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
} as const;

const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const PAT_C = "1c000000-0000-4000-8000-000000000003";
const DOC_RAO = "2a000000-0000-4000-8000-000000000001";
const DOC_KUMAR = "2b000000-0000-4000-8000-000000000002";

const A_NAME = "Asha Verma";
const A_PHONE = "+919800000001";
const A_EMAIL = "asha@example.com";
const A_ADDRESS = "12 Lake Road, Pune";
const A_NOTES = "Allergic to penicillin. Type 2 diabetes since 2019.";
const KUMAR_REASON = "Kumar-only skin rash";
const PRIVATE_NOTE = "private appointment note";

type Json = Record<string, any>;

function seed(repo: FakePatientsRepository) {
  repo.add({ id: PAT_A, profileId: USER.patientA, fullName: A_NAME, phone: A_PHONE, email: A_EMAIL, address: A_ADDRESS, dateOfBirth: "1990-04-12", gender: "female", medicalNotes: A_NOTES });
  repo.add({ id: PAT_B, profileId: null, fullName: "Bina Shah", phone: "+919800000002", email: null, address: null, dateOfBirth: "1985-01-30", gender: "female", medicalNotes: "B notes" });
  repo.add({ id: PAT_C, profileId: null, fullName: "Chirag Patel", phone: "+919800000003", email: null, address: null, dateOfBirth: "1970-07-07", gender: "male", medicalNotes: null });

  let n = 0;
  const book = (patientId: string, doctor: "rao" | "kumar", date: string, start: string, status: AppointmentRow["status"], reason: string | null) => {
    n += 1;
    repo.appointments.push({
      id: `3${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`,
      patientId,
      doctorId: doctor === "rao" ? DOC_RAO : DOC_KUMAR,
      doctorProfileId: doctor === "rao" ? USER.rao : USER.kumar,
      doctorName: doctor === "rao" ? "Anita Rao" : "Bharat Kumar",
      specialization: doctor === "rao" ? "Cardiology" : "Dermatology",
      date,
      startTime: `${start}:00`,
      endTime: "23:59:00",
      status,
      reason,
      notes: PRIVATE_NOTE,
    });
  };
  book(PAT_A, "rao", "2026-06-10", "10:00", "completed", "Chest pain review");
  book(PAT_A, "rao", "2026-09-02", "11:30", "no_show", "Follow-up");
  book(PAT_A, "rao", "2026-12-01", "09:00", "scheduled", "BP check");
  book(PAT_A, "kumar", "2026-08-15", "15:00", "completed", KUMAR_REASON); // Kumar also cares for A
  book(PAT_B, "rao", "2025-11-25", "10:00", "completed", "Old visit"); // outside the window → Rao doesn't care for B
  book(PAT_C, "rao", "2026-10-01", "10:00", "completed", null); // Rao cares for C (no notes)
}

class FakeAudit implements SummaryAuditRepository {
  rows: Array<{ id: string; requestedBy: string; patientId: string; model: string; status: AiSummaryStatus; completedAt: Date | null }> = [];
  async start(entry: { requestedBy: string; patientId: string; model: string }) {
    const id = `audit-${this.rows.length + 1}`;
    this.rows.push({ id, ...entry, status: "requested", completedAt: null });
    return id;
  }
  async finish(id: string, status: Exclude<AiSummaryStatus, "requested">, at: Date) {
    const row = this.rows.find((r) => r.id === id);
    assert.ok(row, "finish() for an unknown audit row");
    row.status = status;
    row.completedAt = at;
  }
}

/* The model only says which note lines are observations. */
const GOOD_REPLY: Step = { kind: "json", value: { observations: ["N2"] } };

async function startApp(options: { model?: "none"; steps?: Step[]; limit?: { max: number; windowMs: number } } = {}) {
  const repo = new FakePatientsRepository(() => NOW);
  seed(repo);
  const audit = new FakeAudit();
  const model = new FakeLlmProvider(options.steps ?? Array.from({ length: 20 }, () => GOOD_REPLY), ALL_CAPS);
  let now = NOW;
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    patients: {
      repo,
      clock: () => NOW,
      timeZone: TZ,
      summary: { audit, local: options.model === "none" ? undefined : { provider: model, maxTokens: 400, temperature: 0 }, clock: () => now, limit: options.limit, prescriptions: new FakePrescriptionsRepository(), reports: new FakeMedicalRecordsRepository() },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  async function call(path: string, options: { token?: string; auth?: string; body?: unknown; method?: string } = {}) {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.auth) headers.Authorization = options.auth;
    const response = await fetch(base + path, {
      method: options.method ?? "POST",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json, text, headers: response.headers };
  }

  return {
    repo,
    audit,
    model,
    call,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);
const path = (id: string) => `/patients/${id}/ai-summary`;
const snapshot = (repo: FakePatientsRepository) => JSON.stringify({ p: [...repo.patients.entries()], a: repo.appointments });

describe("patient AI summary API (plan 39e)", () => {
  let h: Awaited<ReturnType<typeof startApp>>;
  const t = {} as Record<keyof typeof USER, string>;

  before(async () => {
    t.patientA = await sign(USER.patientA, "patient");
    t.rao = await sign(USER.rao, "doctor");
    t.kumar = await sign(USER.kumar, "doctor");
    t.reception = await sign(USER.reception, "receptionist");
    t.admin = await sign(USER.admin, "admin");
  });
  afterEach(() => h?.close());

  describe("checks in order: token → role → validation → care rule", () => {
    beforeEach(async () => {
      h = await startApp();
    });

    it("401 with no token, a malformed or a forged token", async () => {
      const forged = await signAccessToken({ userId: USER.rao, role: "doctor" }, new TextEncoder().encode("another-secret-that-is-long-enough-987654"), 900, NOW);
      for (const auth of [undefined, "Bearer nope", `Bearer ${forged}`, "Basic abc"]) {
        const r = await h.call(path(PAT_A), { auth });
        assert.equal(r.status, 401, String(auth));
      }
      assert.equal(h.model.calls, 0);
      assert.equal(h.audit.rows.length, 0);
    });

    it("403 for admin, receptionist and patient — before validation", async () => {
      for (const token of [t.admin, t.reception, t.patientA]) {
        const r = await h.call("/patients/not-a-uuid/ai-summary", { token, body: { extra: 1 } });
        assert.equal(r.status, 403);
        assert.equal(r.json.error.code, "AUTH_INSUFFICIENT_ROLE");
      }
      assert.equal(h.audit.rows.length, 0);
    });

    it("400 for a bad id or any body field (the patient comes only from the path)", async () => {
      assert.equal((await h.call("/patients/not-a-uuid/ai-summary", { token: t.rao })).status, 400);
      const r = await h.call(path(PAT_A), { token: t.rao, body: { patientId: PAT_B } });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, "VALIDATION_ERROR");
      assert.equal(h.model.calls, 0);
    });

    it("404 for a patient outside this doctor's care, or a missing one — no model call, no audit row", async () => {
      for (const id of [PAT_B, "1d000000-0000-4000-8000-000000000004"]) {
        const r = await h.call(path(id), { token: t.rao });
        assert.equal(r.status, 404);
        assert.equal(r.json.error.code, "PATIENT_NOT_FOUND");
        assert.ok(!r.text.includes("Bina"));
      }
      // Kumar's only visits with C don't exist; Kumar can't summarize C either.
      assert.equal((await h.call(path(PAT_C), { token: t.kumar })).status, 404);
      assert.equal(h.model.calls, 0);
      assert.equal(h.audit.rows.length, 0);
    });

    it("GET is not a summary route", async () => {
      const r = await h.call(path(PAT_A), { token: t.rao, method: "GET" });
      assert.equal(r.status, 404);
    });
  });

  describe("a summary", () => {
    beforeEach(async () => {
      h = await startApp();
    });

    it("sends the model only the lines of the notes — no visit, name, contact details or ids", async () => {
      const r = await h.call(path(PAT_A), { token: t.rao });
      assert.equal(r.status, 200);
      const sent = JSON.stringify(h.model.requests);
      assert.match(sent, /Allergic to penicillin/);
      for (const forbidden of [A_NAME, "Asha", A_PHONE, A_EMAIL, A_ADDRESS, "1990-04-12", PAT_A, USER.patientA, USER.rao, DOC_RAO, "Anita Rao", "Bharat", "Chest pain", KUMAR_REASON, PRIVATE_NOTE, "30000"]) {
        assert.ok(!sent.includes(forbidden), `must not send ${forbidden}`);
      }
      assert.equal(h.model.calls, 1);
    });

    it("shows the original note lines and this doctor's visits, the server's own gaps, and the coverage", async () => {
      const r = await h.call(path(PAT_A), { token: t.rao });
      const { summary, notice, questions } = r.json.data;
      assert.equal(notice, "AI summary — check against the record");
      assert.equal(questions, false);
      const texts = (section: string) => summary.sections[section].map((i: Json) => i.text);
      assert.deepEqual(texts("medicalHistory"), ["Allergic to penicillin."]);
      assert.deepEqual(texts("reportsAndObservations"), ["Type 2 diabetes since 2019."]);
      assert.deepEqual(texts("consultations"), ["Upcoming, 1 Dec 2026 09:00: BP check (scheduled)", "2 Sep 2026: Follow-up (no-show)", "10 Jun 2026: Chest pain review (completed)"]);
      assert.deepEqual(texts("prescriptions"), ["No prescriptions are saved from your visits. Other doctors' prescriptions aren't shown here."]);
      assert.ok(texts("missingOrConflicting").includes("AgentDesk has no separate fields for allergies, diagnoses or test results. If they aren't in the medical notes, ask the patient."));
      assert.deepEqual(summary.coverage, { visits: 3, from: "2026-06-10", to: "2026-12-01", notesIncluded: true });
      assert.equal(summary.model, "fake-model doctor-summary-1");
      assert.equal(summary.generatedAt, NOW.toISOString());
      assert.equal(r.headers.get("cache-control"), "no-store");
    });

    it("says when there are no notes, without asking the model", async () => {
      const r = await h.call(path(PAT_C), { token: t.rao });
      assert.equal(r.status, 200);
      const texts = r.json.data.summary.sections.missingOrConflicting.map((i: Json) => i.text);
      assert.ok(texts.includes("No medical notes are recorded for this patient."));
      assert.equal(r.json.data.summary.coverage.notesIncluded, false);
      assert.equal(h.model.calls, 0);
    });

    it("another doctor's summary uses only their own visits", async () => {
      const r = await h.call(path(PAT_A), { token: t.kumar });
      assert.match(r.text, new RegExp(KUMAR_REASON));
      assert.doesNotMatch(r.text, /Chest pain|BP check|Follow-up/);
    });

    it("writes one audit row (ok) and nothing else", async () => {
      const before = snapshot(h.repo);
      await h.call(path(PAT_A), { token: t.rao });
      assert.equal(snapshot(h.repo), before, "patients and appointments unchanged");
      assert.deepEqual(
        h.audit.rows.map((r) => [r.requestedBy, r.patientId, r.model, r.status]),
        [[USER.rao, PAT_A, "fake-model doctor-summary-1", "ok"]],
      );
      assert.ok(h.audit.rows[0]?.completedAt);
    });

    it("logs no notes, reasons or names", async () => {
      await h.close();
      h = await startApp({ steps: [GOOD_REPLY, { kind: "text", text: "not json" }] });
      const logs: string[] = [];
      const spies = (["log", "info", "warn", "error"] as const).map((m) =>
        mock.method(console, m, (...args: unknown[]) => void logs.push(args.map(String).join(" "))),
      );
      try {
        await h.call(path(PAT_A), { token: t.rao });
        assert.equal((await h.call(path(PAT_A), { token: t.rao })).status, 502);
      } finally {
        for (const s of spies) s.mock.restore();
      }
      const all = logs.join("\n");
      for (const secret of [A_NOTES, "Chest pain", A_NAME, A_PHONE, "Penicillin"]) assert.ok(!all.includes(secret), secret);
    });
  });

  describe("failures", () => {
    it("503 AI_UNAVAILABLE without a model; audit row says unavailable", async () => {
      h = await startApp({ model: "none" });
      const r = await h.call(path(PAT_A), { token: t.rao });
      assert.equal(r.status, 503);
      assert.equal(r.json.error.code, "AI_UNAVAILABLE");
      assert.ok(!("data" in r.json));
      assert.deepEqual(h.audit.rows.map((x) => [x.status, x.model]), [["unavailable", "none"]]);
    });

    it("502 AI_SUMMARY_FAILED for a failed call, text or a wrong shape: one call each; audit row says failed", async () => {
      h = await startApp({ steps: [{ error: "http_500" }, { kind: "text", text: "She is fine" }, { kind: "json", value: { observations: "oops" } }] });
      for (let n = 1; n <= 3; n += 1) {
        const r = await h.call(path(PAT_A), { token: t.rao });
        assert.deepEqual([r.status, r.json.error.code, h.model.calls], [502, "AI_SUMMARY_FAILED", n]);
      }
      assert.deepEqual(h.audit.rows.map((x) => x.status), ["failed", "failed", "failed"]);
    });

    it("429 after 10 summaries in 10 minutes for one doctor; others unaffected; the window resets", async () => {
      h = await startApp();
      for (let i = 0; i < 10; i += 1) assert.equal((await h.call(path(PAT_A), { token: t.rao })).status, 200);
      const r = await h.call(path(PAT_A), { token: t.rao });
      assert.equal(r.status, 429);
      assert.equal(r.json.error.code, "RATE_LIMITED");
      assert.equal(h.audit.rows.length, 10, "no audit row for the refused request");
      assert.equal((await h.call(path(PAT_A), { token: t.kumar })).status, 200);
      h.advance(10 * 60_000);
      assert.equal((await h.call(path(PAT_A), { token: t.rao })).status, 200);
    });
  });

  it("the route doesn't exist when the summary isn't wired", async () => {
    const repo = new FakePatientsRepository(() => NOW);
    seed(repo);
    const app = createApp({
      auth: {
        repo: new FakeAuthRepository(),
        email: { send: async () => {} },
        settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
        clock: () => NOW,
        defer: () => {},
      },
      patients: { repo, clock: () => NOW, timeZone: TZ },
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1${path(PAT_A)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${t.rao}` },
      });
      assert.equal(res.status, 404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    h = undefined as unknown as typeof h;
  });
});

describe("patient-summary helpers", () => {
  it("computes age on the clinic's today", () => {
    assert.equal(ageOn("2000-02-29", "2026-02-28"), 25);
    assert.equal(ageOn("2000-02-29", "2026-03-01"), 26);
    assert.equal(ageOn("1990-04-12", "2026-04-12"), 36);
  });
});
