import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { SignJWT } from "jose";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { addYears } from "../src/utils/clinic-time";
import { JWT_ISSUER, signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakePatientsRepository, type AppointmentRow } from "./helpers/fake-patients-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. The doctor care window starts 2025-11-26. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";

/* Login (user/profile) IDs. These must never appear in any response. */
const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  patientB: "b0000000-0000-4000-8000-00000000000b",
  patientNew: "c0000000-0000-4000-8000-00000000000c",
  rao: "d0000000-0000-4000-8000-0000000000d1",
  kumar: "d0000000-0000-4000-8000-0000000000d2",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
} as const;

/* Patient record IDs. */
const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const WALKIN = "1c000000-0000-4000-8000-000000000003";
const MISSING = "1d000000-0000-4000-8000-000000000004";

const DOC_RAO = "2a000000-0000-4000-8000-000000000001";
const DOC_KUMAR = "2b000000-0000-4000-8000-000000000002";

const A_NOTES = "Allergic to penicillin";
const CLINICAL_NOTE = "private appointment note";
const PASSWORD_HASH = "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA";

type Json = Record<string, any>;

function seed(repo: FakePatientsRepository) {
  const base = { email: null, address: null, gender: "female" as const };
  repo.add({ ...base, id: PAT_A, profileId: USER.patientA, fullName: "Asha Verma", phone: "+919800000001", dateOfBirth: "1990-04-12", medicalNotes: A_NOTES });
  repo.add({ ...base, id: PAT_B, profileId: USER.patientB, fullName: "Bina Shah", phone: "+919800000002", dateOfBirth: "1985-01-30", medicalNotes: "B notes" });
  repo.add({ ...base, id: WALKIN, profileId: null, fullName: "Chirag Patel", phone: "+919800000003", dateOfBirth: "1970-07-07", gender: "male", medicalNotes: null });

  let n = 0;
  const book = (patientId: string, doctor: "rao" | "kumar", date: string, status: AppointmentRow["status"]) => {
    n += 1;
    repo.appointments.push({
      id: `3${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`,
      patientId,
      doctorId: doctor === "rao" ? DOC_RAO : DOC_KUMAR,
      doctorProfileId: doctor === "rao" ? USER.rao : USER.kumar,
      doctorName: doctor === "rao" ? "Anita Rao" : "Bharat Kumar",
      specialization: doctor === "rao" ? "Cardiology" : "Dermatology",
      date,
      startTime: "10:00:00",
      endTime: "10:30:00",
      status,
      reason: "Checkup",
      notes: CLINICAL_NOTE,
    });
  };
  book(PAT_A, "rao", "2026-12-01", "scheduled"); // upcoming → Rao is related to A
  book(PAT_A, "kumar", "2026-12-02", "cancelled"); // cancelled → Kumar is NOT related to A
  book(PAT_B, "kumar", "2025-11-26", "completed"); // exactly 12 months ago → Kumar is related to B
  book(PAT_B, "rao", "2025-11-25", "completed"); // 12 months + 1 day → Rao is NOT related to B
  book(WALKIN, "rao", "2026-11-30", "rescheduled"); // superseded → Rao is NOT related to walk-in
  book(WALKIN, "kumar", "2026-06-01", "no_show"); // inside window → Kumar is related to walk-in
}

async function startApp() {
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
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const bodies: string[] = [];

  async function call(method: string, path: string, options: { token?: string; auth?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.auth) headers.Authorization = options.auth;
    const response = await fetch(base + path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    bodies.push(text);
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json, text, headers: response.headers };
  }

  return { repo, call, bodies, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);

const ROUTES: Array<[method: string, path: string, body?: unknown]> = [
  ["POST", "/patients", { fullName: "X", phone: "+919800000009", dateOfBirth: "2000-01-01", gender: "other" }],
  ["GET", "/patients"],
  ["GET", "/patients/me"],
  ["PATCH", "/patients/me", { phone: "+919800000009" }],
  ["GET", "/patients/me/appointments"],
  ["GET", `/patients/${PAT_A}`],
  ["PATCH", `/patients/${PAT_A}`, { phone: "+919800000009" }],
  ["GET", `/patients/${PAT_A}/appointments`],
];

const validNew = { fullName: "Dev Malik", phone: "+919811111111", dateOfBirth: "1999-09-09", gender: "male" };

describe("patients API", () => {
  let h: Awaited<ReturnType<typeof startApp>>;
  const t = {} as Record<keyof typeof USER, string>;

  before(async () => {
    t.patientA = await sign(USER.patientA, "patient");
    t.patientB = await sign(USER.patientB, "patient");
    t.patientNew = await sign(USER.patientNew, "patient");
    t.rao = await sign(USER.rao, "doctor");
    t.kumar = await sign(USER.kumar, "doctor");
    t.reception = await sign(USER.reception, "receptionist");
    t.admin = await sign(USER.admin, "admin");
  });
  beforeEach(async () => {
    h = await startApp();
  });
  afterEach(() => h.close());

  describe("authentication", () => {
    it("rejects every route with no token, a malformed, expired, forged or wrong-audience token (401)", async () => {
      const expired = await signAccessToken({ userId: USER.admin, role: "admin" }, SECRET, 60, new Date(NOW.getTime() - 3_600_000));
      const forged = await signAccessToken(
        { userId: USER.admin, role: "admin" },
        new TextEncoder().encode("another-secret-that-is-long-enough-987654"),
        900,
        NOW,
      );
      const iat = Math.floor(NOW.getTime() / 1000);
      const wrongAudience = await new SignJWT({ role: "admin" })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(USER.admin)
        .setIssuer(JWT_ISSUER)
        .setAudience("someone-else")
        .setIssuedAt(iat)
        .setExpirationTime(iat + 900)
        .sign(SECRET);
      const unknownRole = await new SignJWT({ role: "staff" })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(USER.admin)
        .setIssuer(JWT_ISSUER)
        .setAudience("agentdesk-app")
        .setIssuedAt(iat)
        .setExpirationTime(iat + 900)
        .sign(SECRET);
      for (const [method, path, body] of ROUTES) {
        for (const auth of [
          undefined,
          "Bearer not-a-jwt",
          `Bearer ${expired}`,
          `Bearer ${forged}`,
          `Bearer ${wrongAudience}`,
          `Bearer ${unknownRole}`,
          `Basic ${t.admin}`,
        ]) {
          const res = await h.call(method, path, { auth, body });
          assert.equal(res.status, 401, `${method} ${path} with ${auth?.slice(0, 14)}`);
          assert.equal(res.json.error.code, "AUTH_INVALID_TOKEN");
        }
      }
      assert.equal(h.repo.patients.size, 3, "nothing was created");
    });

    it("checks the token before validating input, and sends no-store", async () => {
      const res = await h.call("GET", "/patients/not-a-uuid?pageSize=9999");
      assert.equal(res.status, 401);
      const ok = await h.call("GET", "/patients/me", { token: t.patientA });
      assert.equal(ok.headers.get("cache-control"), "no-store");
      const denied = await h.call("GET", `/patients/${PAT_B}`, { token: t.patientA });
      assert.equal(denied.headers.get("cache-control"), "no-store");
    });

    it("refuses to build the app with a patients API but no token verification", () => {
      assert.throws(() => createApp({ patients: { repo: new FakePatientsRepository(() => NOW), clock: () => NOW, timeZone: TZ } }));
    });
  });

  describe("role checks", () => {
    it("never lets a patient use /:id routes, not even with their own record ID (403)", async () => {
      for (const id of [PAT_A, PAT_B]) {
        for (const [method, path, body] of [
          ["GET", `/patients/${id}`],
          ["PATCH", `/patients/${id}`, { phone: "+919899999999" }],
          ["GET", `/patients/${id}/appointments`],
        ] as const) {
          const res = await h.call(method, path, { token: t.patientA, body });
          assert.equal(res.status, 403, `${method} ${path}`);
          assert.equal(res.json.error.code, "AUTH_INSUFFICIENT_ROLE");
          assert.ok(!res.text.includes("Bina") && !res.text.includes("+91980000000"));
        }
      }
      assert.equal(h.repo.patients.get(PAT_B)!.phone, "+919800000002");
    });

    it("keeps /me for patients only and search for the front desk only", async () => {
      for (const role of ["rao", "reception", "admin"] as const) {
        assert.equal((await h.call("GET", "/patients/me", { token: t[role] })).status, 403, role);
        assert.equal((await h.call("GET", "/patients/me/appointments", { token: t[role] })).status, 403, role);
      }
      for (const role of ["patientA", "rao"] as const) {
        assert.equal((await h.call("GET", "/patients", { token: t[role] })).status, 403, role);
      }
    });

    it("checks the role before validating input", async () => {
      const res = await h.call("PATCH", "/patients/not-a-uuid", { token: t.patientA, body: { role: "admin" } });
      assert.equal(res.status, 403);
      assert.equal(res.json.error.code, "AUTH_INSUFFICIENT_ROLE");
      const doctorCreate = await h.call("POST", "/patients", { token: t.rao, body: { junk: true } });
      assert.equal(doctorCreate.status, 403);
    });
  });

  describe("registration", () => {
    it("lets a patient create exactly one record, linked to their own login", async () => {
      const before = await h.call("GET", "/patients/me", { token: t.patientNew });
      assert.equal(before.status, 404);
      assert.equal(before.json.error.code, "PATIENT_NOT_FOUND");

      const created = await h.call("POST", "/patients", { token: t.patientNew, body: validNew });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.data.patient.hasLogin, true);
      assert.equal(created.json.data.patient.email, null);
      assert.equal("medicalNotes" in created.json.data.patient, false);
      const stored = h.repo.patients.get(created.json.data.patient.id)!;
      assert.equal(stored.profileId, USER.patientNew, "profile_id comes from the token");

      const mine = await h.call("GET", "/patients/me", { token: t.patientNew });
      assert.equal(mine.json.data.patient.id, created.json.data.patient.id);

      const again = await h.call("POST", "/patients", { token: t.patientNew, body: { ...validNew, phone: "+919822222222" } });
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, "PATIENT_EXISTS");
      assert.equal(h.repo.patients.size, 4);
    });

    it("rejects client-supplied IDs, roles, links and medical notes (mass assignment)", async () => {
      for (const extra of [
        { profileId: USER.patientA },
        { profile_id: USER.patientA },
        { userId: USER.patientA },
        { id: PAT_A },
        { role: "admin" },
        { medicalNotes: "self-written diagnosis" },
        { createdAt: "2000-01-01T00:00:00Z" },
      ]) {
        const res = await h.call("POST", "/patients", { token: t.patientNew, body: { ...validNew, ...extra } });
        assert.equal(res.status, 400, JSON.stringify(extra));
        assert.equal(res.json.error.code, "VALIDATION_ERROR");
      }
      assert.equal(h.repo.patients.size, 3);
    });

    it("validates phone, birth date, gender, name, email and address", async () => {
      const cases: Array<[Json, string]> = [
        [{ phone: "9812345678" }, "body.phone"],
        [{ phone: "+91 98123 45678" }, "body.phone"],
        [{ phone: "+9198123456789012" }, "body.phone"],
        [{ dateOfBirth: "2026-11-27" }, "body.dateOfBirth"],
        [{ dateOfBirth: "1899-12-31" }, "body.dateOfBirth"],
        [{ dateOfBirth: "2001-02-30" }, "body.dateOfBirth"],
        [{ gender: "unknown" }, "body.gender"],
        [{ fullName: "x".repeat(101) }, "body.fullName"],
        [{ fullName: "a\u0000b" }, "body.fullName"],
        [{ email: "not-an-email" }, "body.email"],
        [{ address: "x".repeat(501) }, "body.address"],
        [{ fullName: 42 }, "body.fullName"],
      ];
      for (const [override, path] of cases) {
        const res = await h.call("POST", "/patients", { token: t.reception, body: { ...validNew, ...override } });
        assert.equal(res.status, 400, JSON.stringify(override));
        assert.ok(res.json.error.details.some((d: Json) => d.path === path), `${path}: ${res.text}`);
        assert.ok(!res.text.includes("9812345678") && !res.text.includes("not-an-email"), "rejected values are not echoed");
      }
    });

    it("lets receptionists and admins register walk-ins that are not linked to any login", async () => {
      for (const role of ["reception", "admin"] as const) {
        const res = await h.call("POST", "/patients", { token: t[role], body: { ...validNew, email: "Dev@Example.com", address: "MG Road" } });
        assert.equal(res.status, 201, res.text);
        assert.equal(res.json.data.patient.hasLogin, false);
        assert.equal(res.json.data.patient.email, "dev@example.com");
        assert.equal(h.repo.patients.get(res.json.data.patient.id)!.profileId, null);
      }
      // The receptionist did not get a patient record of their own.
      assert.equal(await h.repo.findByProfile(USER.reception), undefined);
    });

    it("does not let doctors register patients (403)", async () => {
      const res = await h.call("POST", "/patients", { token: t.rao, body: validNew });
      assert.equal(res.status, 403);
      assert.equal(h.repo.patients.size, 3);
    });
  });

  describe("own profile", () => {
    it("returns only the caller's record, without medical notes", async () => {
      const a = await h.call("GET", "/patients/me", { token: t.patientA });
      assert.equal(a.status, 200);
      assert.equal(a.json.data.patient.id, PAT_A);
      assert.equal("medicalNotes" in a.json.data.patient, false);
      assert.ok(!a.text.includes(A_NOTES));
      const b = await h.call("GET", "/patients/me", { token: t.patientB });
      assert.equal(b.json.data.patient.id, PAT_B);
    });

    it("updates allowed fields on the caller's own record only", async () => {
      const res = await h.call("PATCH", "/patients/me", { token: t.patientA, body: { phone: "+919877777777", address: "Pune" } });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.data.patient.phone, "+919877777777");
      assert.equal(h.repo.patients.get(PAT_A)!.address, "Pune");
      assert.equal(h.repo.patients.get(PAT_B)!.phone, "+919800000002");
      const cleared = await h.call("PATCH", "/patients/me", { token: t.patientA, body: { address: null } });
      assert.equal(cleared.json.data.patient.address, null);
    });

    it("rejects role, link, ID and medical-note changes and empty bodies (400), changing nothing", async () => {
      const before = { ...h.repo.patients.get(PAT_A)! };
      for (const body of [
        { role: "admin" },
        { profileId: USER.patientB },
        { id: PAT_B },
        { medicalNotes: "cleared" },
        { phone: "+919877777777", role: "admin" },
        { isVerified: true },
        {},
      ]) {
        const res = await h.call("PATCH", "/patients/me", { token: t.patientA, body });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.deepEqual(h.repo.patients.get(PAT_A), before);
    });

    it("returns 404 for a patient login that has no record yet", async () => {
      assert.equal((await h.call("PATCH", "/patients/me", { token: t.patientNew, body: { phone: "+919877777777" } })).status, 404);
      assert.equal((await h.call("GET", "/patients/me/appointments", { token: t.patientNew })).status, 404);
    });

    it("lists only the caller's own appointments, without staff notes", async () => {
      const a = await h.call("GET", "/patients/me/appointments", { token: t.patientA });
      assert.equal(a.status, 200, a.text);
      assert.equal(a.json.data.appointments.length, 2);
      assert.ok(a.json.data.appointments.every((x: Json) => h.repo.appointments.find((r) => r.id === x.id)!.patientId === PAT_A));
      assert.deepEqual(Object.keys(a.json.data.appointments[0]).sort(), ["date", "doctor", "endTime", "id", "reason", "startTime", "status"]);
      assert.equal(a.json.data.appointments[0].startTime, "10:00");
      assert.ok(!a.text.includes(CLINICAL_NOTE));

      const filtered = await h.call("GET", "/patients/me/appointments?status=cancelled", { token: t.patientA });
      assert.deepEqual(filtered.json.data.appointments.map((x: Json) => x.status), ["cancelled"]);
    });
  });

  describe("doctor access (appointment relationship)", () => {
    it("allows a doctor with an upcoming appointment and shows medical notes", async () => {
      const res = await h.call("GET", `/patients/${PAT_A}`, { token: t.rao });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.data.patient.medicalNotes, A_NOTES);
    });

    it("hides a patient whose only appointment with the doctor is cancelled (404)", async () => {
      const res = await h.call("GET", `/patients/${PAT_A}`, { token: t.kumar });
      assert.equal(res.status, 404);
      assert.equal(res.json.error.code, "PATIENT_NOT_FOUND");
      assert.ok(!res.text.includes("Asha"));
    });

    it("counts an appointment exactly 12 months ago, but not one day earlier", async () => {
      assert.equal(addYears("2026-11-26", -1), "2025-11-26");
      assert.equal((await h.call("GET", `/patients/${PAT_B}`, { token: t.kumar })).status, 200);
      assert.equal((await h.call("GET", `/patients/${PAT_B}`, { token: t.rao })).status, 404);
    });

    it("ignores rescheduled appointments and counts no-shows inside the window", async () => {
      assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 404);
      assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.kumar })).status, 200);
    });

    describe("rescheduling (old row → `rescheduled`, replacement row with rescheduled_from)", () => {
      const original = () => h.repo.appointments.find((a) => a.patientId === WALKIN && a.status === "rescheduled")!;
      const replace = (changes: Partial<AppointmentRow>) =>
        h.repo.appointments.push({ ...original(), id: "39999999-0000-4000-8000-000000000000", status: "scheduled", ...changes });

      it("keeps the doctor's access through the replacement appointment", async () => {
        replace({ date: "2026-12-05" });
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 200);
        const list = await h.call("GET", `/patients/${WALKIN}/appointments`, { token: t.rao });
        assert.deepEqual(list.json.data.appointments.map((a: Json) => a.status).sort(), ["rescheduled", "scheduled"]);
      });

      it("moves access to the new doctor when the replacement is with someone else", async () => {
        h.repo.appointments.splice(h.repo.appointments.indexOf(h.repo.appointments.find((a) => a.patientId === WALKIN && a.doctorId === DOC_KUMAR)!), 1);
        replace({ doctorId: DOC_KUMAR, doctorProfileId: USER.kumar, doctorName: "Bharat Kumar", specialization: "Dermatology" });
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 404);
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.kumar })).status, 200);
      });

      it("removes access once the replacement is cancelled", async () => {
        replace({ status: "cancelled" });
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 404);
      });

      it("applies the 12-month window to a completed replacement (boundary day counts, one day older does not)", async () => {
        replace({ date: "2025-11-26", status: "completed" });
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 200);
        h.repo.appointments.at(-1)!.date = "2025-11-25";
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 404);
      });

      it("does not let a replacement for a different patient grant access to the original patient", async () => {
        replace({ patientId: PAT_B });
        assert.equal((await h.call("GET", `/patients/${WALKIN}`, { token: t.rao })).status, 404);
      });
    });

    it("answers an unrelated patient exactly like a missing one", async () => {
      const unrelated = await h.call("GET", `/patients/${PAT_A}`, { token: t.kumar });
      const missing = await h.call("GET", `/patients/${MISSING}`, { token: t.kumar });
      assert.equal(unrelated.status, missing.status);
      assert.deepEqual(unrelated.json.error, missing.json.error);
    });

    it("lets a related doctor change medical notes only", async () => {
      const ok = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.rao, body: { medicalNotes: "Penicillin allergy; follow up in 2 weeks" } });
      assert.equal(ok.status, 200, ok.text);
      assert.equal(h.repo.patients.get(PAT_A)!.medicalNotes, "Penicillin allergy; follow up in 2 weeks");

      for (const body of [{ fullName: "Changed" }, { medicalNotes: "x", phone: "+919811111111" }]) {
        const res = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.rao, body });
        assert.equal(res.status, 403, JSON.stringify(body));
      }
      assert.equal(h.repo.patients.get(PAT_A)!.fullName, "Asha Verma");
    });

    it("does not let an unrelated doctor change medical notes (404, unchanged)", async () => {
      const res = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.kumar, body: { medicalNotes: "overwritten" } });
      assert.equal(res.status, 404);
      assert.equal(h.repo.patients.get(PAT_A)!.medicalNotes, A_NOTES);
    });

    it("shows a doctor only their own appointments with a related patient", async () => {
      const rao = await h.call("GET", `/patients/${PAT_A}/appointments`, { token: t.rao });
      assert.equal(rao.status, 200, rao.text);
      assert.deepEqual(rao.json.data.appointments.map((a: Json) => a.doctor.id), [DOC_RAO]);
      assert.equal(rao.json.data.pagination.total, 1);

      // Kumar is related to B (through his own appointment), and still does not see Rao's.
      const kumar = await h.call("GET", `/patients/${PAT_B}/appointments`, { token: t.kumar });
      assert.deepEqual(kumar.json.data.appointments.map((a: Json) => a.doctor.id), [DOC_KUMAR]);

      assert.equal((await h.call("GET", `/patients/${PAT_A}/appointments`, { token: t.kumar })).status, 404);
    });
  });

  describe("front desk access", () => {
    it("lets a receptionist read and update demographics, never medical notes", async () => {
      const read = await h.call("GET", `/patients/${PAT_A}`, { token: t.reception });
      assert.equal(read.status, 200);
      assert.equal("medicalNotes" in read.json.data.patient, false);
      assert.ok(!read.text.includes(A_NOTES));

      const notes = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.reception, body: { medicalNotes: "overwritten" } });
      assert.equal(notes.status, 403);
      const mixed = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.reception, body: { phone: "+919866666666", medicalNotes: null } });
      assert.equal(mixed.status, 403);
      assert.equal(h.repo.patients.get(PAT_A)!.medicalNotes, A_NOTES);
      assert.equal(h.repo.patients.get(PAT_A)!.phone, "+919800000001");

      const phone = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.reception, body: { phone: "+919866666666" } });
      assert.equal(phone.status, 200);
      assert.equal("medicalNotes" in phone.json.data.patient, false);
    });

    it("lets an admin read medical notes but not change them", async () => {
      const read = await h.call("GET", `/patients/${PAT_A}`, { token: t.admin });
      assert.equal(read.json.data.patient.medicalNotes, A_NOTES);
      const write = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.admin, body: { medicalNotes: "admin edit" } });
      assert.equal(write.status, 403);
      assert.equal(h.repo.patients.get(PAT_A)!.medicalNotes, A_NOTES);
      const address = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.admin, body: { address: "Delhi" } });
      assert.equal(address.status, 200);
      assert.equal(address.json.data.patient.address, "Delhi");
    });

    it("rejects protected fields in staff updates (400)", async () => {
      for (const body of [{ profileId: USER.patientB }, { id: MISSING }, { role: "doctor" }, { hasLogin: false }]) {
        const res = await h.call("PATCH", `/patients/${PAT_A}`, { token: t.admin, body });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(h.repo.patients.get(PAT_A)!.profileId, USER.patientA);
    });

    it("returns 404 for a missing patient and 400 for a bad ID", async () => {
      assert.equal((await h.call("GET", `/patients/${MISSING}`, { token: t.reception })).status, 404);
      assert.equal((await h.call("PATCH", `/patients/${MISSING}`, { token: t.reception, body: { phone: "+919811111111" } })).status, 404);
      const bad = await h.call("GET", "/patients/not-a-uuid", { token: t.reception });
      assert.equal(bad.status, 400);
      assert.ok(bad.json.error.details.some((d: Json) => d.path === "params.id"));
    });

    it("lists all of a patient's appointments for the front desk", async () => {
      const res = await h.call("GET", `/patients/${PAT_A}/appointments?order=asc`, { token: t.reception });
      assert.deepEqual(res.json.data.appointments.map((a: Json) => a.date), ["2026-12-01", "2026-12-02"]);
      const ranged = await h.call("GET", `/patients/${PAT_B}/appointments?from=2025-11-26&to=2025-11-26`, { token: t.admin });
      assert.deepEqual(ranged.json.data.appointments.map((a: Json) => a.doctor.id), [DOC_KUMAR]);
    });

    it("searches by name or phone prefix with paging and fixed sorting", async () => {
      const byName = await h.call("GET", "/patients?q=shah", { token: t.reception });
      assert.equal(byName.status, 200, byName.text);
      assert.deepEqual(byName.json.data.patients.map((p: Json) => p.id), [PAT_B]);
      assert.deepEqual(Object.keys(byName.json.data.patients[0]).sort(), ["dateOfBirth", "fullName", "id", "phone"]);

      const byPhone = await h.call("GET", "/patients?q=%2B91980000000&pageSize=2&sort=name&order=desc", { token: t.admin });
      assert.deepEqual(byPhone.json.data.patients.map((p: Json) => p.fullName), ["Chirag Patel", "Bina Shah"]);
      assert.deepEqual(byPhone.json.data.pagination, { page: 1, pageSize: 2, total: 3, totalPages: 2 });
    });
  });

  describe("query validation", () => {
    it("rejects oversized paging, unknown sorts, unknown params and bad date ranges", async () => {
      const cases: Array<[string, string]> = [
        ["/patients?pageSize=101", "query.pageSize"],
        ["/patients?page=0", "query.page"],
        ["/patients?pageSize=1e3", "query.pageSize"],
        ["/patients?sort=password_hash", "query.sort"],
        ["/patients?q=a", "query.q"],
        ["/patients?profileId=x", "query"],
        [`/patients/${PAT_A}/appointments?from=2026-12-02&to=2026-12-01`, "query.to"],
        [`/patients/${PAT_A}/appointments?from=2025-01-01&to=2026-12-01`, "query.to"],
        [`/patients/${PAT_A}/appointments?status=deleted`, "query.status"],
        [`/patients/${PAT_A}/appointments?from=2026-02-30`, "query.from"],
      ];
      for (const [path, detail] of cases) {
        const res = await h.call("GET", path, { token: t.admin });
        assert.equal(res.status, 400, path);
        assert.ok(res.json.error.details.some((d: Json) => d.path === detail), `${path}: ${res.text}`);
      }
    });
  });

  describe("sensitive data", () => {
    it("never returns login IDs, password or token hashes, or appointment notes", async () => {
      h.repo.patients.get(PAT_A)!.medicalNotes = A_NOTES;
      // Smuggle hash-like values onto stored rows: the explicit response mapping must drop them.
      Object.assign(h.repo.patients.get(PAT_A)!, { passwordHash: PASSWORD_HASH, tokenHash: "deadbeef".repeat(8) });

      await h.call("POST", "/patients", { token: t.patientNew, body: validNew });
      await h.call("GET", "/patients/me", { token: t.patientA });
      await h.call("PATCH", "/patients/me", { token: t.patientA, body: { address: "Goa" } });
      await h.call("GET", "/patients/me/appointments", { token: t.patientA });
      for (const role of ["rao", "reception", "admin"] as const) {
        await h.call("GET", `/patients/${PAT_A}`, { token: t[role] });
        await h.call("GET", `/patients/${PAT_A}/appointments`, { token: t[role] });
      }
      await h.call("GET", "/patients?q=ve", { token: t.reception });
      await h.call("GET", "/patients", { token: t.admin });

      const all = h.bodies.join("\n");
      for (const secret of [
        PASSWORD_HASH,
        "deadbeef",
        "passwordHash",
        "password_hash",
        "tokenHash",
        "profileId",
        "profile_id",
        CLINICAL_NOTE,
        ...Object.values(USER),
      ]) {
        assert.ok(!all.includes(secret), `response leaked ${secret}`);
      }
    });
  });
});
