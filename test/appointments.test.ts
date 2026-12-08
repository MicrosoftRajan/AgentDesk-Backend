import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import type { CommittedChange } from "../src/modules/appointments/appointments.types";
import type { LiveHub, LivePublish } from "../src/modules/live/live.hub";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAppointmentsRepository, type AppointmentFake } from "./helpers/fake-appointments-repository";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. Today's cut-off is 11:05. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const TOMORROW = "2026-11-27"; // Friday

/* Login IDs: must never appear in a response. */
const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  patientB: "b0000000-0000-4000-8000-00000000000b",
  patientNoRecord: "c0000000-0000-4000-8000-00000000000c",
  rao: "d0000000-0000-4000-8000-0000000000d1",
  kumar: "d0000000-0000-4000-8000-0000000000d2",
  sen: "d0000000-0000-4000-8000-0000000000d3",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
} as const;

const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const WALKIN = "1c000000-0000-4000-8000-000000000003";
const DOC_RAO = "2a000000-0000-4000-8000-000000000001";
const DOC_KUMAR = "2b000000-0000-4000-8000-000000000002";
const DOC_SEN = "2c000000-0000-4000-8000-000000000003"; // inactive
const DOC_MISSING = "2d000000-0000-4000-8000-000000000004";

const A_UPCOMING = "3a000000-0000-4000-8000-000000000001"; // A with Rao, tomorrow 10:00
const B_UPCOMING = "3b000000-0000-4000-8000-000000000002"; // B with Kumar, tomorrow 09:00
const A_PAST = "3c000000-0000-4000-8000-000000000003"; // A with Rao, last week, completed
const A_STARTED = "3d000000-0000-4000-8000-000000000004"; // A with Rao, today 10:30 (already started)
const A_CANCELLED = "3e000000-0000-4000-8000-000000000005"; // A with Kumar, tomorrow 12:00, cancelled

const PHONES = ["+919800000001", "+919800000002", "+919800000003"];
const REASON = "Chest pain since Monday";

type Json = Record<string, any>;

function seed(repo: FakeAppointmentsRepository) {
  repo.doctors.set(DOC_RAO, { id: DOC_RAO, profileId: USER.rao, fullName: "Anita Rao", specialization: "Cardiology", isActive: true });
  repo.doctors.set(DOC_KUMAR, { id: DOC_KUMAR, profileId: USER.kumar, fullName: "Bharat Kumar", specialization: "Dermatology", isActive: true });
  repo.doctors.set(DOC_SEN, { id: DOC_SEN, profileId: USER.sen, fullName: "Chitra Sen", specialization: "ENT", isActive: false });
  repo.patients.set(PAT_A, { id: PAT_A, profileId: USER.patientA, fullName: "Asha Verma", phone: PHONES[0]! });
  repo.patients.set(PAT_B, { id: PAT_B, profileId: USER.patientB, fullName: "Bina Shah", phone: PHONES[1]! });
  repo.patients.set(WALKIN, { id: WALKIN, profileId: null, fullName: "Chirag Patel", phone: PHONES[2]! });
  for (const doctorId of [DOC_RAO, DOC_KUMAR, DOC_SEN]) {
    for (let day = 1; day <= 6; day++) {
      repo.schedules.push({ doctorId, dayOfWeek: day, startTime: "09:00:00", endTime: "13:00:00", slotDurationMinutes: 30 });
    }
  }
  repo.daysOff.push({ doctorId: DOC_RAO, startDate: "2026-11-30", endDate: "2026-11-30" });

  const add = (appointmentId: string, patientId: string, doctorId: string, date: string, startTime: string, status: AppointmentFake["status"]) => {
    const [h, m] = startTime.split(":").map(Number) as [number, number];
    const end = h * 60 + m + 30;
    repo.appointments.push({
      appointmentId,
      patientId,
      doctorId,
      date,
      startTime,
      endTime: `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`,
      status,
      rescheduledFrom: null,
      reason: REASON,
      bookedBy: USER.reception,
    });
  };
  add(A_UPCOMING, PAT_A, DOC_RAO, TOMORROW, "10:00", "scheduled");
  add(B_UPCOMING, PAT_B, DOC_KUMAR, TOMORROW, "09:00", "scheduled");
  add(A_PAST, PAT_A, DOC_RAO, "2026-11-19", "09:00", "completed");
  add(A_STARTED, PAT_A, DOC_RAO, "2026-11-26", "10:30", "scheduled");
  add(A_CANCELLED, PAT_A, DOC_KUMAR, TOMORROW, "12:00", "cancelled");
}

async function startApp(options: { notifier?: (change: CommittedChange) => void; now?: Date; publish?: (event: LivePublish) => void } = {}) {
  const now = options.now ?? NOW;
  const repo = new FakeAppointmentsRepository();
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
  const notified: CommittedChange[] = [];
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => now,
      defer: () => {},
    },
    appointments: {
      repo,
      clock: () => now,
      timeZone: TZ,
      notifier: {
        afterCommit: (change) => {
          notified.push(change);
          options.notifier?.(change);
        },
      },
    },
    live: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const bodies: string[] = [];

  async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const response = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await response.text();
    bodies.push(text);
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json };
  }

  return { repo, call, bodies, events, notified, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const sign = (userId: string, role: UserRole, at = NOW) => signAccessToken({ userId, role }, SECRET, 900, at);

describe("appointments API", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let tok: Record<"patientA" | "patientB" | "patientNoRecord" | "rao" | "reception" | "admin", string>;

  beforeEach(async () => {
    t = await startApp();
    tok = {
      patientA: await sign(USER.patientA, "patient"),
      patientB: await sign(USER.patientB, "patient"),
      patientNoRecord: await sign(USER.patientNoRecord, "patient"),
      rao: await sign(USER.rao, "doctor"),
      reception: await sign(USER.reception, "receptionist"),
      admin: await sign(USER.admin, "admin"),
    };
  });
  afterEach(() => t.close());

  const bookA = (body: Json) => t.call("POST", "/appointments", { token: tok.patientA, body });
  const row = (id: string) => t.repo.appointments.find((a) => a.appointmentId === id)!;

  describe("authentication and roles", () => {
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/appointments"],
      ["GET", `/appointments/${A_UPCOMING}`],
      ["POST", "/appointments", { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" }],
      ["POST", `/appointments/${A_UPCOMING}/reschedule`, { date: TOMORROW, startTime: "11:00" }],
      ["POST", `/appointments/${A_UPCOMING}/cancel`, {}],
    ];

    it("rejects every route without a valid token", async () => {
      const expired = await sign(USER.admin, "admin", new Date(NOW.getTime() - 3_600_000));
      for (const [method, path, body] of routes) {
        for (const token of [undefined, "not.a.jwt", expired]) {
          const res = await t.call(method, path, { token, body });
          assert.equal(res.status, 401, `${method} ${path}`);
          assert.equal(res.json.error.code, "AUTH_INVALID_TOKEN");
        }
      }
    });

    it("keeps doctors read-only and patients off the staff list", async () => {
      for (const [method, path, body] of routes.slice(2)) {
        const res = await t.call(method, path, { token: tok.rao, body });
        assert.equal(res.status, 403, `${method} ${path}`);
      }
      assert.equal((await t.call("GET", "/appointments", { token: tok.patientA })).status, 403);
    });

    it("checks the role before validating the request", async () => {
      const res = await t.call("POST", "/appointments/not-a-uuid/cancel", { token: tok.rao, body: { bad: 1 } });
      assert.equal(res.status, 403);
    });
  });

  describe("read scope", () => {
    it("lets a patient read only their own appointment, without the patient block", async () => {
      const own = await t.call("GET", `/appointments/${A_UPCOMING}`, { token: tok.patientA });
      assert.equal(own.status, 200);
      assert.equal(own.json.data.appointment.id, A_UPCOMING);
      assert.equal(own.json.data.appointment.patient, undefined);
      const other = await t.call("GET", `/appointments/${B_UPCOMING}`, { token: tok.patientA });
      assert.equal(other.status, 404);
      assert.equal(other.json.error.code, "APPOINTMENT_NOT_FOUND");
    });

    it("limits a doctor to their own appointments", async () => {
      const list = await t.call("GET", "/appointments", { token: tok.rao });
      assert.equal(list.status, 200);
      const ids = list.json.data.appointments.map((a: Json) => a.id);
      assert.deepEqual(ids.sort(), [A_PAST, A_STARTED, A_UPCOMING].sort());
      const filtered = await t.call("GET", `/appointments?doctorId=${DOC_KUMAR}`, { token: tok.rao });
      assert.equal(filtered.json.data.appointments.length, 0);
      assert.equal((await t.call("GET", `/appointments/${B_UPCOMING}`, { token: tok.rao })).status, 404);
    });

    it("shows the front desk every appointment, with filters and paging", async () => {
      const all = await t.call("GET", "/appointments", { token: tok.reception });
      assert.equal(all.json.data.pagination.total, 5);
      assert.deepEqual(all.json.data.appointments[0].patient, { id: PAT_A, fullName: "Asha Verma" });
      const tomorrow = await t.call("GET", `/appointments?from=${TOMORROW}&to=${TOMORROW}&status=scheduled`, { token: tok.admin });
      assert.deepEqual(tomorrow.json.data.appointments.map((a: Json) => a.startTime), ["09:00", "10:00"]);
    });

    it("validates list filters", async () => {
      for (const query of ["from=2026-11-27&to=2026-11-01", "from=2026-01-01&to=2027-06-01", "pageSize=101", "status=done", "sort=name"]) {
        const res = await t.call("GET", `/appointments?${query}`, { token: tok.reception });
        assert.equal(res.status, 400, query);
      }
    });
  });

  describe("booking", () => {
    it("books a free slot, writes history and announces it after commit", async () => {
      const res = await bookA({ doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00", reason: "Follow-up" });
      assert.equal(res.status, 201);
      const appt = res.json.data.appointment;
      assert.equal(appt.startTime, "11:00");
      assert.equal(appt.endTime, "11:30");
      assert.equal(appt.status, "scheduled");
      assert.equal(appt.doctor.id, DOC_RAO);
      assert.equal(row(appt.id).bookedBy, USER.patientA);

      assert.equal(t.repo.history.length, 1);
      const h = t.repo.history[0]!;
      assert.equal(h.actionType, "book");
      assert.equal(h.performedBy, USER.patientA);
      assert.equal(h.approvedBy, null);
      assert.equal(h.beforeState, null);
      assert.equal(h.afterState.appointmentId, appt.id);
      assert.equal(h.description, "Booked by patient");

      assert.deepEqual(t.events, [
        { type: "appointment.changed", appointmentId: appt.id, doctorProfileId: USER.rao, patientProfileId: USER.patientA },
        { type: "slots.changed", doctorId: DOC_RAO, date: TOMORROW },
      ]);
      await new Promise((r) => setImmediate(r));
      assert.equal(t.notified.length, 1);
      assert.deepEqual(t.repo.locks, [`${DOC_RAO}:${TOMORROW}`]);
    });

    it("refuses a taken slot and offers the next free ones", async () => {
      const res = await bookA({ doctorId: DOC_RAO, date: TOMORROW, startTime: "10:00" });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "SLOT_NOT_AVAILABLE");
      assert.deepEqual(res.json.error.alternatives, [
        { startTime: "10:30", endTime: "11:00" },
        { startTime: "11:00", endTime: "11:30" },
      ]);
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("rejects a slot exactly 15 minutes away and allows one 16 minutes away", async () => {
      await t.close();
      t = await startApp({ now: new Date("2026-11-26T05:15:00.000Z") }); // 10:45 IST
      const exact = await bookA({ doctorId: DOC_RAO, date: "2026-11-26", startTime: "11:00" });
      assert.equal(exact.status, 409);
      assert.equal(exact.json.error.code, "SLOT_NOT_AVAILABLE");
      await t.close();
      t = await startApp({ now: new Date("2026-11-26T05:14:00.000Z") }); // 10:44 IST
      assert.equal((await bookA({ doctorId: DOC_RAO, date: "2026-11-26", startTime: "11:00" })).status, 201);
    });

    it("refuses times outside hours, off the slot grid, on a day off, or inside today's cut-off", async () => {
      const cases: Array<[string, string]> = [
        [TOMORROW, "14:00"], // after hours
        [TOMORROW, "10:15"], // not a slot start
        ["2026-11-29", "10:00"], // Sunday: no hours
        ["2026-11-30", "10:00"], // day off
        ["2026-11-26", "11:00"], // today, starts before 11:05
      ];
      for (const [date, startTime] of cases) {
        const res = await bookA({ doctorId: DOC_RAO, date, startTime });
        assert.equal(res.status, 409, `${date} ${startTime}`);
        assert.equal(res.json.error.code, "SLOT_NOT_AVAILABLE");
      }
      assert.equal((await bookA({ doctorId: DOC_RAO, date: "2026-11-26", startTime: "11:30" })).status, 201);
    });

    it("refuses an inactive doctor and an unknown one", async () => {
      assert.equal((await bookA({ doctorId: DOC_SEN, date: TOMORROW, startTime: "10:00" })).json.error.code, "SLOT_NOT_AVAILABLE");
      const missing = await bookA({ doctorId: DOC_MISSING, date: TOMORROW, startTime: "10:00" });
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, "DOCTOR_NOT_FOUND");
    });

    it("validates the body for each role", async () => {
      const ok = { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" };
      const bad: Json[] = [
        { ...ok, patientId: PAT_B }, // patients cannot name a patient
        { ...ok, status: "completed" },
        { ...ok, endTime: "12:00" },
        { ...ok, bookedBy: USER.admin },
        { ...ok, startTime: "9:00" },
        { ...ok, date: "2026-11-25" }, // past
        { ...ok, date: "2027-02-25" }, // 91 days ahead
        { ...ok, reason: "x".repeat(501) },
        { ...ok, reason: "line\u0000break" },
      ];
      for (const body of bad) assert.equal((await bookA(body)).status, 400, JSON.stringify(body).slice(0, 80));
      const staffMissing = await t.call("POST", "/appointments", { token: tok.reception, body: ok });
      assert.equal(staffMissing.status, 400);
      assert.equal(t.repo.appointments.length, 5);
    });

    it("lets the front desk book a walk-in", async () => {
      const res = await t.call("POST", "/appointments", {
        token: tok.reception,
        body: { doctorId: DOC_KUMAR, date: TOMORROW, startTime: "09:30", patientId: WALKIN },
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.data.appointment.patient.id, WALKIN);
      assert.equal(t.repo.history[0]!.description, "Booked by receptionist");
      assert.equal((t.events[0] as Json).patientProfileId, null);
    });

    it("asks a patient without a record to create one first", async () => {
      const res = await t.call("POST", "/appointments", {
        token: tok.patientNoRecord,
        body: { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" },
      });
      assert.equal(res.status, 404);
      assert.equal(res.json.error.code, "PATIENT_NOT_FOUND");
    });

    it("rolls back the appointment when the history write fails, and announces nothing", async () => {
      t.repo.failNext("history");
      const res = await bookA({ doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" });
      assert.equal(res.status, 500);
      assert.equal(t.repo.appointments.length, 5);
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });
  });

  describe("rescheduling", () => {
    it("moves an appointment to a new row and links it to the old one", async () => {
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, {
        token: tok.patientA,
        body: { date: "2026-12-01", startTime: "12:00" },
      });
      assert.equal(res.status, 201);
      const appt = res.json.data.appointment;
      assert.equal(appt.rescheduledFrom, A_UPCOMING);
      assert.equal(appt.date, "2026-12-01");
      assert.equal(appt.reason, REASON);
      assert.equal(row(A_UPCOMING).status, "rescheduled");

      const h = t.repo.history[0]!;
      assert.equal(h.actionType, "reschedule");
      assert.equal(h.appointmentId, appt.id);
      assert.equal(h.beforeState?.appointmentId, A_UPCOMING);
      assert.equal(h.beforeState?.status, "scheduled");
      assert.equal(h.afterState.rescheduledFrom, A_UPCOMING);

      assert.deepEqual(t.repo.locks, [`${DOC_RAO}:2026-12-01`, `${DOC_RAO}:${TOMORROW}`].sort());
      const slotDays = t.events.filter((e) => e.type === "slots.changed").map((e) => (e as Json).date);
      assert.deepEqual(slotDays.sort(), ["2026-11-27", "2026-12-01"]);
      const changed = t.events.filter((e) => e.type === "appointment.changed").map((e) => (e as Json).appointmentId);
      assert.deepEqual(changed.sort(), [A_UPCOMING, appt.id].sort());
    });

    it("lets the front desk move a visit within the same day", async () => {
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, {
        token: tok.reception,
        body: { date: TOMORROW, startTime: "10:30" },
      });
      assert.equal(res.status, 201);
      assert.equal(t.repo.history[0]!.description, "Rescheduled by receptionist");
      assert.deepEqual(t.repo.locks, [`${DOC_RAO}:${TOMORROW}`]); // one day: locked once
    });

    it("rejects a reschedule to the same date and time", async () => {
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: TOMORROW, startTime: "10:00" } });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "APPOINTMENT_NOT_CHANGEABLE");
      assert.equal(row(A_UPCOMING).status, "scheduled");
      assert.equal(t.repo.history.length, 0);
    });

    it("refuses a replacement on the doctor's day off", async () => {
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: "2026-11-30", startTime: "10:00" } });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "SLOT_NOT_AVAILABLE");
      assert.deepEqual(res.json.error.alternatives, []);
      assert.equal(row(A_UPCOMING).status, "scheduled");
    });

    it("rolls back the old row when the replacement insert fails", async () => {
      t.repo.failNext("insert");
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: TOMORROW, startTime: "12:00" } });
      assert.equal(res.status, 500);
      assert.equal(row(A_UPCOMING).status, "scheduled");
      assert.equal(t.repo.appointments.length, 5);
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("keeps the old appointment when the new slot is taken", async () => {
      t.repo.appointments.push({ ...row(B_UPCOMING), appointmentId: "3f000000-0000-4000-8000-000000000006", doctorId: DOC_RAO, startTime: "11:00", endTime: "11:30" });
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, {
        token: tok.patientA,
        body: { date: TOMORROW, startTime: "11:00" },
      });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "SLOT_NOT_AVAILABLE");
      assert.equal(row(A_UPCOMING).status, "scheduled");
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("refuses past, started and cancelled appointments", async () => {
      for (const id of [A_PAST, A_STARTED, A_CANCELLED]) {
        const res = await t.call("POST", `/appointments/${id}/reschedule`, { token: tok.patientA, body: { date: TOMORROW, startTime: "11:30" } });
        assert.equal(res.status, 409, id);
        assert.equal(res.json.error.code, "APPOINTMENT_NOT_CHANGEABLE");
      }
    });

    it("hides another patient's appointment", async () => {
      const res = await t.call("POST", `/appointments/${B_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: TOMORROW, startTime: "11:30" } });
      assert.equal(res.status, 404);
      assert.equal(row(B_UPCOMING).status, "scheduled");
    });
  });

  describe("cancelling", () => {
    it("cancels, frees the slot, and refuses a second cancel", async () => {
      const res = await t.call("POST", `/appointments/${B_UPCOMING}/cancel`, { token: tok.reception, body: {} });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.appointment.status, "cancelled");
      const h = t.repo.history[0]!;
      assert.equal(h.actionType, "cancel");
      assert.equal(h.beforeState?.status, "scheduled");
      assert.equal(h.afterState.status, "cancelled");

      const again = await t.call("POST", `/appointments/${B_UPCOMING}/cancel`, { token: tok.reception, body: {} });
      assert.equal(again.status, 409);
      const rebook = await t.call("POST", "/appointments", {
        token: tok.patientA,
        body: { doctorId: DOC_KUMAR, date: TOMORROW, startTime: "09:00" },
      });
      assert.equal(rebook.status, 201);
    });

    it("lets a patient cancel only their own", async () => {
      assert.equal((await t.call("POST", `/appointments/${B_UPCOMING}/cancel`, { token: tok.patientA, body: {} })).status, 404);
      assert.equal((await t.call("POST", `/appointments/${A_UPCOMING}/cancel`, { token: tok.patientA, body: {} })).status, 200);
      assert.equal((await t.call("POST", `/appointments/${A_UPCOMING}/cancel`, { token: tok.patientB, body: {} })).status, 404);
    });

    it("refuses to cancel an appointment that has started", async () => {
      const res = await t.call("POST", `/appointments/${A_STARTED}/cancel`, { token: tok.reception, body: {} });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "APPOINTMENT_NOT_CHANGEABLE");
    });

    it("takes the doctor-day lock before cancelling", async () => {
      await t.call("POST", `/appointments/${B_UPCOMING}/cancel`, { token: tok.reception, body: {} });
      assert.deepEqual(t.repo.locks, [`${DOC_KUMAR}:${TOMORROW}`]);
    });

    it("rolls back when the status update fails", async () => {
      t.repo.failNext("setStatus");
      const res = await t.call("POST", `/appointments/${B_UPCOMING}/cancel`, { token: tok.reception, body: {} });
      assert.equal(res.status, 500);
      assert.equal(row(B_UPCOMING).status, "scheduled");
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("rejects a body on cancel", async () => {
      const res = await t.call("POST", `/appointments/${A_UPCOMING}/cancel`, { token: tok.patientA, body: { status: "completed" } });
      assert.equal(res.status, 400);
    });
  });

  describe("doctor visit status (39a)", () => {
    const TODAY = "2026-11-26";
    const LATER_TODAY = "3f000000-0000-4000-8000-000000000006"; // A with Rao, today 12:00 (not started)
    const OPEN_YESTERDAY = "3f000000-0000-4000-8000-000000000007"; // B with Rao, yesterday, left in consultation
    const status = (id: string, body: unknown, token = tok.rao) => t.call("PATCH", `/appointments/${id}/status`, { token, body });
    const addRow = (appointmentId: string, patientId: string, date: string, startTime: string, endTime: string, st: AppointmentFake["status"]) =>
      t.repo.appointments.push({ appointmentId, patientId, doctorId: DOC_RAO, date, startTime, endTime, status: st, rescheduledFrom: null, reason: REASON, bookedBy: USER.reception });

    beforeEach(() => {
      addRow(LATER_TODAY, PAT_A, TODAY, "12:00", "12:30", "scheduled");
      addRow(OPEN_YESTERDAY, PAT_B, "2026-11-25", "09:00", "09:30", "in_consultation");
    });

    it("needs a valid token", async () => {
      const expired = await sign(USER.rao, "doctor", new Date(NOW.getTime() - 3_600_000));
      for (const token of [undefined, "not.a.jwt", expired]) {
        const res = await t.call("PATCH", `/appointments/${A_STARTED}/status`, { token, body: { status: "in_consultation" } });
        assert.equal(res.status, 401);
        assert.equal(res.json.error.code, "AUTH_INVALID_TOKEN");
      }
    });

    it("is for doctors only, and checks the role before validation", async () => {
      for (const token of [tok.patientA, tok.reception, tok.admin]) {
        assert.equal((await status(A_STARTED, { status: "in_consultation" }, token)).status, 403);
        assert.equal((await t.call("PATCH", "/appointments/not-a-uuid/status", { token, body: { bad: 1 } })).status, 403);
      }
      assert.equal(row(A_STARTED).status, "scheduled");
    });

    it("accepts only the three doctor statuses, and nothing else in the body", async () => {
      for (const body of [{ status: "cancelled" }, { status: "scheduled" }, { status: "rescheduled" }, {}, { status: "completed", note: "x" }]) {
        const res = await status(A_STARTED, body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal((await t.call("PATCH", "/appointments/not-a-uuid/status", { token: tok.rao, body: { status: "completed" } })).status, 400);
    });

    it("treats another doctor's visit, or an unknown one, as not found", async () => {
      const kumar = await sign(USER.kumar, "doctor");
      const res = await status(A_STARTED, { status: "in_consultation" }, kumar);
      assert.equal(res.status, 404);
      assert.equal(res.json.error.code, "APPOINTMENT_NOT_FOUND");
      assert.equal(row(A_STARTED).status, "scheduled");
      assert.equal((await status("3f000000-0000-4000-8000-0000000000ff", { status: "in_consultation" })).status, 404);
      assert.equal(t.repo.history.length, 0);
    });

    it("starts, then completes a visit, with a history row, live events and the notifier each time", async () => {
      const started = await status(A_STARTED, { status: "in_consultation" });
      assert.equal(started.status, 200);
      assert.equal(started.json.data.appointment.status, "in_consultation");
      assert.equal(started.json.data.appointment.patient.fullName, "Asha Verma");
      const done = await status(A_STARTED, { status: "completed" });
      assert.equal(done.status, 200);
      assert.equal(row(A_STARTED).status, "completed");

      assert.deepEqual(
        t.repo.history.map((h) => [h.actionType, h.beforeState?.status, h.afterState.status, h.description, h.performedBy]),
        [
          ["start_consultation", "scheduled", "in_consultation", "Consultation started by doctor", USER.rao],
          ["complete", "in_consultation", "completed", "Completed by doctor", USER.rao],
        ],
      );
      const changed = t.events.filter((e) => e.type === "appointment.changed");
      assert.equal(changed.length, 2);
      assert.ok(changed.every((e) => e.type === "appointment.changed" && e.patientProfileId === USER.patientA && e.doctorProfileId === USER.rao));
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(t.notified.map((c) => c.action), ["start_consultation", "complete"]);
      assert.deepEqual(t.repo.locks, [`${DOC_RAO}:${TODAY}`, `${DOC_RAO}:${TODAY}`]);
    });

    it("refuses moves outside the rules with APPOINTMENT_STATUS_NOT_ALLOWED", async () => {
      const refused = async (id: string, target: string) => {
        const res = await status(id, { status: target });
        assert.equal(res.status, 409, `${id} → ${target}`);
        assert.equal(res.json.error.code, "APPOINTMENT_STATUS_NOT_ALLOWED");
      };
      await refused(A_STARTED, "completed"); // must start first
      await refused(A_UPCOMING, "in_consultation"); // tomorrow
      await refused(A_UPCOMING, "no_show");
      await refused(LATER_TODAY, "no_show"); // 12:00 hasn't come yet (now 10:50)
      await refused(A_PAST, "in_consultation"); // already completed
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("marks a no-show once the start time has passed", async () => {
      const res = await status(A_STARTED, { status: "no_show" });
      assert.equal(res.status, 200);
      assert.equal(row(A_STARTED).status, "no_show");
      assert.equal(t.repo.history[0]!.actionType, "mark_no_show");
      assert.equal((await status(A_STARTED, { status: "in_consultation" })).status, 409);
    });

    it("lets a visit start early, keeps its slot, and stops the front desk from moving it", async () => {
      assert.equal((await status(LATER_TODAY, { status: "in_consultation" })).status, 200);
      const rebook = await t.call("POST", "/appointments", { token: tok.reception, body: { patientId: PAT_B, doctorId: DOC_RAO, date: TODAY, startTime: "12:00" } });
      assert.equal(rebook.status, 409);
      assert.equal(rebook.json.error.code, "SLOT_NOT_AVAILABLE");
      assert.equal((await t.call("POST", `/appointments/${LATER_TODAY}/cancel`, { token: tok.reception, body: {} })).status, 409);
      assert.equal((await t.call("POST", `/appointments/${LATER_TODAY}/cancel`, { token: tok.patientA, body: {} })).status, 409);
      assert.equal(row(LATER_TODAY).status, "in_consultation");
    });

    it("can close a consultation left open on an earlier day", async () => {
      const res = await status(OPEN_YESTERDAY, { status: "completed" });
      assert.equal(res.status, 200);
      assert.equal(row(OPEN_YESTERDAY).status, "completed");
    });

    it("on completion saves the patient's notification in the same transaction and tells only them (39b)", async () => {
      await status(A_STARTED, { status: "in_consultation" });
      assert.equal(t.repo.notifications.length, 0, "starting notifies nobody");
      await status(A_STARTED, { status: "completed" });
      assert.deepEqual(t.repo.notifications, [
        {
          userId: USER.patientA,
          relatedAppointmentId: A_STARTED,
          type: "completed",
          title: "Appointment completed",
          message: "Your appointment with Anita Rao on Thu, 26 Nov 2026 has been successfully completed.",
        },
      ]);
      const told = t.events.filter((e) => e.type === "notifications.changed");
      assert.deepEqual(told, [{ type: "notifications.changed", userId: USER.patientA }]);
    });

    it("adds the prescription line to the completion message when medicines were saved (48b, Q3)", async () => {
      await status(A_STARTED, { status: "in_consultation" });
      t.repo.prescribed.add(A_STARTED);
      await status(A_STARTED, { status: "completed" });
      assert.equal(
        t.repo.notifications[0]!.message,
        "Your appointment with Anita Rao on Thu, 26 Nov 2026 has been successfully completed. Your prescription is in the app.",
      );
    });

    it("sends no notification for a no-show, or for a walk-in with no login (39b)", async () => {
      await status(A_STARTED, { status: "no_show" });
      addRow("3f000000-0000-4000-8000-000000000008", WALKIN, TODAY, "09:00", "09:30", "in_consultation");
      assert.equal((await status("3f000000-0000-4000-8000-000000000008", { status: "completed" })).status, 200);
      assert.equal(t.repo.notifications.length, 0);
      assert.equal(t.events.filter((e) => e.type === "notifications.changed").length, 0);
    });

    it("leaves the visit in consultation when the notification can't be saved (39b)", async () => {
      await status(A_STARTED, { status: "in_consultation" });
      t.repo.failNext("notification");
      const res = await status(A_STARTED, { status: "completed" });
      assert.equal(res.status, 500);
      assert.equal(row(A_STARTED).status, "in_consultation");
      assert.equal(t.repo.history.length, 1, "only the start's history row");
      assert.equal(t.repo.notifications.length, 0);
    });

    it("rolls everything back when the history row fails", async () => {
      t.repo.failNext("history");
      const res = await status(A_STARTED, { status: "in_consultation" });
      assert.equal(res.status, 500);
      assert.equal(row(A_STARTED).status, "scheduled");
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("lets a doctor filter their list by in_consultation", async () => {
      await status(LATER_TODAY, { status: "in_consultation" });
      const res = await t.call("GET", "/appointments?status=in_consultation", { token: tok.rao });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.data.appointments.map((a: Json) => a.id).sort(), [LATER_TODAY, OPEN_YESTERDAY].sort());
    });

    it("never returns login IDs or phone numbers", async () => {
      await status(A_STARTED, { status: "in_consultation" });
      await status(A_STARTED, { status: "completed" });
      const text = t.bodies.join("");
      for (const secret of [USER.patientA, USER.rao, ...PHONES]) assert.ok(!text.includes(secret), secret);
    });
  });

  describe("GET /mine", () => {
    it("lists only the caller's own appointments, without patient blocks", async () => {
      const res = await t.call("GET", "/appointments/mine", { token: tok.patientA });
      assert.equal(res.status, 200);
      const ids = res.json.data.appointments.map((a: Json) => a.id).sort();
      assert.deepEqual(ids, [A_CANCELLED, A_PAST, A_STARTED, A_UPCOMING].sort());
      assert.ok(res.json.data.appointments.every((a: Json) => a.patient === undefined));
      const scheduled = await t.call("GET", "/appointments/mine?status=scheduled&pageSize=1", { token: tok.patientA });
      assert.equal(scheduled.json.data.appointments.length, 1);
      assert.equal(scheduled.json.data.pagination.total, 2);
    });

    it("never accepts a patient or doctor filter, and is patient-only", async () => {
      for (const q of [`patientId=${PAT_B}`, `doctorId=${DOC_KUMAR}`]) {
        assert.equal((await t.call("GET", `/appointments/mine?${q}`, { token: tok.patientA })).status, 400, q);
      }
      assert.equal((await t.call("GET", "/appointments/mine", { token: tok.reception })).status, 403);
    });

    it("asks a patient without a record to create one first", async () => {
      const res = await t.call("GET", "/appointments/mine", { token: tok.patientNoRecord });
      assert.equal(res.status, 404);
      assert.equal(res.json.error.code, "PATIENT_NOT_FOUND");
    });
  });

  describe("concurrency and locking", () => {
    const slot = { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" };

    it("lets exactly one of two simultaneous bookings for the same slot succeed", async () => {
      const [first, second] = await Promise.all([
        t.call("POST", "/appointments", { token: tok.patientA, body: slot }),
        t.call("POST", "/appointments", { token: tok.reception, body: { ...slot, patientId: PAT_B } }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [201, 409]);
      const active = t.repo.appointments.filter((a) => a.doctorId === DOC_RAO && a.date === TOMORROW && a.startTime === "11:00");
      assert.equal(active.length, 1);
      assert.equal(t.repo.history.length, 1);
      assert.equal(t.events.filter((e) => e.type === "appointment.changed").length, 1);
    });

    it("serialises writes to the same doctor day, but not to other days or doctors", async () => {
      const release = await t.repo.hold(`${DOC_RAO}:${TOMORROW}`);
      let sameDayDone = false;
      const sameDay = bookA(slot).then((res) => {
        sameDayDone = true;
        return res;
      });
      const otherDoctor = await t.call("POST", "/appointments", { token: tok.patientB, body: { ...slot, doctorId: DOC_KUMAR } });
      const otherDay = await bookA({ ...slot, date: "2026-11-28" });
      assert.equal(otherDoctor.status, 201);
      assert.equal(otherDay.status, 201);
      assert.equal(sameDayDone, false, "same doctor-day booking must wait for the lock");
      release();
      assert.equal((await sameDay).status, 201);
    });

    it("locks both days of a two-day reschedule in sorted order", async () => {
      await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: "2026-11-28", startTime: "09:00" } });
      assert.deepEqual(t.repo.locks, [`${DOC_RAO}:2026-11-27`, `${DOC_RAO}:2026-11-28`]);
    });

    it("retries a deadlocked transaction from the start", async () => {
      t.repo.failNext("deadlock");
      const res = await bookA(slot);
      assert.equal(res.status, 201);
      assert.equal(t.repo.stats.rolledBack, 1);
      assert.equal(t.repo.stats.committed, 1);
      assert.equal(t.repo.history.length, 1);
      assert.equal(t.events.filter((e) => e.type === "appointment.changed").length, 1);
    });

    it("gives up after repeated deadlocks without saving or announcing anything", async () => {
      t.repo.failNext("deadlock", 3);
      const res = await bookA(slot);
      assert.equal(res.status, 500);
      assert.equal(t.repo.stats.started, 3);
      assert.equal(t.repo.appointments.length, 5);
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("publishes every event only after the transaction has committed (46a)", async () => {
      await t.close();
      const committedAtPublish: number[] = [];
      t = await startApp({ publish: () => void committedAtPublish.push(t.repo.stats.committed) });
      const res = await bookA(slot);
      assert.equal(res.status, 201);
      assert.ok(committedAtPublish.length >= 2);
      assert.ok(committedAtPublish.every((n) => n === 1), "no event may go out before the commit");
    });

    it("rolls back the booking and announces nothing when the history row fails (46a)", async () => {
      t.repo.failNext("history");
      const res = await bookA(slot);
      assert.equal(res.status, 500);
      assert.equal(t.repo.appointments.length, 5, "the inserted appointment is undone");
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
      assert.equal(t.notified.length, 0);
    });

    it("announces nothing when a reschedule or cancel fails inside the transaction (46a)", async () => {
      t.repo.failNext("setStatus");
      const moved = await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: "2026-11-28", startTime: "09:00" } });
      assert.equal(moved.status, 500);
      t.repo.failNext("setStatus");
      const cancelled = await t.call("POST", `/appointments/${A_UPCOMING}/cancel`, { token: tok.patientA, body: {} });
      assert.equal(cancelled.status, 500);
      assert.equal(row(A_UPCOMING).status, "scheduled");
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });

    it("rolls back and announces nothing when the commit fails", async () => {
      t.repo.failNext("commit");
      const res = await bookA(slot);
      assert.equal(res.status, 500);
      assert.equal(t.repo.stats.started, 1, "a non-deadlock failure is not retried");
      assert.equal(t.repo.appointments.length, 5);
      assert.equal(t.repo.history.length, 0);
      assert.equal(t.events.length, 0);
    });
  });

  describe("post-commit failures", () => {
    async function withErrors<T>(fn: () => Promise<T>) {
      const errors: string[] = [];
      const original = console.error;
      console.error = (msg: string) => void errors.push(String(msg));
      try {
        const result = await fn();
        await new Promise((r) => setImmediate(r));
        return { result, errors };
      } finally {
        console.error = original;
      }
    }

    it("still publishes slots.changed and returns success when appointment.changed fails", async () => {
      await t.close();
      t = await startApp({
        publish: (event) => {
          if (event.type === "appointment.changed") throw new Error("socket gone");
        },
      });
      const { result, errors } = await withErrors(() => bookA({ doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" }));
      assert.equal(result.status, 201);
      assert.deepEqual(t.events.map((e) => e.type), ["slots.changed"]);
      assert.equal(t.notified.length, 1);
      assert.deepEqual(errors, ["Live publish appointment.changed failed: Error"]);
    });

    it("returns success when slots.changed fails", async () => {
      await t.close();
      t = await startApp({
        publish: (event) => {
          if (event.type === "slots.changed") throw new Error("socket gone");
        },
      });
      const { result, errors } = await withErrors(() =>
        t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: "2026-11-28", startTime: "09:00" } }),
      );
      assert.equal(result.status, 201);
      assert.equal(row(A_UPCOMING).status, "rescheduled");
      assert.equal(errors.length, 2); // one per day, each attempted
      assert.equal(t.notified.length, 1);
    });
  });

  describe("notifications and privacy", () => {
    it("keeps the change saved when the notifier fails", async () => {
      await t.close();
      t = await startApp({
        notifier: () => {
          throw new Error("whatsapp down");
        },
      });
      const errors: string[] = [];
      const original = console.error;
      console.error = (msg: string) => void errors.push(String(msg));
      try {
        const res = await bookA({ doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00", reason: REASON });
        assert.equal(res.status, 201);
        await new Promise((r) => setImmediate(r));
      } finally {
        console.error = original;
      }
      assert.equal(t.repo.appointments.length, 6);
      assert.deepEqual(errors, ["Appointment notifier failed: Error"]);
    });

    it("never returns login IDs or phone numbers, and keeps reasons out of history", async () => {
      await bookA({ doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00", reason: REASON });
      await t.call("POST", `/appointments/${A_UPCOMING}/reschedule`, { token: tok.patientA, body: { date: TOMORROW, startTime: "12:00" } });
      await t.call("POST", `/appointments/${B_UPCOMING}/cancel`, { token: tok.admin, body: {} });
      await t.call("GET", "/appointments", { token: tok.admin });
      for (const body of t.bodies) {
        for (const secret of [...Object.values(USER), ...PHONES, "profileId", "bookedBy", "password"]) {
          assert.ok(!body.includes(secret), `response leaked ${secret}`);
        }
      }
      const history = JSON.stringify(t.repo.history);
      assert.ok(!history.includes(REASON));
      assert.ok(!history.includes("Follow"));
      for (const phone of PHONES) assert.ok(!history.includes(phone));
      for (const event of t.events) {
        const wire = JSON.stringify(event);
        for (const phone of PHONES) assert.ok(!wire.includes(phone));
      }
    });
  });
});

describe("visitStatusRefusal (39a, pure)", async () => {
  const { visitStatusRefusal } = await import("../src/modules/appointments/appointments.writer");
  const now = { date: "2026-11-26", minutes: 10 * 60 + 50 };
  const v = (status: AppointmentFake["status"], date = "2026-11-26", startTime = "10:30") => ({ status, date, startTime });

  it("allows only the doctor's three moves", () => {
    assert.equal(visitStatusRefusal(v("scheduled"), "in_consultation", now), null);
    assert.equal(visitStatusRefusal(v("scheduled", "2026-11-26", "12:00"), "in_consultation", now), null, "early start");
    assert.equal(visitStatusRefusal(v("scheduled"), "no_show", now), null);
    assert.equal(visitStatusRefusal(v("scheduled", "2026-11-26", "10:50"), "no_show", now), null, "at the start minute");
    assert.equal(visitStatusRefusal(v("in_consultation"), "completed", now), null);
    assert.equal(visitStatusRefusal(v("in_consultation", "2026-11-20"), "completed", now), null);
  });

  it("refuses everything else", () => {
    for (const st of ["completed", "cancelled", "no_show", "rescheduled", "in_consultation"] as const) {
      assert.notEqual(visitStatusRefusal(v(st), "in_consultation", now), null, st);
      assert.notEqual(visitStatusRefusal(v(st), "no_show", now), null, st);
    }
    for (const st of ["scheduled", "completed", "cancelled", "no_show", "rescheduled"] as const) {
      assert.notEqual(visitStatusRefusal(v(st), "completed", now), null, st);
    }
    assert.notEqual(visitStatusRefusal(v("scheduled", "2026-11-25"), "in_consultation", now), null, "yesterday");
    assert.notEqual(visitStatusRefusal(v("scheduled", "2026-11-27"), "in_consultation", now), null, "tomorrow");
    assert.notEqual(visitStatusRefusal(v("scheduled", "2026-11-26", "10:51"), "no_show", now), null, "before start");
    assert.notEqual(visitStatusRefusal(v("in_consultation", "2026-11-27"), "completed", now), null, "later day");
  });
});
