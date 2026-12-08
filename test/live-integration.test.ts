/* Plan 46a. The whole real-time path in one process: REST request → auth → role → validation →
appointment transaction (fake repository) → commit → live hub → real WebSocket clients.

It proves that events go out only after a successful write, reach only the people allowed to see
them, carry IDs only, and that a role change closes the person's open sockets. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { createLiveHub, type LiveHub } from "../src/modules/live/live.hub";
import { attachLiveServer, CLOSE, LIVE_PATH } from "../src/modules/live/live.server";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAppointmentsRepository } from "./helpers/fake-appointments-repository";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeStaffRepository } from "./helpers/fake-staff-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TOMORROW = "2026-11-27";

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
const DOC_RAO = "2a000000-0000-4000-8000-000000000001";
const DOC_KUMAR = "2b000000-0000-4000-8000-000000000002";

type Json = Record<string, any>;
type Who = keyof typeof USER;
const ROLE: Record<Who, UserRole> = {
  patientA: "patient",
  patientB: "patient",
  rao: "doctor",
  kumar: "doctor",
  reception: "receptionist",
  admin: "admin",
};

function seed(repo: FakeAppointmentsRepository) {
  repo.doctors.set(DOC_RAO, { id: DOC_RAO, profileId: USER.rao, fullName: "Anita Rao", specialization: "Cardiology", isActive: true });
  repo.doctors.set(DOC_KUMAR, { id: DOC_KUMAR, profileId: USER.kumar, fullName: "Bharat Kumar", specialization: "Dermatology", isActive: true });
  repo.patients.set(PAT_A, { id: PAT_A, profileId: USER.patientA, fullName: "Asha Verma", phone: "+919800000001" });
  repo.patients.set(PAT_B, { id: PAT_B, profileId: USER.patientB, fullName: "Bina Shah", phone: "+919800000002" });
  for (const doctorId of [DOC_RAO, DOC_KUMAR]) {
    for (let day = 1; day <= 6; day++) {
      repo.schedules.push({ doctorId, dayOfWeek: day, startTime: "09:00:00", endTime: "13:00:00", slotDurationMinutes: 30 });
    }
  }
}

/* A WebSocket client that records events (after "ready") and its close code. */
async function liveClient(url: string, token: string) {
  const ws = new WebSocket(url);
  const events: Json[] = [];
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as Json;
    if (msg.type === "ready") ready();
    else events.push(msg);
  });
  ws.on("error", () => {});
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "auth", token }));
  await isReady;
  return { ws, events, closed };
}

const settle = () => new Promise((r) => setTimeout(r, 80));

describe("live integration: REST write → commit → authorised sockets (46a)", () => {
  let server: Server;
  let closeLive: () => Promise<void>;
  let hub: LiveHub;
  let repo: FakeAppointmentsRepository;
  let base: string;
  let clients: Record<Who, Awaited<ReturnType<typeof liveClient>>>;
  const tokens = {} as Record<Who, string>;

  beforeEach(async () => {
    repo = new FakeAppointmentsRepository();
    seed(repo);
    const staffRepo = new FakeStaffRepository();
    staffRepo.add(USER.admin, "admin", { fullName: "Asha Admin" });
    staffRepo.add(USER.reception, "receptionist", { fullName: "Ravi Reception" });
    hub = createLiveHub();
    const app = createApp({
      auth: {
        repo: new FakeAuthRepository(),
        email: { send: async () => {} },
        settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
        clock: () => NOW,
        defer: () => {},
      },
      appointments: { repo, clock: () => NOW, timeZone: "Asia/Kolkata" },
      staff: {
        repo: staffRepo,
        email: { send: async () => {} },
        links: { frontendUrl: undefined, appScheme: "agentdesk" },
        clock: () => NOW,
        defer: () => {},
      },
      live: { hub },
    });
    server = createServer(app);
    closeLive = attachLiveServer(server, { hub, jwtSecret: SECRET, clock: () => NOW }).close;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}/api/v1`;
    const url = `ws://127.0.0.1:${port}${LIVE_PATH}`;
    for (const who of Object.keys(USER) as Who[]) tokens[who] = await signAccessToken({ userId: USER[who], role: ROLE[who] }, SECRET, 900, NOW);
    clients = {} as typeof clients;
    for (const who of Object.keys(USER) as Who[]) clients[who] = await liveClient(url, tokens[who]);
  });

  afterEach(async () => {
    for (const c of Object.values(clients)) c.ws.terminate();
    await closeLive();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function call(who: Who, method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${tokens[who]}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  }

  const changed = (who: Who) => clients[who].events.filter((e) => e.type === "appointment.changed").map((e) => e.appointmentId);
  const slots = (who: Who) => clients[who].events.filter((e) => e.type === "slots.changed");
  const clear = () => Object.values(clients).forEach((c) => c.events.splice(0));

  it("a patient booking reaches the front desk, the assigned doctor and that patient only", async () => {
    const res = await call("patientA", "POST", "/appointments", { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" });
    assert.equal(res.status, 201);
    const id = res.json.data.appointment.id as string;
    await settle();

    for (const who of ["patientA", "rao", "reception", "admin"] as const) assert.deepEqual(changed(who), [id], `${who} must hear it`);
    for (const who of ["patientB", "kumar"] as const) assert.deepEqual(changed(who), [], `${who} must not hear it`);
    // Free times changed for everyone; the event carries the doctor row and date only.
    for (const who of Object.keys(USER) as Who[]) assert.deepEqual(slots(who), [{ type: "slots.changed", doctorId: DOC_RAO, date: TOMORROW }]);
    // IDs only on the wire: no names, phones, profile IDs or routing fields.
    const wire = JSON.stringify(Object.values(clients).flatMap((c) => c.events));
    for (const secret of ["Asha", "Anita", "+9198", USER.patientA, USER.rao, "doctorProfileId", "patientProfileId"]) {
      assert.ok(!wire.includes(secret), `wire must not contain ${secret}`);
    }
  });

  it("a receptionist booking for a patient reaches that patient's dashboard", async () => {
    const res = await call("reception", "POST", "/appointments", { patientId: PAT_B, doctorId: DOC_KUMAR, date: TOMORROW, startTime: "09:30" });
    assert.equal(res.status, 201);
    await settle();
    assert.equal(changed("patientB").length, 1);
    assert.equal(changed("kumar").length, 1);
    assert.deepEqual(changed("patientA"), []);
    assert.deepEqual(changed("rao"), []);
  });

  it("reschedule announces the old and new visit; cancel announces the visit; the other patient hears neither", async () => {
    const booked = await call("patientA", "POST", "/appointments", { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" });
    const oldId = booked.json.data.appointment.id as string;
    await settle();
    clear();

    const moved = await call("reception", "POST", `/appointments/${oldId}/reschedule`, { date: TOMORROW, startTime: "12:00" });
    assert.equal(moved.status, 201);
    const newId = moved.json.data.appointment.id as string;
    await settle();
    for (const who of ["patientA", "rao", "reception", "admin"] as const) assert.deepEqual(new Set(changed(who)), new Set([oldId, newId]));
    assert.deepEqual(changed("patientB"), []);
    assert.deepEqual(changed("kumar"), []);
    clear();

    const cancelled = await call("patientA", "POST", `/appointments/${newId}/cancel`, {});
    assert.equal(cancelled.status, 200);
    await settle();
    for (const who of ["patientA", "rao", "reception", "admin"] as const) assert.deepEqual(changed(who), [newId]);
    assert.deepEqual(changed("patientB"), []);
  });

  it("a refused write announces nothing", async () => {
    // Patient B may not cancel patient A's visit, and a taken slot is refused.
    const booked = await call("patientA", "POST", "/appointments", { doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" });
    await settle();
    clear();
    const foreign = await call("patientB", "POST", `/appointments/${booked.json.data.appointment.id}/cancel`, {});
    assert.equal(foreign.status, 404);
    const taken = await call("reception", "POST", "/appointments", { patientId: PAT_B, doctorId: DOC_RAO, date: TOMORROW, startTime: "11:00" });
    assert.equal(taken.status, 409);
    await settle();
    assert.equal(Object.values(clients).reduce((n, c) => n + c.events.length, 0), 0);
  });

  it("a role change closes that person's sockets with 4401 so they reconnect with the new role", async () => {
    const res = await call("admin", "PATCH", `/staff/${USER.reception}/role`, { role: "admin" });
    assert.equal(res.status, 200);
    assert.equal(await clients.reception.closed, CLOSE.invalidToken);
    assert.equal(hub.countFor(USER.reception), 0);
    assert.equal(hub.countFor(USER.admin), 1, "other people stay connected");
  });

  it("a refused role change leaves the sockets open", async () => {
    const res = await call("admin", "PATCH", `/staff/${USER.admin}/role`, { role: "receptionist" });
    assert.equal(res.status, 409);
    await settle();
    assert.equal(hub.countFor(USER.admin), 1);
  });
});

describe("live hub: disconnectUser (46a)", () => {
  it("closes only that user's open sockets with 4401, stops routing to them, and never throws", () => {
    const hub = createLiveHub();
    const closes: number[] = [];
    const mine1 = { readyState: 1, send: () => {}, close: (code: number) => void closes.push(code) };
    const mine2 = { readyState: 1, send: () => {}, close: () => { throw new Error("already gone"); } };
    const received: string[] = [];
    const other = { readyState: 1, send: (d: string) => void received.push(d), close: () => assert.fail("must not close") };
    hub.add(mine1, { userId: USER.reception, role: "receptionist" });
    hub.add(mine2, { userId: USER.reception, role: "receptionist" });
    hub.add(other, { userId: USER.admin, role: "admin" });

    assert.equal(hub.disconnectUser(USER.reception), 1);
    assert.deepEqual(closes, [4401]);
    assert.equal(hub.countFor(USER.reception), 0);
    assert.equal(hub.size(), 1);
    hub.publish({ type: "slots.changed", doctorId: DOC_RAO, date: TOMORROW });
    assert.equal(received.length, 1);
    assert.equal(hub.disconnectUser("nobody"), 0);
  });
});
