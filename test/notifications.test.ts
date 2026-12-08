/* Notifications API (plan 39b): own notifications only, unread count, mark read, mark all read. */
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
import { createDrizzleNotificationsRepository } from "../src/modules/notifications/notifications.repository";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeNotificationsRepository } from "./helpers/fake-notifications-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date("2026-11-26T05:20:00.000Z");
const ASHA = "a0000000-0000-4000-8000-00000000000a";
const BINA = "b0000000-0000-4000-8000-00000000000b";
const RAO = "d0000000-0000-4000-8000-0000000000d1";
const n = (i: number) => `5e000000-0000-4000-8000-00000000000${i}`;
const APPT = "3a000000-0000-4000-8000-000000000001";
type Json = Record<string, any>;

async function startApp() {
  const repo = new FakeNotificationsRepository();
  const add = (i: number, userId: string, isRead: boolean, minute: number) =>
    repo.rows.push({ id: n(i), userId, type: "completed", title: "Appointment completed", message: `Message ${i}`, isRead, createdAt: `2026-11-26T05:${String(minute).padStart(2, "0")}:00.000Z`, appointmentId: APPT });
  add(1, ASHA, false, 10);
  add(2, ASHA, true, 5);
  add(3, ASHA, false, 15);
  add(4, BINA, false, 12);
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
    notifications: { repo },
    live: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/notifications`;
  const bodies: string[] = [];
  async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await r.text();
    bodies.push(text);
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json };
  }
  return { repo, events, call, bodies, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const sign = (userId: string, role: UserRole, at = NOW) => signAccessToken({ userId, role }, SECRET, 900, at);

describe("notifications API (39b)", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let asha: string;
  beforeEach(async () => {
    t = await startApp();
    asha = await sign(ASHA, "patient");
  });
  afterEach(() => t.close());

  it("rejects every route without a valid token", async () => {
    const expired = await sign(ASHA, "patient", new Date(NOW.getTime() - 3_600_000));
    for (const [method, path, body] of [["GET", "", undefined], ["PATCH", `/${n(1)}/read`, {}], ["POST", "/read-all", {}]] as const) {
      for (const token of [undefined, "not.a.jwt", expired]) {
        const res = await t.call(method, path, { token, body });
        assert.equal(res.status, 401, `${method} ${path}`);
      }
    }
    assert.ok(t.repo.rows.every((r) => r.id !== n(1) || !r.isRead));
  });

  it("lists only the caller's own notifications, newest first, with the unread count", async () => {
    const res = await t.call("GET", "", { token: asha });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data.notifications.map((x: Json) => x.id), [n(3), n(1), n(2)]);
    assert.equal(res.json.data.unreadCount, 2);
    assert.deepEqual(res.json.data.pagination, { page: 1, pageSize: 20, total: 3, totalPages: 1 });
    assert.deepEqual(Object.keys(res.json.data.notifications[0]).sort(), ["appointmentId", "createdAt", "id", "isRead", "message", "title", "type"]);
  });

  it("filters unread and pages", async () => {
    const unread = await t.call("GET", "?unread=true&pageSize=1", { token: asha });
    assert.deepEqual(unread.json.data.notifications.map((x: Json) => x.id), [n(3)]);
    assert.deepEqual(unread.json.data.pagination, { page: 1, pageSize: 1, total: 2, totalPages: 2 });
  });

  it("works for every role, each seeing only their own (a doctor sees none here)", async () => {
    for (const role of ["admin", "receptionist", "doctor"] as const) {
      const res = await t.call("GET", "", { token: await sign(RAO, role) });
      assert.equal(res.status, 200, role);
      assert.equal(res.json.data.notifications.length, 0);
    }
  });

  it("rejects bad input", async () => {
    for (const q of ["?unread=yes", "?userId=" + BINA, "?page=0", "?pageSize=101"]) assert.equal((await t.call("GET", q, { token: asha })).status, 400, q);
    assert.equal((await t.call("PATCH", "/not-a-uuid/read", { token: asha, body: {} })).status, 400);
    assert.equal((await t.call("PATCH", `/${n(1)}/read`, { token: asha, body: { isRead: false } })).status, 400);
    assert.equal((await t.call("POST", "/read-all", { token: asha, body: { userId: BINA } })).status, 400);
  });

  it("marks one of your own read and tells your other screens", async () => {
    const res = await t.call("PATCH", `/${n(1)}/read`, { token: asha, body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.notification.isRead, true);
    assert.deepEqual(t.events, [{ type: "notifications.changed", userId: ASHA }]);
    assert.equal((await t.call("GET", "", { token: asha })).json.data.unreadCount, 1);
  });

  it("treats someone else's notification as not found, and changes nothing", async () => {
    const res = await t.call("PATCH", `/${n(4)}/read`, { token: asha, body: {} });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, "NOTIFICATION_NOT_FOUND");
    assert.equal(t.repo.rows.find((r) => r.id === n(4))!.isRead, false);
    assert.equal(t.events.length, 0);
  });

  it("marks all your own read, leaves others alone, and announces only when something changed", async () => {
    const res = await t.call("POST", "/read-all", { token: asha, body: {} });
    assert.deepEqual(res.json.data, { updated: 2 });
    assert.equal(t.repo.rows.find((r) => r.id === n(4))!.isRead, false);
    const again = await t.call("POST", "/read-all", { token: asha, body: {} });
    assert.deepEqual(again.json.data, { updated: 0 });
    assert.equal(t.events.length, 1);
  });

  it("never returns login IDs", async () => {
    await t.call("GET", "", { token: asha });
    await t.call("PATCH", `/${n(1)}/read`, { token: asha, body: {} });
    for (const id of [ASHA, BINA]) assert.ok(!t.bodies.join("").includes(id));
  });
});

describe("Drizzle notifications repository SQL (39b)", () => {
  function capture() {
    const statements: { text: string; values: unknown[] }[] = [];
    const pool = new Pool({ host: "127.0.0.1", port: 1 });
    const fakeQuery = async (config: { text: string }, values: unknown[] = []) => {
      statements.push({ text: config.text, values });
      return { rows: [], rowCount: 0, fields: [], command: "SELECT" };
    };
    Object.assign(pool, { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) });
    return { repo: createDrizzleNotificationsRepository(drizzle(pool, { schema }) as never), statements };
  }

  it("limits every statement to the caller's user_id", async () => {
    const { repo, statements } = capture();
    await repo.list(ASHA, { unreadOnly: false, limit: 20, offset: 0 });
    await repo.markRead(ASHA, n(1));
    await repo.markAllRead(ASHA);
    assert.equal(statements.length, 5);
    for (const s of statements) {
      assert.match(s.text.toLowerCase(), /"notifications"\."user_id" = \$\d+/, s.text);
      assert.ok(s.values.includes(ASHA));
    }
    const update = statements.find((s) => s.text.startsWith("update") && s.values.includes(n(1)))!;
    assert.match(update.text, /set "is_read" = \$1/);
  });
});
