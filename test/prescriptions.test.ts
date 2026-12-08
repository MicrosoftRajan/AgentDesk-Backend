/* Prescriptions API (plan 48b): explicit saves only, strict doctor/patient ownership, one transaction
per save with its history row, the edit rule, live events, and no medical notes or personal data in
any response or log. */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createApp } from "../src/app";
import * as schema from "../src/models";
import type { UserRole } from "../src/models/enums";
import type { LiveHub, LivePublish } from "../src/modules/live/live.hub";
import { createDrizzlePrescriptionsRepository } from "../src/modules/prescriptions/prescriptions.repository";
import { PRESCRIBE_DESCRIPTION, prescriptionRefusal } from "../src/modules/prescriptions/prescriptions.service";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakePrescriptionsRepository, type VisitFake } from "./helpers/fake-prescriptions-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";

/* Login IDs: must never appear in a response. */
const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  patientB: "b0000000-0000-4000-8000-00000000000b",
  rao: "d0000000-0000-4000-8000-0000000000d1",
  kumar: "d0000000-0000-4000-8000-0000000000d2",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
} as const;

const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const WALKIN = "1c000000-0000-4000-8000-000000000003";

const V = {
  open: "4a000000-0000-4000-8000-000000000001", // A with Rao, today, in consultation
  doneToday: "4a000000-0000-4000-8000-000000000002", // A with Rao, today 09:00, completed
  donePast: "4a000000-0000-4000-8000-000000000003", // A with Rao, last week, completed, saved
  scheduled: "4a000000-0000-4000-8000-000000000004", // A with Rao, tomorrow
  noShow: "4a000000-0000-4000-8000-000000000005", // A with Rao, today, no-show
  openYesterday: "4a000000-0000-4000-8000-000000000006", // A with Rao, yesterday, left open
  kumarB: "4a000000-0000-4000-8000-000000000007", // B with Kumar, today, in consultation
  kumarA: "4a000000-0000-4000-8000-000000000008", // A with Kumar, last week, completed, saved
  walkin: "4a000000-0000-4000-8000-000000000009", // walk-in with Rao, today, in consultation
  missing: "4a000000-0000-4000-8000-0000000000ff",
} as const;

/* Things that must never leave the server in a prescription response. */
const NOTES = "Allergic to penicillin; asthma since 2015";
const SECRETS = [USER.patientA, USER.patientB, USER.rao, USER.kumar, PAT_A, PAT_B, "Asha Verma", "Bina Shah", "+919800000001", NOTES, "medicalNotes", "medical_notes"];

const PARA = { medicine: "Paracetamol", dose: "500 mg", frequency: "Twice a day", duration: "5 days", instructions: "After food" };
const CETI = { medicine: "Cetirizine", dose: "10 mg", frequency: "At night", duration: "3 days", instructions: null };

type Json = Record<string, any>;

function seed(repo: FakePrescriptionsRepository) {
  const add = (appointmentId: string, patientId: string, patientProfileId: string | null, doctor: "rao" | "kumar", date: string, startTime: string, status: VisitFake["status"]) =>
    repo.visits.set(appointmentId, {
      appointmentId,
      patientId,
      patientProfileId,
      doctorProfileId: USER[doctor],
      doctorName: doctor === "rao" ? "Anita Rao" : "Bharat Kumar",
      specialization: doctor === "rao" ? "Cardiology" : "Dermatology",
      date,
      startTime,
      endTime: `${String(Number(startTime.slice(0, 2))).padStart(2, "0")}:30`,
      status,
    });
  add(V.open, PAT_A, USER.patientA, "rao", "2026-11-26", "10:00", "in_consultation");
  add(V.doneToday, PAT_A, USER.patientA, "rao", "2026-11-26", "09:00", "completed");
  add(V.donePast, PAT_A, USER.patientA, "rao", "2026-11-19", "09:00", "completed");
  add(V.scheduled, PAT_A, USER.patientA, "rao", "2026-11-27", "10:00", "scheduled");
  add(V.noShow, PAT_A, USER.patientA, "rao", "2026-11-26", "08:00", "no_show");
  add(V.openYesterday, PAT_A, USER.patientA, "rao", "2026-11-25", "12:00", "in_consultation");
  add(V.kumarB, PAT_B, USER.patientB, "kumar", "2026-11-26", "10:00", "in_consultation");
  add(V.kumarA, PAT_A, USER.patientA, "kumar", "2026-11-18", "11:00", "completed");
  add(V.walkin, WALKIN, null, "rao", "2026-11-26", "11:00", "in_consultation");
  repo.saved.set(V.donePast, { id: "70000000-0000-4000-8000-0000000000a1", savedAt: "2026-11-19T04:00:00.000Z", medicines: [{ ...CETI }] });
  repo.saved.set(V.kumarA, { id: "70000000-0000-4000-8000-0000000000a2", savedAt: "2026-11-18T06:00:00.000Z", medicines: [{ ...PARA }] });
}

async function startApp(options: { publish?: (event: LivePublish) => void } = {}) {
  const repo = new FakePrescriptionsRepository();
  seed(repo);
  const events: LivePublish[] = [];
  const hub: LiveHub = {
    add: () => true,
    remove: () => {},
    publish: (event) => {
      options.publish?.(event);
      events.push(event);
    },
    disconnectUser: () => 0,
    countFor: () => 0,
    size: () => 0,
  };
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    prescriptions: { repo, clock: () => NOW, timeZone: TZ },
    live: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/prescriptions`;
  const bodies: string[] = [];
  async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await r.text();
    bodies.push(text);
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json, headers: r.headers };
  }
  return { repo, events, call, bodies, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const sign = (userId: string, role: UserRole, at = NOW) => signAccessToken({ userId, role }, SECRET, 900, at);

describe("prescriptions API (48b)", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let tok: Record<"rao" | "kumar" | "patientA" | "patientB" | "reception" | "admin", string>;
  beforeEach(async () => {
    t = await startApp();
    tok = {
      rao: await sign(USER.rao, "doctor"),
      kumar: await sign(USER.kumar, "doctor"),
      patientA: await sign(USER.patientA, "patient"),
      patientB: await sign(USER.patientB, "patient"),
      reception: await sign(USER.reception, "receptionist"),
      admin: await sign(USER.admin, "admin"),
    };
  });
  afterEach(() => t.close());

  const save = (id: string, medicines: unknown[], token = tok.rao) => t.call("POST", `/appointments/${id}`, { token, body: { medicines } });

  describe("access", () => {
    it("rejects every route without a valid token", async () => {
      const expired = await sign(USER.rao, "doctor", new Date(NOW.getTime() - 3_600_000));
      const routes = [
        ["GET", "/mine", undefined],
        ["GET", `/appointments/${V.open}`, undefined],
        ["POST", `/appointments/${V.open}`, { medicines: [PARA] }],
        ["GET", `/patients/${PAT_A}`, undefined],
      ] as const;
      for (const [method, path, body] of routes) {
        for (const token of [undefined, "not.a.jwt", expired]) {
          assert.equal((await t.call(method, path, { token, body })).status, 401, `${method} ${path}`);
        }
      }
      assert.equal(t.repo.saved.has(V.open), false);
    });

    it("checks the role before validation: front desk has no access, and each route has its roles", async () => {
      const bad = { medicines: "not-a-list" };
      for (const token of [tok.reception, tok.admin]) {
        assert.equal((await t.call("GET", "/mine", { token })).status, 403);
        assert.equal((await t.call("GET", `/appointments/${V.open}`, { token })).status, 403);
        assert.equal((await t.call("POST", `/appointments/not-a-uuid`, { token, body: bad })).status, 403);
        assert.equal((await t.call("GET", `/patients/${PAT_A}`, { token })).status, 403);
      }
      assert.equal((await t.call("POST", `/appointments/${V.open}`, { token: tok.patientA, body: bad })).status, 403, "patients never write");
      assert.equal((await t.call("GET", `/patients/${PAT_A}`, { token: tok.patientA })).status, 403);
      assert.equal((await t.call("GET", "/mine", { token: tok.rao })).status, 403);
      assert.equal(t.repo.stats.started, 0);
    });

    it("validates input strictly", async () => {
      const long = "x".repeat(121);
      const bodies: unknown[] = [
        {},
        { medicines: [PARA], doctorId: USER.kumar },
        { medicines: [{ ...PARA, extra: 1 }] },
        { medicines: [{ ...PARA, medicine: "  " }] },
        { medicines: [{ ...PARA, dose: long }] },
        { medicines: [{ ...PARA, instructions: "y".repeat(501) }] },
        { medicines: [{ ...PARA, frequency: "twice\na day" }] },
        { medicines: [{ medicine: "Only a name" }] },
        { medicines: Array.from({ length: 21 }, () => PARA) },
      ];
      for (const body of bodies) {
        const res = await t.call("POST", `/appointments/${V.open}`, { token: tok.rao, body });
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
      }
      assert.equal((await t.call("POST", "/appointments/not-a-uuid", { token: tok.rao, body: { medicines: [] } })).status, 400);
      assert.equal((await t.call("GET", "/mine?patientId=" + PAT_B, { token: tok.patientA })).status, 400);
      assert.equal((await t.call("GET", `/patients/${PAT_A}?pageSize=101`, { token: tok.rao })).status, 400);
      assert.equal(t.repo.stats.started, 0);
    });
  });

  describe("ownership", () => {
    it("another doctor's visit, or an unknown one, is not found and nothing changes", async () => {
      for (const id of [V.kumarB, V.missing]) {
        const res = await save(id, [PARA]);
        assert.equal(res.status, 404);
        assert.equal(res.json.error.code, "APPOINTMENT_NOT_FOUND");
        assert.equal((await t.call("GET", `/appointments/${id}`, { token: tok.rao })).status, 404);
      }
      assert.equal(t.repo.saved.has(V.kumarB), false);
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
      assert.equal((await save(V.open, [PARA], tok.kumar)).status, 404, "Kumar can't write Rao's visit");
      assert.equal(t.repo.saved.has(V.open), false);
    });

    it("a patient reads only their own visits' prescriptions", async () => {
      assert.equal((await t.call("GET", `/appointments/${V.donePast}`, { token: tok.patientB })).status, 404);
      assert.equal((await t.call("GET", `/appointments/${V.kumarB}`, { token: tok.patientA })).status, 404);
      const mineB = await t.call("GET", "/mine", { token: tok.patientB });
      assert.deepEqual(mineB.json.data.prescriptions, []);
    });

    it("a doctor's patient list shows only prescriptions from their own visits", async () => {
      const rao = await t.call("GET", `/patients/${PAT_A}`, { token: tok.rao });
      assert.equal(rao.status, 200);
      assert.deepEqual(rao.json.data.prescriptions.map((p: Json) => p.appointmentId), [V.donePast]);
      const kumar = await t.call("GET", `/patients/${PAT_A}`, { token: tok.kumar });
      assert.deepEqual(kumar.json.data.prescriptions.map((p: Json) => p.appointmentId), [V.kumarA]);
      const none = await t.call("GET", `/patients/${PAT_B}`, { token: tok.rao });
      assert.deepEqual(none.json.data.prescriptions, []);
    });
  });

  describe("saving", () => {
    it("saves the list, writes one history row, announces to the doctor and patient, and the patient sees it", async () => {
      const res = await save(V.open, [{ ...PARA, medicine: "  Paracetamol  " }, { ...CETI, instructions: "   " }]);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.data, {
        canEdit: true,
        prescription: {
          appointmentId: V.open,
          visit: { date: "2026-11-26", startTime: "10:00", endTime: "10:30", status: "in_consultation" },
          doctor: { fullName: "Anita Rao", specialization: "Cardiology" },
          savedAt: NOW.toISOString(),
          medicines: [PARA, CETI],
        },
      });
      assert.deepEqual(t.repo.history, [
        {
          performedBy: USER.rao,
          appointmentId: V.open,
          beforeState: null,
          afterState: { appointmentId: V.open, savedAt: NOW.toISOString(), medicines: [PARA, CETI] },
          description: PRESCRIBE_DESCRIPTION,
        },
      ]);
      assert.deepEqual(t.events, [
        { type: "prescriptions.changed", appointmentId: V.open, doctorProfileId: USER.rao, patientProfileId: USER.patientA },
      ]);

      const patient = await t.call("GET", `/appointments/${V.open}`, { token: tok.patientA });
      assert.deepEqual(patient.json.data, { prescription: res.json.data.prescription }, "no canEdit for patients");
      const mine = await t.call("GET", "/mine", { token: tok.patientA });
      assert.deepEqual(mine.json.data.prescriptions.map((p: Json) => p.appointmentId), [V.open, V.donePast, V.kumarA]);
      assert.deepEqual(mine.json.data.pagination, { page: 1, pageSize: 20, total: 3, totalPages: 1 });
      assert.equal(mine.headers.get("cache-control"), "no-store");
    });

    it("each later save replaces the list and leaves an auditable chain of history rows", async () => {
      await save(V.open, [PARA]);
      const changed = { ...PARA, dose: "650 mg" };
      await save(V.open, [changed, CETI]);
      await save(V.open, [CETI]);
      assert.deepEqual(t.repo.saved.get(V.open)!.medicines, [CETI]);
      assert.equal(t.repo.history.length, 3);
      assert.deepEqual(t.repo.history.map((h) => h.beforeState?.medicines ?? null), [null, [PARA], [changed, CETI]]);
      assert.deepEqual(t.repo.history.map((h) => h.afterState.medicines), [[PARA], [changed, CETI], [CETI]]);
      // Every after equals the next before: the chain rebuilds every version.
      for (let i = 1; i < t.repo.history.length; i++) assert.deepEqual(t.repo.history[i]!.beforeState, t.repo.history[i - 1]!.afterState);
    });

    it("an empty list is a valid explicit save", async () => {
      const res = await save(V.open, []);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.data.prescription.medicines, []);
      const mine = await t.call("GET", "/mine", { token: tok.patientA });
      assert.ok(mine.json.data.prescriptions.some((p: Json) => p.appointmentId === V.open));
    });

    it("never shows anything for a visit that wasn't saved: no draft exists on the server", async () => {
      const doctor = await t.call("GET", `/appointments/${V.open}`, { token: tok.rao });
      assert.deepEqual(doctor.json.data, { prescription: null, canEdit: true });
      const patient = await t.call("GET", `/appointments/${V.open}`, { token: tok.patientA });
      assert.deepEqual(patient.json.data, { prescription: null });
      const mine = await t.call("GET", "/mine", { token: tok.patientA });
      assert.ok(!mine.json.data.prescriptions.some((p: Json) => p.appointmentId === V.open));
    });

    it("saves a walk-in's prescription and tells only the doctor", async () => {
      assert.equal((await save(V.walkin, [PARA])).status, 200);
      assert.deepEqual(t.events, [{ type: "prescriptions.changed", appointmentId: V.walkin, doctorProfileId: USER.rao, patientProfileId: null }]);
    });

    it("two saves of the same visit run one after the other", async () => {
      const [a, b] = await Promise.all([save(V.open, [PARA]), save(V.open, [CETI])]);
      assert.deepEqual([a.status, b.status], [200, 200]);
      assert.equal(t.repo.history.length, 2);
      assert.equal(t.repo.history[0]!.beforeState, null);
      assert.deepEqual(t.repo.history[1]!.beforeState, t.repo.history[0]!.afterState);
      assert.deepEqual(t.repo.locks, [V.open, V.open]);
    });
  });

  describe("edit rule", () => {
    it("allows in consultation (even from yesterday) and completed today; refuses everything else", async () => {
      for (const id of [V.open, V.openYesterday, V.doneToday]) assert.equal((await save(id, [PARA])).status, 200, id);
      for (const [id, message] of [
        [V.scheduled, "Start the consultation before writing a prescription"],
        [V.donePast, "A completed visit's prescription can be changed only on the day of the visit"],
        [V.noShow, "This visit's prescription can't be changed"],
      ] as const) {
        const res = await save(id, [PARA]);
        assert.equal(res.status, 409, id);
        assert.equal(res.json.error.code, "PRESCRIPTION_LOCKED");
        assert.equal(res.json.error.message, message);
      }
      assert.deepEqual(t.repo.saved.get(V.donePast)!.medicines, [CETI], "the locked one is unchanged");
      assert.equal(t.repo.history.length, 3);
      assert.equal(t.events.length, 3);
    });

    it("tells the doctor whether they may edit, from the same rule", async () => {
      const can = async (id: string) => (await t.call("GET", `/appointments/${id}`, { token: tok.rao })).json.data.canEdit;
      assert.equal(await can(V.open), true);
      assert.equal(await can(V.doneToday), true);
      assert.equal(await can(V.scheduled), false);
      assert.equal(await can(V.donePast), false);
      assert.equal(await can(V.noShow), false);
    });

    it("prescriptionRefusal is pure and covers every status", () => {
      const today = "2026-11-26";
      assert.equal(prescriptionRefusal({ status: "in_consultation", date: "2026-11-20" }, today), null);
      assert.equal(prescriptionRefusal({ status: "completed", date: today }, today), null);
      assert.match(prescriptionRefusal({ status: "completed", date: "2026-11-25" }, today)!, /day of the visit/);
      assert.match(prescriptionRefusal({ status: "scheduled", date: today }, today)!, /Start the consultation/);
      for (const status of ["no_show", "cancelled", "rescheduled"] as const) assert.ok(prescriptionRefusal({ status, date: today }, today));
    });
  });

  describe("transactions", () => {
    it("rolls back the whole first save when the history row fails, and announces nothing", async () => {
      t.repo.failNext("history");
      const res = await save(V.open, [PARA]);
      assert.equal(res.status, 500);
      assert.equal(t.repo.saved.has(V.open), false, "no prescription row");
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
      assert.deepEqual(t.repo.stats, { started: 1, committed: 0, rolledBack: 1 });
    });

    it("rolls back an edit when the history row fails: the earlier list and saved time stay", async () => {
      await save(V.open, [PARA]);
      const before = structuredClone(t.repo.saved.get(V.open));
      for (const point of ["history", "items", "commit"] as const) {
        t.repo.failNext(point);
        assert.equal((await save(V.open, [CETI])).status, 500, point);
        assert.deepEqual(t.repo.saved.get(V.open), before, point);
      }
      assert.equal(t.repo.history.length, 1);
      assert.equal(t.events.length, 1);
    });

    it("retries a deadlock from the start and saves once", async () => {
      t.repo.failNext("deadlock");
      assert.equal((await save(V.open, [PARA])).status, 200);
      assert.equal(t.repo.history.length, 1);
      assert.deepEqual(t.repo.stats, { started: 2, committed: 1, rolledBack: 1 });
    });

    it("keeps the save when the live publish fails", async () => {
      await t.close();
      t = await startApp({ publish: () => { throw new Error("socket down"); } });
      assert.equal((await save(V.open, [PARA])).status, 200);
      assert.ok(t.repo.saved.has(V.open));
    });
  });

  describe("privacy", () => {
    it("no response carries login IDs, patient IDs or names, phones, or medical notes", async () => {
      await save(V.open, [PARA]);
      await t.call("GET", `/appointments/${V.open}`, { token: tok.rao });
      await t.call("GET", `/appointments/${V.open}`, { token: tok.patientA });
      await t.call("GET", "/mine", { token: tok.patientA });
      await t.call("GET", `/patients/${PAT_A}`, { token: tok.rao });
      const all = t.bodies.join("\n");
      for (const secret of SECRETS) assert.ok(!all.includes(secret), secret);
    });

    it("logs no medicine text, even when a save fails", async () => {
      const lines: string[] = [];
      const original = { log: console.log, error: console.error, warn: console.warn };
      for (const k of ["log", "error", "warn"] as const) console[k] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
      try {
        t.repo.failNext("history");
        await save(V.open, [PARA]);
        await save(V.open, [PARA]);
        await t.close();
        t = await startApp({ publish: () => { throw new Error("socket down"); } });
        await save(V.open, [PARA]);
      } finally {
        Object.assign(console, original);
      }
      const joined = lines.join("\n");
      for (const text of [PARA.medicine, PARA.dose, PARA.instructions, "Anita Rao"]) assert.ok(!joined.includes(text), text);
    });
  });
});

describe("Drizzle prescriptions repository SQL (48b)", () => {
  type Captured = { text: string; values: unknown[] };
  function capture() {
    const statements: Captured[] = [];
    const pool = new Pool({ host: "127.0.0.1", port: 1 });
    const fakeQuery = async (config: string | { text: string; values?: unknown[] }, values: unknown[] = []) => {
      const text = typeof config === "string" ? config : config.text;
      statements.push({ text, values: typeof config === "string" ? values : (config.values ?? values) });
      return { rows: [], rowCount: 0, fields: [], command: "SELECT" };
    };
    Object.assign(pool, { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) });
    return { repo: createDrizzlePrescriptionsRepository(drizzle(pool, { schema }) as never), statements };
  }
  const LOGIN = USER.rao;
  const PRESCRIPTION = "70000000-0000-4000-8000-0000000000a1";

  it("limits every read to the caller's own visits in the same statement, and never selects notes", async () => {
    const { repo, statements } = capture();
    await repo.findVisit(V.open, { kind: "doctor", profileId: LOGIN });
    await repo.findView(V.open, { kind: "doctor", profileId: LOGIN });
    await repo.list({ scope: { kind: "doctor", profileId: LOGIN }, patientId: PAT_A, limit: 20, offset: 0 });
    await repo.findVisit(V.open, { kind: "patient", profileId: USER.patientA });
    await repo.findView(V.open, { kind: "patient", profileId: USER.patientA });
    await repo.list({ scope: { kind: "patient", profileId: USER.patientA }, limit: 20, offset: 0 });
    assert.equal(statements.length, 8, "two lists = head + count each; no item reads when nothing matched");
    for (const s of statements.slice(0, 4)) {
      assert.match(s.text, /"doctors"\."profile_id" = \$\d+/, s.text);
      assert.ok(s.values.includes(LOGIN));
    }
    for (const s of statements.slice(4)) {
      assert.match(s.text, /"patients"\."profile_id" = \$\d+/, s.text);
      assert.ok(s.values.includes(USER.patientA));
    }
    const doctorList = statements.slice(2, 4);
    for (const s of doctorList) assert.match(s.text, /"appointments"\."patient_id" = \$\d+/);
    for (const s of statements) {
      assert.doesNotMatch(s.text, /medical_notes|"patients"\."full_name"|"phone"|"email"|"reason"/, s.text);
    }
  });

  it("locks only the appointment row, scoped to the doctor, inside the transaction", async () => {
    const { repo, statements } = capture();
    await repo.transaction(async (tx) => {
      await tx.lockVisitForDoctor(V.open, LOGIN);
    });
    const texts = statements.map((s) => s.text.toLowerCase());
    assert.equal(texts[0], "begin");
    assert.equal(texts.at(-1), "commit");
    const lock = statements[1]!;
    assert.match(lock.text, / for update of "appointments"$/);
    assert.match(lock.text, /"appointments"\."id" = \$1 and "doctors"\."profile_id" = \$2/);
    assert.deepEqual(lock.values.slice(0, 2), [V.open, LOGIN]);
  });

  it("writes items, the saved time and the prescribe history row in one transaction, or rolls all back", async () => {
    const { repo, statements } = capture();
    const medicines = [{ medicine: "Paracetamol", dose: "500 mg", frequency: "Twice a day", duration: "5 days", instructions: null }];
    await repo.transaction(async (tx) => {
      await tx.upsertPrescription(V.open, PRESCRIPTION, NOW);
      await tx.replaceItems(PRESCRIPTION, medicines);
      await tx.insertHistory({
        performedBy: LOGIN,
        appointmentId: V.open,
        beforeState: null,
        afterState: { appointmentId: V.open, savedAt: NOW.toISOString(), medicines },
        description: PRESCRIBE_DESCRIPTION,
      });
    });
    const texts = statements.map((s) => s.text);
    assert.equal(texts[0]!.toLowerCase(), "begin");
    assert.match(texts[1]!, /^update "prescriptions" set "saved_at" = \$1, "updated_at" = \$2 where "prescriptions"\."id" = \$3/);
    assert.match(texts[2]!, /^delete from "prescription_items" where "prescription_items"\."prescription_id" = \$1/);
    assert.match(texts[3]!, /^insert into "prescription_items"/);
    assert.match(texts[4]!, /^insert into "action_history"/);
    assert.ok(statements[4]!.values.includes("prescribe"));
    assert.equal(texts[5]!.toLowerCase(), "commit");

    const failing = capture();
    await assert.rejects(
      failing.repo.transaction(async (tx) => {
        await tx.replaceItems(PRESCRIPTION, medicines);
        throw new Error("history failed");
      }),
    );
    assert.equal(failing.statements.at(-1)!.text.toLowerCase(), "rollback");
  });

  it("an empty list deletes the old items and inserts none", async () => {
    const { repo, statements } = capture();
    await repo.transaction((tx) => tx.replaceItems(PRESCRIPTION, []));
    assert.deepEqual(statements.slice(1, -1).map((s) => s.text.split(" ")[0]), ["delete"]);
  });
});
