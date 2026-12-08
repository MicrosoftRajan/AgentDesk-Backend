/* Favourite doctors API (plan 54): patients only, the patient always from the token, idempotent add
and remove with no duplicates, active doctors only, a live event to the owner only, and no history. */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { createLiveHub, type LiveHub, type LivePublish, type LiveSocket } from "../src/modules/live/live.hub";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeFavouritesRepository } from "./helpers/fake-favourites-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date("2026-12-07T05:20:00.000Z");

const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  patientB: "b0000000-0000-4000-8000-00000000000b",
  noProfile: "c0000000-0000-4000-8000-00000000000c",
  doctor: "d0000000-0000-4000-8000-0000000000d1",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
} as const;
const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const RAO = "2a000000-0000-4000-8000-000000000001"; // active
const KUMAR = "2b000000-0000-4000-8000-000000000002"; // active
const IYER = "2c000000-0000-4000-8000-000000000003"; // inactive
const MISSING = "9e000000-0000-4000-8000-0000000fffff";

type Json = Record<string, any>;

async function startApp() {
  const repo = new FakeFavouritesRepository();
  repo.patients.set(USER.patientA, PAT_A);
  repo.patients.set(USER.patientB, PAT_B);
  repo.doctors.set(RAO, true).set(KUMAR, true).set(IYER, false);
  const events: LivePublish[] = [];
  const hub: LiveHub = { add: () => true, remove: () => {}, publish: (e) => void events.push(e), disconnectUser: () => 0, countFor: () => 0, size: () => 0 };
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    favourites: { repo },
    live: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/patients/me/favourite-doctors`;
  async function call(method: string, path: string, token?: string) {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(base + path, { method, headers });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json, text };
  }
  return { repo, events, call, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);

describe("favourite doctors API (plan 54)", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let tok: Record<keyof typeof USER, string>;
  beforeEach(async () => {
    t = await startApp();
    tok = {
      patientA: await sign(USER.patientA, "patient"),
      patientB: await sign(USER.patientB, "patient"),
      noProfile: await sign(USER.noProfile, "patient"),
      doctor: await sign(USER.doctor, "doctor"),
      reception: await sign(USER.reception, "receptionist"),
      admin: await sign(USER.admin, "admin"),
    };
  });
  afterEach(() => t.close());

  it("needs a token on every route (401)", async () => {
    for (const [method, path] of [["GET", ""], ["POST", `/${RAO}`], ["DELETE", `/${RAO}`]] as const) {
      assert.equal((await t.call(method, path)).status, 401, `${method} ${path}`);
    }
  });

  it("is for patients only (403 for doctor, receptionist and admin)", async () => {
    for (const role of ["doctor", "reception", "admin"] as const) {
      for (const [method, path] of [["GET", ""], ["POST", `/${RAO}`], ["DELETE", `/${RAO}`]] as const) {
        assert.equal((await t.call(method, path, tok[role])).status, 403, `${role} ${method}`);
      }
    }
    assert.equal(t.repo.rows.length, 0);
  });

  it("starts empty, adds, lists and removes", async () => {
    const empty = await t.call("GET", "", tok.patientA);
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.json.data, { doctorIds: [] });
    assert.equal((await t.call("POST", `/${RAO}`, tok.patientA)).status, 204);
    assert.equal((await t.call("POST", `/${KUMAR}`, tok.patientA)).status, 204);
    assert.deepEqual((await t.call("GET", "", tok.patientA)).json.data.doctorIds, [RAO, KUMAR]);
    assert.equal((await t.call("DELETE", `/${RAO}`, tok.patientA)).status, 204);
    assert.deepEqual((await t.call("GET", "", tok.patientA)).json.data.doctorIds, [KUMAR]);
  });

  it("adding twice keeps one row; removing twice is fine (both idempotent)", async () => {
    await t.call("POST", `/${RAO}`, tok.patientA);
    assert.equal((await t.call("POST", `/${RAO}`, tok.patientA)).status, 204);
    assert.equal(t.repo.rows.filter((r) => r.patientId === PAT_A && r.doctorId === RAO).length, 1);
    await t.call("DELETE", `/${RAO}`, tok.patientA);
    assert.equal((await t.call("DELETE", `/${RAO}`, tok.patientA)).status, 204);
    assert.equal(t.repo.rows.length, 0);
  });

  it("keeps each patient's favourites separate; the patient comes only from the token", async () => {
    await t.call("POST", `/${RAO}`, tok.patientA);
    assert.deepEqual((await t.call("GET", "", tok.patientB)).json.data.doctorIds, []);
    // B removing RAO touches only B's (non-existent) row, never A's.
    await t.call("DELETE", `/${RAO}`, tok.patientB);
    assert.deepEqual((await t.call("GET", "", tok.patientA)).json.data.doctorIds, [RAO]);
    // No way to name a patient: any query key is rejected.
    const sneaky = await t.call("GET", `?patientId=${PAT_B}`, tok.patientA);
    assert.equal(sneaky.status, 400);
  });

  it("refuses unknown or inactive doctors (404) and malformed IDs (400)", async () => {
    for (const id of [IYER, MISSING]) {
      const res = await t.call("POST", `/${id}`, tok.patientA);
      assert.equal(res.status, 404, id);
      assert.equal(res.json.error.code, "DOCTOR_NOT_FOUND");
    }
    assert.equal((await t.call("POST", "/not-a-uuid", tok.patientA)).status, 400);
    assert.equal((await t.call("DELETE", "/not-a-uuid", tok.patientA)).status, 400);
    assert.equal(t.repo.rows.length, 0);
  });

  it("hides a favourite whose doctor was made inactive", async () => {
    await t.call("POST", `/${RAO}`, tok.patientA);
    t.repo.doctors.set(RAO, false);
    assert.deepEqual((await t.call("GET", "", tok.patientA)).json.data.doctorIds, []);
  });

  it("answers 404 PATIENT_NOT_FOUND for a patient login without a patient profile", async () => {
    const res = await t.call("GET", "", tok.noProfile);
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, "PATIENT_NOT_FOUND");
  });

  it("publishes favourites.changed to the owner only when something changed", async () => {
    await t.call("POST", `/${RAO}`, tok.patientA);
    await t.call("POST", `/${RAO}`, tok.patientA); // no change
    await t.call("DELETE", `/${RAO}`, tok.patientA);
    await t.call("DELETE", `/${RAO}`, tok.patientA); // no change
    assert.deepEqual(t.events, [
      { type: "favourites.changed", patientProfileId: USER.patientA },
      { type: "favourites.changed", patientProfileId: USER.patientA },
    ]);
  });
});

describe("live hub: favourites.changed", () => {
  it("reaches only that patient's sockets and carries no IDs", () => {
    const hub = createLiveHub();
    const got = new Map<string, string[]>();
    const socket = (name: string): LiveSocket => ({ readyState: 1, send: (d) => void (got.get(name) ?? got.set(name, []).get(name)!).push(d) });
    hub.add(socket("a"), { userId: USER.patientA, role: "patient" });
    hub.add(socket("b"), { userId: USER.patientB, role: "patient" });
    hub.add(socket("desk"), { userId: USER.reception, role: "receptionist" });
    hub.publish({ type: "favourites.changed", patientProfileId: USER.patientA });
    assert.deepEqual(got.get("a"), [JSON.stringify({ type: "favourites.changed" })]);
    assert.equal(got.get("b"), undefined);
    assert.equal(got.get("desk"), undefined);
  });
});
