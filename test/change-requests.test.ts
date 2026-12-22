/* Plan 55b. The visit change-request flow over HTTP with in-memory repositories: doctor request →
admin review and proposal (slot held) → patient answer (accept moves the visit). Also the startup
schema check, live routing, and the hold-aware slot SQL. */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createApp } from "../src/app";
import { missingFromSchema } from "../src/config/schema-check";
import * as schema from "../src/models";
import type { UserRole } from "../src/models/enums";
import type { CommittedChange } from "../src/modules/appointments/appointments.types";
import { createSlotQueries } from "../src/modules/doctors/doctors.repository";
import { createLiveHub, type LiveHub, type LivePublish } from "../src/modules/live/live.hub";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAppointmentsRepository, type AppointmentFake } from "./helpers/fake-appointments-repository";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { fakeChangeRequestReads, fakeDoctorsView } from "./helpers/fake-change-requests-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. Today's cut-off is 11:05. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const TODAY = "2026-11-26";
const TOMORROW = "2026-11-27";

const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  patientB: "b0000000-0000-4000-8000-00000000000b",
  rao: "d0000000-0000-4000-8000-0000000000d1",
  mehta: "d0000000-0000-4000-8000-0000000000d2",
  kumar: "d0000000-0000-4000-8000-0000000000d3",
  sen: "d0000000-0000-4000-8000-0000000000d4",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-0000000000f1",
  admin2: "f0000000-0000-4000-8000-0000000000f2",
} as const;

const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const DOC_RAO = "2a000000-0000-4000-8000-000000000001"; // Cardiology
const DOC_MEHTA = "2b000000-0000-4000-8000-000000000002"; // " cardiology " (trim, case)
const DOC_KUMAR = "2c000000-0000-4000-8000-000000000003"; // Dermatology
const DOC_SEN = "2d000000-0000-4000-8000-000000000004"; // Cardiology, inactive

const VISIT = "3a000000-0000-4000-8000-000000000001"; // A with Rao, tomorrow 10:00
const VISIT_TODAY = "3b000000-0000-4000-8000-000000000002"; // A with Rao, today 12:00
const STARTED = "3c000000-0000-4000-8000-000000000003"; // A with Rao, today 10:30 (started)
const B_VISIT = "3d000000-0000-4000-8000-000000000004"; // B with Mehta, tomorrow 09:00

const REASON = "Family emergency at home";

type Json = Record<string, any>;

function seed(repo: FakeAppointmentsRepository) {
  repo.doctors.set(DOC_RAO, { id: DOC_RAO, profileId: USER.rao, fullName: "Anita Rao", specialization: "Cardiology", isActive: true });
  repo.doctors.set(DOC_MEHTA, { id: DOC_MEHTA, profileId: USER.mehta, fullName: "Dev Mehta", specialization: " cardiology ", isActive: true });
  repo.doctors.set(DOC_KUMAR, { id: DOC_KUMAR, profileId: USER.kumar, fullName: "Bharat Kumar", specialization: "Dermatology", isActive: true });
  repo.doctors.set(DOC_SEN, { id: DOC_SEN, profileId: USER.sen, fullName: "Chitra Sen", specialization: "Cardiology", isActive: false });
  repo.patients.set(PAT_A, { id: PAT_A, profileId: USER.patientA, fullName: "Asha Verma", phone: "+919800000001", dateOfBirth: "1990-06-15" });
  repo.patients.set(PAT_B, { id: PAT_B, profileId: USER.patientB, fullName: "Bina Shah", phone: "+919800000002" });
  repo.admins.push(USER.admin, USER.admin2);
  for (const doctorId of [DOC_RAO, DOC_MEHTA, DOC_KUMAR, DOC_SEN]) {
    for (let day = 1; day <= 6; day++) {
      repo.schedules.push({ doctorId, dayOfWeek: day, startTime: "09:00:00", endTime: "13:00:00", slotDurationMinutes: 30 });
    }
  }
  const add = (appointmentId: string, patientId: string, doctorId: string, date: string, startTime: string, status: AppointmentFake["status"] = "scheduled") => {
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
      reason: "Chest pain",
      bookedBy: USER.reception,
    });
  };
  add(VISIT, PAT_A, DOC_RAO, TOMORROW, "10:00");
  add(VISIT_TODAY, PAT_A, DOC_RAO, TODAY, "12:00");
  add(STARTED, PAT_A, DOC_RAO, TODAY, "10:30");
  add(B_VISIT, PAT_B, DOC_MEHTA, TOMORROW, "09:00");
}

async function startApp() {
  const clock = { now: NOW };
  const repo = new FakeAppointmentsRepository();
  seed(repo);
  const events: LivePublish[] = [];
  const hub: LiveHub = {
    add: () => true,
    remove: () => {},
    publish: (event) => void events.push(event),
    disconnectUser: () => 0,
    countFor: () => 0,
    size: () => 0,
  };
  const moved: CommittedChange[] = [];
  const notifier = { afterCommit: (change: CommittedChange) => void moved.push(change) };
  const now = () => clock.now;
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: now,
      defer: () => {},
    },
    doctors: { repo: fakeDoctorsView(repo), clock: now, timeZone: TZ },
    appointments: { repo, clock: now, timeZone: TZ },
    changeRequests: {
      appointmentsRepo: repo,
      changeRequestsRepo: fakeChangeRequestReads(repo),
      doctorsRepo: fakeDoctorsView(repo),
      clock: now,
      timeZone: TZ,
      notifier,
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
  return { repo, call, events, moved, bodies, clock, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);

describe("change requests API (plan 55b)", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let tok: Record<keyof typeof USER, string>;

  beforeEach(async () => {
    t = await startApp();
    tok = {
      patientA: await sign(USER.patientA, "patient"),
      patientB: await sign(USER.patientB, "patient"),
      rao: await sign(USER.rao, "doctor"),
      mehta: await sign(USER.mehta, "doctor"),
      kumar: await sign(USER.kumar, "doctor"),
      sen: await sign(USER.sen, "doctor"),
      reception: await sign(USER.reception, "receptionist"),
      admin: await sign(USER.admin, "admin"),
      admin2: await sign(USER.admin2, "admin"),
    };
  });
  afterEach(() => t.close());

  const create = (body: Json = {}, token = tok.rao) =>
    t.call("POST", "/change-requests", { token, body: { appointmentId: VISIT, kind: "replace_doctor", reason: REASON, isEmergency: true, ...body } });
  const act = (id: string, action: string, token: string, body: Json = {}) => t.call("POST", `/change-requests/${id}/${action}`, { token, body });
  const propose = (id: string, body: Json = {}, token = tok.admin) => act(id, "propose", token, { doctorId: DOC_MEHTA, date: TOMORROW, startTime: "11:00", ...body });
  const request = (id: string) => t.repo.changeRequests.find((r) => r.id === id)!;
  const visit = (id: string) => t.repo.appointments.find((a) => a.appointmentId === id)!;
  const eventsFor = (id: string) => t.repo.events.filter((e) => e.changeRequestId === id);
  const freeTimes = async (doctorId: string, date = TOMORROW) =>
    ((await t.call("GET", `/doctors/${doctorId}/availability?date=${date}`, { token: tok.patientB })).json.data.slots as Json[]).map((s) => s.startTime);

  async function awaiting() {
    const created = await create();
    assert.equal(created.status, 201);
    const id = created.json.data.request.id as string;
    assert.equal((await propose(id)).status, 200);
    return id;
  }

  describe("roles", () => {
    it("rejects requests without a token, and wrong roles before validation", async () => {
      assert.equal((await t.call("GET", "/change-requests")).status, 401);
      assert.equal((await create({}, tok.patientA)).status, 403);
      assert.equal((await create({}, tok.admin)).status, 403);
      const id = (await create()).json.data.request.id as string;
      assert.equal((await propose(id, {}, tok.rao)).status, 403);
      assert.equal((await propose(id, {}, tok.reception)).status, 403);
      assert.equal((await act(id, "review", tok.patientA)).status, 403);
      assert.equal((await act(id, "withdraw", tok.admin)).status, 403);
      assert.equal((await t.call("GET", "/change-requests", { token: tok.patientA })).status, 403);
    });
  });

  describe("doctor submits", () => {
    it("opens a Pending request with one event, notifies every admin, and tells the patient nothing", async () => {
      const res = await create();
      assert.equal(res.status, 201);
      const id = res.json.data.request.id as string;
      assert.deepEqual(res.json.data.request, { id, status: "pending", appointmentId: VISIT, resultAppointmentId: null });
      assert.equal(eventsFor(id).length, 1);
      assert.equal(eventsFor(id)[0]!.toStatus, "pending");
      const sent = t.repo.notifications.filter((n) => n.relatedChangeRequestId === id);
      assert.deepEqual(sent.map((n) => n.userId).sort(), [USER.admin, USER.admin2]);
      assert.ok(sent.every((n) => n.type === "change_request" && n.title.startsWith("Urgent")));
      assert.ok(sent.every((n) => !n.message.includes(REASON) && !n.title.includes(REASON)));
      const live = t.events.find((e) => e.type === "change_request.changed");
      assert.deepEqual(live, { type: "change_request.changed", requestId: id, doctorProfileId: USER.rao, patientProfileId: null });
      assert.equal(visit(VISIT).status, "scheduled");
    });

    it("refuses a second open request for the same visit, with no extra notifications", async () => {
      await create();
      const before = t.repo.notifications.length;
      const again = await create({ isEmergency: false });
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, "CHANGE_REQUEST_EXISTS");
      assert.equal(t.repo.notifications.length, before);
    });

    it("only for the doctor's own upcoming scheduled visit", async () => {
      assert.equal((await create({}, tok.mehta)).status, 404);
      const started = await create({ appointmentId: STARTED });
      assert.equal(started.status, 409);
      assert.equal(started.json.error.code, "APPOINTMENT_NOT_CHANGEABLE");
    });

    it("validates the body strictly", async () => {
      assert.equal((await create({ reason: "" })).status, 400);
      assert.equal((await create({ suggestedStartTime: "11:00" })).status, 400);
      assert.equal((await create({ status: "approved" })).status, 400);
    });
  });

  describe("visibility", () => {
    it("the patient sees nothing before a proposal; staff see the open request on the visit", async () => {
      const id = (await create()).json.data.request.id as string;
      assert.equal((await t.call("GET", `/change-requests/${id}`, { token: tok.patientA })).status, 404);
      const mine = await t.call("GET", `/appointments/${VISIT}`, { token: tok.patientA });
      assert.equal(mine.json.data.appointment.pendingChange, null);
      const staff = await t.call("GET", `/appointments/${VISIT}`, { token: tok.reception });
      assert.equal(staff.json.data.appointment.pendingChange.status, "pending");
      assert.equal(staff.json.data.appointment.pendingChange.proposed, null);
    });

    it("the admin and the requesting doctor see the reason; another doctor gets 404", async () => {
      const id = (await create()).json.data.request.id as string;
      const admin = await t.call("GET", `/change-requests/${id}`, { token: tok.admin });
      assert.equal(admin.json.data.request.reason, REASON);
      assert.equal(admin.json.data.request.patient.age, 36);
      assert.equal((await t.call("GET", `/change-requests/${id}`, { token: tok.rao })).json.data.request.reason, REASON);
      assert.equal((await t.call("GET", `/change-requests/${id}`, { token: tok.mehta })).status, 404);
      const list = await t.call("GET", "/change-requests", { token: tok.mehta });
      assert.equal(list.json.data.requests.length, 0);
      assert.equal((await t.call("GET", "/change-requests", { token: tok.rao })).json.data.requests.length, 1);
    });
  });

  describe("admin review and options", () => {
    it("review is idempotent for the same admin; a takeover writes one event", async () => {
      const id = (await create()).json.data.request.id as string;
      assert.equal((await act(id, "review", tok.admin)).json.data.request.status, "under_review");
      await act(id, "review", tok.admin);
      assert.equal(eventsFor(id).length, 2);
      await act(id, "review", tok.admin2);
      assert.equal(eventsFor(id).length, 3);
      assert.deepEqual(eventsFor(id)[2]!.details, { takeover: true });
      assert.equal(request(id).reviewerId, USER.admin2);
    });

    it("lists eligible replacements (active, same specialization, trimmed and case-insensitive) with free times", async () => {
      const id = (await create()).json.data.request.id as string;
      const res = await t.call("GET", `/change-requests/${id}/options?date=${TOMORROW}`, { token: tok.admin });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.data.replacements.map((r: Json) => r.doctor.id), [DOC_MEHTA]);
      assert.ok(!res.json.data.original.slots.some((s: Json) => s.startTime === "10:00"));
      assert.ok(!res.json.data.replacements[0].slots.some((s: Json) => s.startTime === "09:00"));
    });
  });

  describe("propose", () => {
    it("refuses ineligible doctors and the visit's own slot", async () => {
      const id = (await create()).json.data.request.id as string;
      assert.equal((await propose(id, { doctorId: DOC_KUMAR })).json.error.code, "REPLACEMENT_NOT_ELIGIBLE");
      assert.equal((await propose(id, { doctorId: DOC_SEN })).json.error.code, "REPLACEMENT_NOT_ELIGIBLE");
      assert.equal((await propose(id, { doctorId: DOC_RAO, startTime: "10:00" })).json.error.code, "SAME_SLOT");
      assert.equal((await propose(id, { startTime: "09:00" })).json.error.code, "SLOT_NOT_AVAILABLE");
      assert.equal(t.repo.notifications.filter((n) => n.type === "confirmation_needed").length, 0);
    });

    it("holds the slot, asks the patient once, and changes nothing on the visit", async () => {
      const id = await awaiting();
      assert.equal(request(id).status, "awaiting_patient_confirmation");
      assert.equal(request(id).reviewerId, USER.admin);
      assert.deepEqual(
        t.repo.notifications.filter((n) => n.type === "confirmation_needed").map((n) => n.userId),
        [USER.patientA],
      );
      assert.equal(visit(VISIT).status, "scheduled");
      assert.equal(visit(VISIT).doctorId, DOC_RAO);
      // Every free-time reader treats the hold as booked.
      assert.ok(!(await freeTimes(DOC_MEHTA)).includes("11:00"));
      const month = await t.call("GET", `/doctors/${DOC_MEHTA}/availability/month?month=2026-11`, { token: tok.patientB });
      const tomorrow = month.json.data.days.find((d: Json) => d.date === TOMORROW);
      assert.equal(tomorrow.freeSlots, 8 - 2); // 8 slots, minus B's 09:00 visit and the 11:00 hold
      const book = await t.call("POST", "/appointments", { token: tok.patientB, body: { doctorId: DOC_MEHTA, date: TOMORROW, startTime: "11:00" } });
      assert.equal(book.status, 409);
      assert.equal(book.json.error.code, "SLOT_NOT_AVAILABLE");
      const options = await t.call("GET", `/change-requests/${id}/options?date=${TOMORROW}`, { token: tok.admin });
      assert.ok(!options.json.data.replacements[0].slots.some((s: Json) => s.startTime === "11:00"));
    });

    it("shows the patient the proposal, never the reason", async () => {
      const id = await awaiting();
      const view = await t.call("GET", `/change-requests/${id}`, { token: tok.patientA });
      assert.equal(view.status, 200);
      assert.deepEqual(view.json.data.request.proposed, { doctorName: "Dev Mehta", specialization: " cardiology ", date: TOMORROW, startTime: "11:00", endTime: "11:30" });
      assert.equal(view.json.data.request.changesDoctor, true);
      assert.ok(!t.bodies.at(-1)!.includes(REASON));
      const appt = await t.call("GET", `/appointments/${VISIT}`, { token: tok.patientA });
      assert.equal(appt.json.data.appointment.pendingChange.proposed.startTime, "11:00");
      assert.ok(!t.bodies.at(-1)!.includes(REASON));
    });

    it("a second proposal while awaiting is refused with no second notification", async () => {
      const id = await awaiting();
      const again = await propose(id, { startTime: "11:30" }, tok.admin2);
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, "CHANGE_REQUEST_NOT_OPEN");
      assert.equal(t.repo.notifications.filter((n) => n.type === "confirmation_needed").length, 1);
    });
  });

  describe("patient accepts", () => {
    it("moves the visit in one transaction: old row rescheduled, new row, history, request approved, event, notifications", async () => {
      const id = await awaiting();
      const res = await act(id, "confirm", tok.patientA);
      assert.equal(res.status, 200);
      const r = request(id);
      assert.equal(r.status, "approved");
      assert.equal(r.confirmationMethod, "in_app");
      assert.equal(r.patientResponseBy, USER.patientA);
      assert.ok(r.proposal);
      assert.equal(visit(VISIT).status, "rescheduled");
      const created = visit(r.resultAppointmentId!);
      assert.equal(created.doctorId, DOC_MEHTA);
      assert.equal(created.startTime, "11:00");
      assert.equal(created.rescheduledFrom, VISIT);
      const history = t.repo.history.at(-1)!;
      assert.equal(history.actionType, "reassign");
      assert.equal(history.performedBy, USER.patientA);
      assert.equal(history.approvedBy, USER.admin);
      assert.equal(history.changeRequestId, id);
      assert.ok(!history.description.includes(REASON));
      const last = eventsFor(id).at(-1)!;
      assert.equal(last.toStatus, "approved");
      assert.equal((last.details as Json).response, "accepted");
      const types = t.repo.notifications.filter((n) => n.relatedChangeRequestId === id && n.type !== "change_request" && n.type !== "confirmation_needed");
      assert.deepEqual(
        types.map((n) => `${n.type}:${n.userId}`).sort(),
        [`change_request_decided:${USER.rao}`, `patient_responded:${USER.admin}`, `patient_responded:${USER.admin2}`, `reassigned:${USER.mehta}`, `reassigned:${USER.patientA}`].sort(),
      );
      assert.equal(t.moved.length, 1);
      assert.equal(t.moved[0]!.action, "reassign");
      // The replacement doctor now has the visit; the slot is booked, not held.
      assert.ok(!(await freeTimes(DOC_MEHTA)).includes("11:00"));
      assert.ok((await freeTimes(DOC_RAO)).includes("10:00"));
      const replacement = await t.call("GET", `/appointments/${created.appointmentId}`, { token: tok.mehta });
      assert.equal(replacement.status, 200);
    });

    it("the front desk records a phone confirmation; a patient may not claim 'phone'", async () => {
      const id = await awaiting();
      assert.equal((await act(id, "confirm", tok.patientA, { method: "phone" })).status, 400);
      assert.equal((await act(id, "confirm", tok.reception)).status, 400);
      const res = await act(id, "confirm", tok.reception, { method: "phone", note: "Called at 11:00" });
      assert.equal(res.status, 200);
      assert.equal(request(id).confirmationMethod, "phone");
      assert.equal(request(id).patientResponseBy, USER.reception);
      assert.equal(t.repo.history.at(-1)!.performedBy, USER.reception);
    });

    it("another patient can't answer someone else's request", async () => {
      const id = await awaiting();
      assert.equal((await act(id, "confirm", tok.patientB)).status, 404);
      assert.equal(request(id).status, "awaiting_patient_confirmation");
    });

    it("accepting a Pending request is refused", async () => {
      const id = (await create()).json.data.request.id as string;
      const res = await act(id, "confirm", tok.reception, { method: "phone" });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "CHANGE_REQUEST_NOT_OPEN");
    });

    it("when the proposed time has passed: 409 PROPOSAL_UNAVAILABLE and nothing changes", async () => {
      const created = await create({ appointmentId: VISIT_TODAY });
      const id = created.json.data.request.id as string;
      assert.equal((await propose(id, { date: TODAY, startTime: "11:30" })).status, 200);
      t.clock.now = new Date("2026-11-26T06:05:00.000Z"); // 11:35 IST
      const fresh = await signAccessToken({ userId: USER.patientA, role: "patient" }, SECRET, 900, t.clock.now);
      const res = await act(id, "confirm", fresh);
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, "PROPOSAL_UNAVAILABLE");
      assert.equal(request(id).status, "awaiting_patient_confirmation");
      assert.equal(visit(VISIT_TODAY).status, "scheduled");
    });
  });

  describe("decline, pull back, reject, withdraw", () => {
    it("decline releases the hold, keeps no response on the row, and logs the answer with a snapshot", async () => {
      const id = await awaiting();
      const res = await act(id, "decline", tok.patientA, { note: "Prefer my own doctor" });
      assert.equal(res.json.data.request.status, "under_review");
      const r = request(id);
      assert.equal(r.proposal, null);
      assert.equal(r.patientResponseAt, null);
      const last = eventsFor(id).at(-1)!;
      assert.deepEqual(last.details, {
        response: "declined",
        method: "in_app",
        proposal: { doctorId: DOC_MEHTA, date: TOMORROW, startTime: "11:00", endTime: "11:30", proposedAt: (last.details as Json).proposal.proposedAt },
      });
      assert.ok((await freeTimes(DOC_MEHTA)).includes("11:00"));
      assert.equal(t.repo.notifications.filter((n) => n.type === "patient_responded").length, 2);
      // A new proposal starts clean.
      assert.equal((await propose(id, { startTime: "11:30" })).status, 200);
    });

    it("pull back notifies the patient and frees the slot", async () => {
      const id = await awaiting();
      assert.equal((await act(id, "pull-back", tok.admin)).status, 200);
      assert.equal(t.repo.notifications.filter((n) => n.type === "proposal_withdrawn" && n.userId === USER.patientA).length, 1);
      assert.ok((await freeTimes(DOC_MEHTA)).includes("11:00"));
      assert.equal((await act(id, "pull-back", tok.admin)).status, 409);
    });

    it("reject needs a note, and tells the doctor (and the patient when a proposal was sent)", async () => {
      const id = await awaiting();
      assert.equal((await act(id, "reject", tok.admin)).status, 400);
      assert.equal((await act(id, "reject", tok.admin, { note: "No cover available" })).status, 200);
      assert.equal(request(id).status, "rejected");
      assert.equal(request(id).proposal, null);
      const types = t.repo.notifications.filter((n) => n.relatedChangeRequestId === id).map((n) => `${n.type}:${n.userId}`);
      assert.ok(types.includes(`change_request_decided:${USER.rao}`));
      assert.ok(types.includes(`proposal_withdrawn:${USER.patientA}`));
      assert.equal((await act(id, "confirm", tok.patientA)).json.error.code, "CHANGE_REQUEST_NOT_OPEN");
      assert.equal((await t.call("GET", `/change-requests/${id}`, { token: tok.patientA })).status, 404); // no longer shown to the patient
    });

    it("the doctor may withdraw only before a proposal", async () => {
      const id = await awaiting();
      assert.equal((await act(id, "withdraw", tok.rao)).status, 409);
      await act(id, "pull-back", tok.admin);
      assert.equal((await act(id, "withdraw", tok.mehta)).status, 404);
      assert.equal((await act(id, "withdraw", tok.rao)).json.data.request.status, "withdrawn");
    });

    it("the patient cancelling the visit withdraws the request and releases the hold in the same transaction", async () => {
      const id = await awaiting();
      assert.equal((await t.call("POST", `/appointments/${VISIT}/cancel`, { token: tok.patientA, body: {} })).status, 200);
      assert.equal(request(id).status, "withdrawn");
      assert.equal(request(id).proposal, null);
      assert.equal(eventsFor(id).at(-1)!.note, "appointment_changed");
      assert.ok((await freeTimes(DOC_MEHTA)).includes("11:00"));
      assert.ok(t.events.some((e) => e.type === "change_request.changed" && e.requestId === id));
      assert.ok(t.events.some((e) => e.type === "slots.changed" && e.doctorId === DOC_MEHTA && e.date === TOMORROW));
    });
  });

  describe("concurrency", () => {
    it("two admins proposing at once: one wins, one hold, one patient notification", async () => {
      const id = (await create()).json.data.request.id as string;
      const results = await Promise.all([propose(id, { startTime: "11:00" }, tok.admin), propose(id, { startTime: "11:30" }, tok.admin2)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal(t.repo.notifications.filter((n) => n.type === "confirmation_needed").length, 1);
      assert.equal(t.repo.changeRequests.filter((r) => r.status === "awaiting_patient_confirmation").length, 1);
    });

    it("a booking and a proposal for the same slot: exactly one gets it", async () => {
      const id = (await create()).json.data.request.id as string;
      const [proposal, booking] = await Promise.all([
        propose(id),
        t.call("POST", "/appointments", { token: tok.patientB, body: { doctorId: DOC_MEHTA, date: TOMORROW, startTime: "11:00" } }),
      ]);
      assert.equal([proposal.status === 200, booking.status === 201].filter(Boolean).length, 1);
      assert.ok([proposal.status, booking.status].includes(409));
      const held = request(id).status === "awaiting_patient_confirmation" ? 1 : 0;
      const booked = t.repo.appointments.filter((a) => a.doctorId === DOC_MEHTA && a.date === TOMORROW && a.startTime === "11:00" && a.status === "scheduled").length;
      assert.equal(held + booked, 1);
    });

    it("accept racing pull-back: exactly one wins and history is written at most once", async () => {
      const id = await awaiting();
      const results = await Promise.all([act(id, "confirm", tok.patientA), act(id, "pull-back", tok.admin)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      const histories = t.repo.history.filter((h) => h.changeRequestId === id).length;
      assert.equal(histories, request(id).status === "approved" ? 1 : 0);
    });

    it("a deadlock retry re-runs from scratch and writes one set of rows", async () => {
      const id = await awaiting();
      t.repo.failNext("deadlock");
      assert.equal((await act(id, "confirm", tok.patientA)).status, 200);
      assert.equal(t.repo.history.filter((h) => h.changeRequestId === id).length, 1);
      assert.equal(eventsFor(id).filter((e) => e.toStatus === "approved").length, 1);
      assert.equal(t.repo.notifications.filter((n) => n.type === "patient_responded").length, 2);
    });
  });

  describe("rollback", () => {
    for (const point of ["insert", "history", "request", "event", "notification", "commit"] as const) {
      it(`a failure at "${point}" during accept leaves nothing half-written`, async () => {
        const id = await awaiting();
        const snapshot = JSON.stringify({ a: t.repo.appointments, h: t.repo.history, n: t.repo.notifications, e: t.repo.events, r: t.repo.changeRequests });
        t.repo.failNext(point);
        const res = await act(id, "confirm", tok.patientA);
        assert.equal(res.status, 500);
        assert.equal(JSON.stringify({ a: t.repo.appointments, h: t.repo.history, n: t.repo.notifications, e: t.repo.events, r: t.repo.changeRequests }), snapshot);
        assert.equal(t.moved.length, 0);
      });
    }

    it("a failure while proposing leaves no hold and no notification", async () => {
      const id = (await create()).json.data.request.id as string;
      t.repo.failNext("notification");
      assert.equal((await propose(id)).status, 500);
      assert.equal(request(id).status, "pending");
      assert.equal(request(id).proposal, null);
      assert.equal(t.repo.notifications.filter((n) => n.type === "confirmation_needed").length, 0);
      assert.ok((await freeTimes(DOC_MEHTA)).includes("11:00"));
    });
  });

  it("never puts names, phone numbers or the reason in live events", async () => {
    const id = await awaiting();
    await act(id, "confirm", tok.patientA);
    const wire = JSON.stringify(t.events);
    for (const secret of [REASON, "Asha", "Anita", "Dev Mehta", "+9198"]) assert.ok(!wire.includes(secret), secret);
  });
});

describe("change_request.changed live routing", () => {
  it("reaches admins, the requesting doctor and (only when set) the patient; the wire carries the ID only", () => {
    const hub = createLiveHub();
    const received = new Map<string, string[]>();
    const client = (userId: string, role: UserRole) => {
      received.set(userId, []);
      hub.add({ readyState: 1, send: (data) => received.get(userId)!.push(data) }, { userId, role });
    };
    client("admin", "admin");
    client("desk", "receptionist");
    client("doc", "doctor");
    client("other-doc", "doctor");
    client("pat", "patient");
    hub.publish({ type: "change_request.changed", requestId: "r1", doctorProfileId: "doc", patientProfileId: null });
    assert.deepEqual([...received.entries()].filter(([, v]) => v.length).map(([k]) => k).sort(), ["admin", "doc"]);
    hub.publish({ type: "change_request.changed", requestId: "r1", doctorProfileId: "doc", patientProfileId: "pat" });
    assert.equal(received.get("pat")!.length, 1);
    assert.deepEqual(JSON.parse(received.get("pat")![0]!), { type: "change_request.changed", requestId: "r1" });
    assert.equal(received.get("desk")!.length, 0);
    assert.equal(received.get("other-doc")!.length, 0);
  });
});

describe("startup schema check", () => {
  const ready = { requestsTable: true, eventsTable: true, reassignValue: true, openIndex: true, holdIndex: true, accountColumns: true, securityEventsTable: true };
  it("passes when migrations 010 and 012 are present", () => assert.deepEqual(missingFromSchema(ready), []));
  it("names everything that is missing", () => {
    assert.deepEqual(missingFromSchema({ ...ready, requestsTable: false, holdIndex: false }), [
      "table appointment_change_requests",
      "index change_request_slot_hold",
    ]);
    assert.equal(missingFromSchema({ requestsTable: false, eventsTable: false, reassignValue: false, openIndex: false, holdIndex: false, accountColumns: false, securityEventsTable: false }).length, 7);
  });
});

describe("hold-aware slot SQL (Drizzle, no database)", () => {
  function capture() {
    const statements: string[] = [];
    const pool = new Pool({ host: "127.0.0.1", port: 1 });
    const fakeQuery = async (config: string | { text: string }) => {
      statements.push(typeof config === "string" ? config : config.text);
      return { rows: [], rowCount: 0, fields: [], command: "SELECT" };
    };
    Object.assign(pool, { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) });
    return { slots: createSlotQueries(drizzle(pool, { schema }) as never), statements };
  }

  it("listBooked unions active appointments with Awaiting holds, and can ignore one request or appointment", async () => {
    const { slots, statements } = capture();
    await slots.listBooked("d", TOMORROW, { ignoreRequestId: "r", ignoreAppointmentId: "a" });
    const text = statements.join("\n");
    assert.match(text, /union all/i);
    assert.match(text, /"appointment_change_requests"/);
    assert.match(text, /"proposed_doctor_id"/);
    assert.match(text, /"appointments"\."id" <>/);
    assert.match(text, /"appointment_change_requests"\."id" <>/);
  });
});
