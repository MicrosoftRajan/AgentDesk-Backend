/* Plan 81: sessions, proxies, malformed requests and security events.

F4  one client behind a trusted proxy must not use up everyone's rate limit, and a client must not be able
    to choose its own address when no proxy is trusted.
F5  a staff token stops working as soon as the stored role changes; a password reset closes live sockets.
F8  security events are written with a code, IDs and roles only.
F13 a request the server can't read is the client's error (4xx), never a 500.
Loopback only, fakes only, made-up people. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { createApp, type AppDeps } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { createLiveHub } from "../src/modules/live/live.hub";
import { attachLiveServer, LIVE_PATH } from "../src/modules/live/live.server";
import { signAccessToken } from "../src/utils/jwt";
import { hashPassword } from "../src/utils/password";
import { generateToken } from "../src/utils/token";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeStaffRepository } from "./helpers/fake-staff-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const PASSWORD = "Str0ng-pass-for-tests";
type Json = Record<string, any>;

const lines: string[] = [];
const original = { error: console.error, warn: console.warn, log: console.log };
const closers: Array<() => Promise<void>> = [];
beforeEach(() => {
  lines.length = 0;
  for (const k of ["error", "warn", "log"] as const) console[k] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
});
afterEach(async () => {
  Object.assign(console, original);
  for (const close of closers.splice(0)) await close();
});

/* Security events are single lines: "[security] {json}". */
const events = () => lines.filter((l) => l.startsWith("[security] ")).map((l) => JSON.parse(l.slice(11)) as Json);

async function start(over: Partial<AppDeps> = {}) {
  const repo = new FakeAuthRepository();
  const staffRepo = new FakeStaffRepository();
  staffRepo.auth = repo;
  const hub = createLiveHub();
  const app = createApp({
    auth: {
      repo,
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => new Date(),
      defer: () => {},
      currentAccess: (id) => repo.findAccess(id),
    },
    staff: { repo: staffRepo, email: { send: async () => {} }, links: { frontendUrl: undefined, appScheme: "agentdesk" }, clock: () => new Date(), defer: () => {} },
    live: { hub },
    ...over,
  });
  const server = createServer(app);
  const live = attachLiveServer(server, {
    hub,
    jwtSecret: SECRET,
    clock: () => new Date(),
    currentAccess: (id) => repo.findAccess(id),
    trustProxyHops: over.trustProxyHops,
    upgradeLimit: { windowMs: 60_000, limit: 3 },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(async () => {
    await live.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api/v1`;
  async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }), ...opts.headers };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json };
  }
  let n = 0;
  async function person(role: UserRole) {
    n++;
    const account = await repo.createAccount({
      email: `person${n}@example.test`,
      passwordHash: await hashPassword(PASSWORD),
      fullName: `Madeup Person${n}`,
      phone: `+9198000000${String(n).padStart(2, "0")}`,
      role,
      verification: { tokenHash: `v${n}`, expiresAt: new Date() },
    });
    return { ...account, token: await signAccessToken({ userId: account.id, role }, SECRET, 900, new Date()) };
  }
  return { repo, staffRepo, hub, call, person, liveUrl: `ws://127.0.0.1:${port}${LIVE_PATH}` };
}

/* Opens the live socket and signs in; resolves to "ready" or the close code / HTTP status. */
async function liveSignIn(url: string, token: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  ws.on("error", () => {});
  closers.unshift(async () => ws.terminate());
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  const outcome = await new Promise<string | number>((resolve) => {
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token })));
    ws.on("message", (d) => resolve((JSON.parse(d.toString()) as Json).type));
    void closed.then(resolve);
  });
  return { outcome, closed };
}

describe("F5: a staff token follows the stored role", () => {
  it("a demoted admin's old token is refused at once, on the API and on the live socket", async () => {
    const t = await start();
    const admin = await t.person("admin");
    assert.equal((await t.call("GET", "/staff", { token: admin.token })).status, 200);
    t.repo.setRole(admin.id, "receptionist");
    const after = await t.call("GET", "/staff", { token: admin.token });
    assert.equal(after.status, 401);
    assert.equal(after.json.error.code, "AUTH_INVALID_TOKEN", "the app refreshes its token on this code");
    assert.equal((await liveSignIn(t.liveUrl, admin.token)).outcome, 4401);
    // A token with the new role works, with the new role's limits.
    const fresh = await signAccessToken({ userId: admin.id, role: "receptionist" }, SECRET, 900, new Date());
    assert.equal((await t.call("GET", "/staff", { token: fresh })).status, 403);
    assert.equal((await liveSignIn(t.liveUrl, fresh)).outcome, "ready");
  });

  it("a staff token for an account that no longer exists is refused", async () => {
    const t = await start();
    const token = await signAccessToken({ userId: "a0000000-0000-4000-8000-0000000000ff", role: "admin" }, SECRET, 900, new Date());
    assert.equal((await t.call("GET", "/staff", { token })).status, 401);
    assert.equal((await liveSignIn(t.liveUrl, token)).outcome, 4401);
  });

  it("fails closed when the role can't be read: no staff access, on either path", async () => {
    const t = await start();
    const admin = await t.person("admin");
    t.repo.findAccess = async () => {
      throw Object.assign(new Error("db down"), { code: "08006" });
    };
    assert.equal((await t.call("GET", "/staff", { token: admin.token })).status, 500);
    assert.notEqual((await liveSignIn(t.liveUrl, admin.token)).outcome, "ready");
  });

  it("a password reset closes the person's open live sockets", async () => {
    const t = await start();
    const patient = await t.person("patient");
    const socket = await liveSignIn(t.liveUrl, patient.token);
    assert.equal(socket.outcome, "ready");
    const reset = generateToken();
    await t.repo.replacePasswordResetToken({ userId: patient.id, tokenHash: reset.hash, expiresAt: new Date(Date.now() + 60_000), now: new Date() });
    const next = "Another-pass-w0rd";
    assert.equal((await t.call("POST", "/auth/reset-password", { body: { token: reset.token, password: next, confirmPassword: next } })).status, 200);
    const code = await Promise.race([socket.closed, new Promise((r) => setTimeout(() => r("still open"), 500))]);
    assert.equal(code, 4401);
  });
});

describe("F4: the client address behind a proxy", () => {
  const signin = (t: Awaited<ReturnType<typeof start>>, i: number, forwarded: string) =>
    t.call("POST", "/auth/signin", { body: { email: `nobody${i}@example.test`, password: "Wrong-password-1" }, headers: { "X-Forwarded-For": forwarded } });

  it("with one trusted proxy, 12 different clients each get their own sign-in limit", async () => {
    const t = await start({ trustProxyHops: 1 });
    for (let i = 0; i < 12; i++) assert.equal((await signin(t, i, `203.0.113.${i}`)).status, 401, `client ${i}`);
  });

  it("with one trusted proxy, a client can't escape its limit by adding its own X-Forwarded-For entries", async () => {
    const t = await start({ trustProxyHops: 1 });
    const statuses: number[] = [];
    // The proxy appends the real address last; everything before it is the client's own text.
    for (let i = 0; i < 11; i++) statuses.push((await signin(t, i, `198.51.100.${i}, 203.0.113.9`)).status);
    assert.equal(statuses.at(-1), 429);
  });

  it("with no trusted proxy (the default), X-Forwarded-For is ignored", async () => {
    const t = await start();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await signin(t, i, `203.0.113.${i}`)).status);
    assert.equal(statuses.at(-1), 429);
  });

  it("the live socket uses the same rule", async () => {
    const t = await start({ trustProxyHops: 1 });
    const patient = await t.person("patient");
    for (let i = 0; i < 4; i++) assert.equal((await liveSignIn(t.liveUrl, patient.token, { "X-Forwarded-For": `203.0.113.${i}` })).outcome, "ready");
    const statuses: unknown[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await liveSignIn(t.liveUrl, "x", { "X-Forwarded-For": `198.51.100.${i}, 203.0.113.99` })).outcome);
    assert.equal(statuses.at(-1), 429);
  });
});

describe("F13: requests the server can't read", () => {
  it("answers 400 or 415, never 500, and logs no unhandled error", async () => {
    const t = await start();
    const admin = await t.person("admin");
    const badUrl = await t.call("GET", "/staff/%E0%A4%A", { token: admin.token });
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.json.error.code, "VALIDATION_ERROR");
    const charset = await t.call("POST", "/auth/signin", { body: "{}", headers: { "Content-Type": "application/json; charset=foo" } });
    assert.equal(charset.status, 415);
    const encoding = await t.call("POST", "/auth/signin", { body: "{}", headers: { "Content-Encoding": "foo" } });
    assert.equal(encoding.status, 415);
    assert.deepEqual(lines.filter((l) => /Unhandled/.test(l)), []);
  });
});

describe("F8: security events", () => {
  it("records failed sign-ins, stale roles, resets, new staff and role changes, with IDs and roles only", async () => {
    const t = await start();
    const admin = await t.person("admin");
    const desk = await t.person("receptionist");
    t.staffRepo.add(desk.id, "receptionist", { fullName: "Madeup Desk" });

    await t.call("POST", "/auth/signin", { body: { email: admin.email, password: "Wrong-password-1" } });
    await t.call("POST", "/auth/signin", { body: { email: "nobody@example.test", password: "Wrong-password-1" } });
    const created = await t.call("POST", "/staff", { token: admin.token, body: { fullName: "Newly Added", email: "new.staff@example.test", role: "receptionist" } });
    assert.equal(created.status, 201);
    assert.equal((await t.call("PATCH", `/staff/${desk.id}/role`, { token: admin.token, body: { role: "admin" } })).status, 200);
    t.repo.setRole(desk.id, "admin");
    await t.call("GET", "/staff", { token: desk.token });
    const reset = generateToken();
    await t.repo.replacePasswordResetToken({ userId: desk.id, tokenHash: reset.hash, expiresAt: new Date(Date.now() + 60_000), now: new Date() });
    await t.call("POST", "/auth/reset-password", { body: { token: reset.token, password: "Another-pass-w0rd", confirmPassword: "Another-pass-w0rd" } });

    assert.deepEqual(events(), [
      { event: "signin_failed", userId: admin.id },
      { event: "signin_failed" },
      { event: "staff_created", userId: admin.id, role: "admin", targetUserId: created.json.data.member.id, targetRole: "receptionist" },
      { event: "staff_role_changed", userId: admin.id, role: "admin", targetUserId: desk.id, targetRole: "admin" },
      { event: "stale_role_token", userId: desk.id, role: "receptionist" },
      { event: "password_reset", userId: desk.id },
    ]);
    const output = lines.join("\n");
    for (const secret of ["example.test", "Madeup", "Newly", "+9198", "Wrong-password", "Another-pass", reset.token, admin.token]) {
      assert.equal(output.includes(secret), false, `the log contains ${secret.slice(0, 8)}`);
    }
  });

  it("records rate-limited sign-ins once per refusal, with no address or email", async () => {
    const t = await start();
    for (let i = 0; i < 7; i++) await t.call("POST", "/auth/signin", { body: { email: "target@example.test", password: "Wrong-password-1" } });
    assert.deepEqual(events().slice(5), [{ event: "auth_rate_limited" }, { event: "auth_rate_limited" }]);
    assert.equal(/127\.0\.0\.1|target@/.test(lines.join("\n")), false);
  });
});
