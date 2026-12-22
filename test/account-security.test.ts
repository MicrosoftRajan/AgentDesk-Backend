/* Plan 82: disabling a staff account, instant sign-out, invitations and common passwords (findings F5,
F6, F12). Loopback only, fakes only, made-up people. The same rules run on real PostgreSQL in
test/pg/account-security.pg.test.ts. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { createLiveHub } from "../src/modules/live/live.hub";
import { attachLiveServer, LIVE_PATH } from "../src/modules/live/live.server";
import { INVITE_PENDING_HASH, INVITE_TOKEN_TTL_MS } from "../src/modules/staff/staff.types";
import type { EmailMessage } from "../src/services/email.service";
import { signAccessToken } from "../src/utils/jwt";
import { hashPassword } from "../src/utils/password";
import { generateToken } from "../src/utils/token";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeStaffRepository } from "./helpers/fake-staff-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const PASSWORD = "Str0ng-pass-for-tests";
type Json = Record<string, any>;

const original = { error: console.error, warn: console.warn };
const lines: string[] = [];
const closers: Array<() => Promise<void>> = [];
beforeEach(() => {
  lines.length = 0;
  console.error = console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
});
afterEach(async () => {
  Object.assign(console, original);
  for (const close of closers.splice(0)) await close();
});

async function start() {
  const repo = new FakeAuthRepository();
  const staffRepo = new FakeStaffRepository();
  staffRepo.auth = repo;
  const hub = createLiveHub();
  const sent: EmailMessage[] = [];
  const tasks: Array<() => Promise<void>> = [];
  const links = { frontendUrl: undefined, appScheme: "agentdesk" };
  const shared = { email: { send: async (m: EmailMessage) => void sent.push(m) }, clock: () => new Date(), defer: (task: () => Promise<void>) => void tasks.push(task) };
  const wide = { limit: 1000, windowMs: 60_000 };
  const currentAccess = (id: string) => repo.findAccess(id);
  const app = createApp({
    auth: {
      repo,
      ...shared,
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, ...links },
      currentAccess,
      limits: { signupPerIp: wide, signinPerIp: wide, signinPerEmail: wide, forgotPerIp: wide, forgotPerEmail: wide, resendPerUser: wide, tokenPerIp: wide },
    },
    staff: { repo: staffRepo, links, ...shared },
    live: { hub },
  });
  const server = createServer(app);
  const live = attachLiveServer(server, { hub, jwtSecret: SECRET, clock: () => new Date(), currentAccess });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(async () => {
    await live.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const port = (server.address() as AddressInfo).port;
  async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = opts.body === undefined ? {} : { "Content-Type": "application/json" };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json };
  }
  let n = 0;
  async function person(role: UserRole, extra: { invited?: boolean } = {}) {
    n++;
    const email = `person${n}@example.test`;
    const account = await repo.createAccount({
      email,
      passwordHash: extra.invited ? INVITE_PENDING_HASH : await hashPassword(PASSWORD),
      fullName: `Madeup Person${n}`,
      phone: null,
      role,
      verification: { tokenHash: `v${n}`, expiresAt: new Date() },
    });
    staffRepo.add(account.id, role, { email, invitePending: extra.invited ?? false });
    if (extra.invited) return { id: account.id, email, access: "", refresh: "" };
    const r = await call("POST", "/auth/signin", { body: { email, password: PASSWORD } });
    assert.equal(r.status, 200);
    return { id: account.id, email, access: r.json.data.tokens.accessToken as string, refresh: r.json.data.tokens.refreshToken as string };
  }
  async function socket(token: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${LIVE_PATH}`);
    ws.on("error", () => {});
    closers.unshift(async () => ws.terminate());
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "auth", token }));
    const first = await Promise.race([once(ws, "message").then(([d]) => (JSON.parse(String(d)) as Json).type as string), closed]);
    return { first, closed };
  }
  async function resetLink(userId: string) {
    const t = generateToken();
    await repo.replacePasswordResetToken({ userId, tokenHash: t.hash, expiresAt: new Date(Date.now() + 900_000), now: new Date() });
    return t.token;
  }
  const flush = async () => {
    while (tasks.length) await tasks.shift()!();
  };
  return { repo, staffRepo, sent, flush, call, person, socket, resetLink };
}

const events = () => lines.filter((l) => l.startsWith("[security] ")).map((l) => JSON.parse(l.slice(11)) as Json);

describe("disabling a staff account (plan 82)", () => {
  it("signs the person out everywhere at once, and keeps them out until enabled", async () => {
    const t = await start();
    const admin = await t.person("admin");
    const desk = await t.person("receptionist");
    const link = await t.resetLink(desk.id);
    const live = await t.socket(desk.access);
    assert.equal(live.first, "ready");
    assert.equal((await t.call("GET", "/auth/me", { token: desk.access })).status, 200);

    const off = await t.call("POST", `/staff/${desk.id}/disable`, { token: admin.access, body: {} });
    assert.equal(off.status, 200);
    assert.equal(off.json.data.member.disabled, true);

    assert.equal(await live.closed, 4401, "the open live connection ends");
    assert.equal((await t.call("GET", "/auth/me", { token: desk.access })).status, 401, "old access token");
    assert.equal((await t.socket(desk.access)).first, 4401, "a new live connection");
    assert.equal((await t.call("POST", "/auth/refresh", { body: { refreshToken: desk.refresh } })).status, 401, "refresh");
    assert.equal((await t.call("POST", "/auth/reset-password", { body: { token: link, password: "Another-good-1", confirmPassword: "Another-good-1" } })).status, 400, "an open reset link");
    const wrong = await t.call("POST", "/auth/signin", { body: { email: desk.email, password: "Wrong-pass-123" } });
    const right = await t.call("POST", "/auth/signin", { body: { email: desk.email, password: PASSWORD } });
    assert.equal(right.status, 401);
    assert.deepEqual(right.json.error, wrong.json.error, "the reply doesn't say the account is disabled");
    await t.call("POST", "/auth/forgot-password", { body: { email: desk.email } });
    await t.flush();
    assert.equal(t.sent.length, 0, "no reset email");

    const on = await t.call("POST", `/staff/${desk.id}/enable`, { token: admin.access, body: {} });
    assert.equal(on.status, 200);
    assert.equal(on.json.data.member.disabled, false);
    assert.equal((await t.call("POST", "/auth/signin", { body: { email: desk.email, password: PASSWORD } })).status, 200);
    assert.equal((await t.call("GET", "/auth/me", { token: desk.access })).status, 401, "enabling doesn't revive old tokens");
    assert.equal((await t.call("POST", "/auth/refresh", { body: { refreshToken: desk.refresh } })).status, 401);
    assert.deepEqual(events().filter((e) => /^staff_(dis|en)abled$/.test(e.event)).map((e) => [e.event, e.userId, e.targetUserId]), [
      ["staff_disabled", admin.id, desk.id],
      ["staff_enabled", admin.id, desk.id],
    ]);
  });

  it("only an admin may do it, never to themselves, a patient or a missing account", async () => {
    const t = await start();
    const [admin, desk, doctor, patient] = [await t.person("admin"), await t.person("receptionist"), await t.person("doctor"), await t.person("patient")];
    for (const who of [desk, doctor, patient]) {
      for (const verb of ["disable", "enable"]) assert.equal((await t.call("POST", `/staff/${admin.id}/${verb}`, { token: who.access, body: {} })).status, 403);
    }
    assert.equal((await t.call("POST", `/staff/${desk.id}/disable`, { body: {} })).status, 401);
    const self = await t.call("POST", `/staff/${admin.id}/disable`, { token: admin.access, body: {} });
    assert.deepEqual([self.status, self.json.error.code], [409, "SELF_DISABLE"]);
    for (const id of [patient.id, "99999999-0000-4000-8000-000000000009"]) {
      const r = await t.call("POST", `/staff/${id}/disable`, { token: admin.access, body: {} });
      assert.deepEqual([r.status, r.json.error.code], [404, "STAFF_NOT_FOUND"]);
    }
    assert.equal((await t.call("GET", "/auth/me", { token: patient.access })).status, 200);
  });

  it("never leaves the clinic without an active admin; a disabled admin doesn't count", async () => {
    const t = await start();
    const [a, b] = [await t.person("admin"), await t.person("admin")];
    assert.equal((await t.call("POST", `/staff/${b.id}/disable`, { token: a.access, body: {} })).status, 200);
    // b's request was let in just before b was disabled: the write itself must refuse.
    const late = await t.staffRepo.setDisabled({ id: a.id, actorId: b.id, disabled: true, now: new Date() });
    assert.equal(late.status, "not_admin");
    assert.deepEqual(await t.staffRepo.changeRole({ id: a.id, role: "receptionist", now: new Date() } as never), { status: "last_admin" });
  });

  it("shows how many of a doctor's visits need moving, and doing it twice changes nothing more", async () => {
    const t = await start();
    const [admin, doctor] = [await t.person("admin"), await t.person("doctor")];
    t.staffRepo.upcomingVisits = 3;
    assert.equal((await t.call("GET", `/staff/${doctor.id}`, { token: admin.access })).json.data.member.upcomingVisits, 3);
    for (let i = 0; i < 2; i++) assert.equal((await t.call("POST", `/staff/${doctor.id}/disable`, { token: admin.access, body: {} })).status, 200);
    assert.equal(events().filter((e) => e.event === "staff_disabled").length, 1);
  });

  it("a disabled person can't be sent a new invitation", async () => {
    const t = await start();
    const [admin, invited] = [await t.person("admin"), await t.person("receptionist", { invited: true })];
    await t.call("POST", `/staff/${invited.id}/disable`, { token: admin.access, body: {} });
    const r = await t.call("POST", `/staff/${invited.id}/resend-invite`, { token: admin.access, body: {} });
    assert.deepEqual([r.status, r.json.error.code], [409, "ACCOUNT_DISABLED"]);
  });
});

describe("old access tokens (plan 82)", () => {
  it("a password reset stops them at once, for patients too", async () => {
    const t = await start();
    for (const role of ["patient", "doctor"] as const) {
      const p = await t.person(role);
      const token = await t.resetLink(p.id);
      const r = await t.call("POST", "/auth/reset-password", { body: { token, password: "Another-good-1", confirmPassword: "Another-good-1" } });
      assert.equal(r.status, 200);
      assert.equal((await t.call("GET", "/auth/me", { token: p.access })).status, 401, role);
      const again = await t.call("POST", "/auth/signin", { body: { email: p.email, password: "Another-good-1" } });
      assert.equal((await t.call("GET", "/auth/me", { token: again.json.data.tokens.accessToken })).status, 200, `${role}: a new sign-in works`);
    }
  });

  it("a token made before this release, with no version, still works", async () => {
    const t = await start();
    const p = await t.person("patient");
    const old = await signAccessToken({ userId: p.id, role: "patient" }, SECRET, 900, new Date());
    assert.equal((await t.call("GET", "/auth/me", { token: old })).status, 200);
  });
});

describe("invitations and passwords (plan 82)", () => {
  it("forgot password before accepting an invitation sends a new 72-hour invitation", async () => {
    const t = await start();
    const invited = await t.person("receptionist", { invited: true });
    await t.call("POST", "/auth/forgot-password", { body: { email: invited.email } });
    await t.flush();
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!.subject, /invited/i);
    assert.match(t.sent[0]!.text, /invite=1/);
    const left = t.repo.resetTokens.at(-1)!.expiresAt.getTime() - Date.now();
    assert.ok(Math.abs(left - INVITE_TOKEN_TTL_MS) < 60_000, `${left} ms`);
  });

  it("refuses very common passwords at sign-up and reset, whatever the case", async () => {
    const t = await start();
    const p = await t.person("patient");
    const token = await t.resetLink(p.id);
    for (const password of ["password123", "PassWord123", "qwertyuiop", "12345678", " 12345678 "]) {
      const up = await t.call("POST", "/auth/signup", { body: { fullName: "Madeup Person", email: "new@example.test", password, confirmPassword: password } });
      assert.equal(up.status, 400, password);
      assert.deepEqual(up.json.error.details.map((d: Json) => d.path), ["password"]);
      assert.equal((await t.call("POST", "/auth/reset-password", { body: { token, password, confirmPassword: password } })).status, 400, password);
    }
    assert.equal((await t.call("POST", "/auth/signin", { body: { email: p.email, password: PASSWORD } })).status, 200, "sign-in is not affected");
  });
});
