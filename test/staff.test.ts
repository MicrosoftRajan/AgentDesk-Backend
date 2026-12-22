/* Staff accounts API (plan 40): admin only, invite by email, admin ↔ receptionist role changes,
self and last-admin protection, and the SQL the Drizzle repository sends (no database). */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createApp } from "../src/app";
import * as schema from "../src/models";
import type { UserRole } from "../src/models/enums";
import type { EmailMessage } from "../src/services/email.service";
import { createDrizzleStaffRepository } from "../src/modules/staff/staff.repository";
import { INVITE_PENDING_HASH, INVITE_TOKEN_TTL_MS } from "../src/modules/staff/staff.types";
import { signAccessToken } from "../src/utils/jwt";
import { verifyPassword } from "../src/utils/password";
import { hashToken } from "../src/utils/token";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeStaffRepository } from "./helpers/fake-staff-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date("2026-12-05T05:30:00.000Z");
const ADMIN_A = "a0000000-0000-4000-8000-0000000000a1";
const ADMIN_B = "a0000000-0000-4000-8000-0000000000a2";
const RECEP = "c0000000-0000-4000-8000-0000000000c1";
const DOCTOR = "d0000000-0000-4000-8000-0000000000d1";
const PATIENT = "e0000000-0000-4000-8000-0000000000e1";
type Json = Record<string, any>;

async function startApp(opts: { failEmail?: boolean } = {}) {
  const repo = new FakeStaffRepository();
  repo.add(ADMIN_A, "admin", { fullName: "Asha Admin" });
  repo.add(RECEP, "receptionist", { fullName: "Ravi Reception" });
  repo.add(DOCTOR, "doctor", { fullName: "Dr Kavya Rao" });
  repo.add(PATIENT, "patient", { fullName: "Priya Patient" });
  const sent: EmailMessage[] = [];
  const tasks: Array<() => Promise<void>> = [];
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: "https://app.example.invalid", appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    staff: {
      repo,
      email: {
        send: async (m) => {
          if (opts.failEmail) throw Object.assign(new Error(`cannot send to ${m.to}`), { code: "EMAIL_DOWN" });
          sent.push(m);
        },
      },
      links: { frontendUrl: "https://app.example.invalid", appScheme: "agentdesk" },
      clock: () => NOW,
      defer: (task) => void tasks.push(task),
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/staff`;
  async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json };
  }
  const flush = async () => {
    while (tasks.length) await tasks.shift()!();
  };
  return { repo, sent, flush, call, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);

const receptionist = { fullName: "Neha Front Desk", email: "Neha.Desk@Example.invalid", role: "receptionist" };
const doctor = {
  fullName: "Dr Arjun Mehta",
  email: "arjun@example.invalid",
  phone: "+919812345678",
  role: "doctor",
  doctor: { specialization: "Dermatology", qualification: "MBBS, MD", experienceYears: 9, consultationFee: 700 },
};

describe("staff API (plan 40)", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let admin: string;
  beforeEach(async () => {
    t = await startApp();
    admin = await sign(ADMIN_A, "admin");
  });
  afterEach(() => t.close());

  it("refuses every route without a token, and for every role except admin", async () => {
    const routes = [
      ["GET", "", undefined],
      ["POST", "", receptionist],
      ["GET", `/${RECEP}`, undefined],
      ["POST", `/${RECEP}/resend-invite`, {}],
      ["PATCH", `/${RECEP}/role`, { role: "admin" }],
      ["POST", `/${RECEP}/disable`, {}],
      ["POST", `/${RECEP}/enable`, {}],
    ] as const;
    for (const [method, path, body] of routes) {
      assert.equal((await t.call(method, path, { body })).status, 401, `${method} ${path} no token`);
      for (const [id, role] of [[RECEP, "receptionist"], [DOCTOR, "doctor"], [PATIENT, "patient"]] as const) {
        const res = await t.call(method, path, { token: await sign(id, role), body });
        assert.equal(res.status, 403, `${method} ${path} as ${role}`);
      }
    }
    assert.equal(t.repo.members.size, 4, "nothing was created");
    assert.equal(t.repo.members.get(RECEP)!.role, "receptionist", "nothing changed");
  });

  it("lists staff only (never patients), with search, role filter and paging", async () => {
    const all = await t.call("GET", "", { token: admin });
    assert.equal(all.status, 200);
    assert.deepEqual(all.json.data.items.map((m: Json) => m.fullName), ["Asha Admin", "Dr Kavya Rao", "Ravi Reception"]);
    assert.equal(all.json.data.total, 3);
    for (const m of all.json.data.items) assert.equal(m.passwordHash, undefined);
    const search = await t.call("GET", "?search=ravi", { token: admin });
    assert.deepEqual(search.json.data.items.map((m: Json) => m.id), [RECEP]);
    const doctors = await t.call("GET", "?role=doctor", { token: admin });
    assert.deepEqual(doctors.json.data.items.map((m: Json) => m.id), [DOCTOR]);
    assert.equal((await t.call("GET", "?role=patient", { token: admin })).status, 400);
    const page = await t.call("GET", "?page=2&pageSize=2", { token: admin });
    assert.deepEqual(page.json.data.items.map((m: Json) => m.fullName), ["Ravi Reception"]);
    assert.equal((await t.call("GET", `/${PATIENT}`, { token: admin })).status, 404, "a patient is not staff");
  });

  it("adds a receptionist: lower-cased email, invite pending, a 72-hour link emailed after the response", async () => {
    const res = await t.call("POST", "", { token: admin, body: receptionist });
    assert.equal(res.status, 201);
    const m = res.json.data.member;
    assert.equal(m.email, "neha.desk@example.invalid");
    assert.equal(m.role, "receptionist");
    assert.equal(m.invitePending, true);
    assert.equal(m.doctorId, null);
    assert.equal(t.repo.doctorRows.length, 0);
    assert.equal(t.sent.length, 0, "email is sent after the response");
    await t.flush();
    assert.equal(t.sent.length, 1);
    const mail = t.sent[0]!;
    assert.equal(mail.to, "neha.desk@example.invalid");
    const link = mail.text.match(/https:\/\/app\.example\.invalid\/reset-password\?token=([A-Za-z0-9_-]+)&invite=1/);
    assert.ok(link, "set-password link with invite=1");
    assert.doesNotMatch(mail.text + mail.html, /Neha|receptionist|Asha/i, "no name, role or inviter in the email");
    const token = t.repo.inviteTokens.find((x) => x.userId === m.id)!;
    assert.equal(token.tokenHash, hashToken(link[1]!), "only the hash is stored");
    assert.equal(token.expiresAt.getTime(), NOW.getTime() + INVITE_TOKEN_TTL_MS);
  });

  it("adds a doctor together with the doctor record", async () => {
    const res = await t.call("POST", "", { token: admin, body: doctor });
    assert.equal(res.status, 201);
    assert.equal(res.json.data.member.role, "doctor");
    assert.ok(res.json.data.member.doctorId);
    assert.deepEqual(t.repo.doctorRows, [{ profileId: res.json.data.member.id, specialization: "Dermatology" }]);
  });

  it("validates the body: doctor details only and always for doctors, no patients, no extra fields", async () => {
    const bad = [
      { ...receptionist, role: "patient" },
      { ...doctor, doctor: undefined },
      { ...receptionist, doctor: doctor.doctor },
      { ...doctor, doctor: { ...doctor.doctor, consultationFee: 0 } },
      { ...doctor, doctor: { ...doctor.doctor, consultationFee: 10.555 } },
      { ...receptionist, email: "not-an-email" },
      { ...receptionist, phone: "98123" },
      { ...receptionist, password: "chosen-by-admin" },
      { ...receptionist, fullName: "" },
    ];
    for (const body of bad) assert.equal((await t.call("POST", "", { token: admin, body })).status, 400, JSON.stringify(body));
    assert.equal(t.repo.members.size, 4);
  });

  it("answers 409 for an email or phone already in use", async () => {
    assert.equal((await t.call("POST", "", { token: admin, body: doctor })).status, 201);
    const email = await t.call("POST", "", { token: admin, body: { ...receptionist, email: "ARJUN@example.invalid" } });
    assert.equal(email.status, 409);
    assert.equal(email.json.error.code, "EMAIL_TAKEN");
    const phone = await t.call("POST", "", { token: admin, body: { ...receptionist, phone: doctor.phone } });
    assert.equal(phone.json.error.code, "PHONE_TAKEN");
  });

  it("keeps the account when the email fails, and logs only an error code", async () => {
    await t.close();
    t = await startApp({ failEmail: true });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      assert.equal((await t.call("POST", "", { token: admin, body: receptionist })).status, 201);
      await t.flush();
    } finally {
      console.error = original;
    }
    assert.equal(t.repo.members.size, 5, "account kept");
    assert.deepEqual(logged, ["staff invitation email not sent: EMAIL_DOWN"]);
  });

  it("resends an invitation only while no password is set; the old link stops working", async () => {
    const id = (await t.call("POST", "", { token: admin, body: receptionist })).json.data.member.id;
    await t.flush();
    const res = await t.call("POST", `/${id}/resend-invite`, { token: admin, body: {} });
    assert.equal(res.status, 202);
    await t.flush();
    assert.equal(t.sent.length, 2);
    const tokens = t.repo.inviteTokens.filter((x) => x.userId === id);
    assert.equal(tokens.length, 2);
    assert.ok(tokens[0]!.usedAt, "first link retired");
    assert.equal(tokens[1]!.usedAt, null);
    const active = await t.call("POST", `/${RECEP}/resend-invite`, { token: admin, body: {} });
    assert.equal(active.status, 409);
    assert.equal(active.json.error.code, "INVITE_NOT_PENDING");
    assert.equal((await t.call("POST", `/${PATIENT}/resend-invite`, { token: admin, body: {} })).status, 404);
  });

  it("switches admin ↔ receptionist and signs the person out", async () => {
    t.repo.refreshTokens.push({ userId: RECEP, revokedAt: null });
    const up = await t.call("PATCH", `/${RECEP}/role`, { token: admin, body: { role: "admin" } });
    assert.equal(up.status, 200);
    assert.equal(up.json.data.member.role, "admin");
    assert.ok(t.repo.refreshTokens[0]!.revokedAt, "refresh tokens revoked");
    const down = await t.call("PATCH", `/${RECEP}/role`, { token: admin, body: { role: "receptionist" } });
    assert.equal(down.json.data.member.role, "receptionist");
  });

  it("refuses your own role, the last admin, doctors, patients and unknown people", async () => {
    const self = await t.call("PATCH", `/${ADMIN_A}/role`, { token: admin, body: { role: "receptionist" } });
    assert.equal(self.status, 409);
    assert.equal(self.json.error.code, "SELF_ROLE_CHANGE");

    // Admin B exists only in the token: the repository has a single admin (A).
    const other = await sign(ADMIN_B, "admin");
    const last = await t.call("PATCH", `/${ADMIN_A}/role`, { token: other, body: { role: "receptionist" } });
    assert.equal(last.json.error.code, "LAST_ADMIN");
    assert.equal(t.repo.members.get(ADMIN_A)!.role, "admin");

    for (const id of [DOCTOR, PATIENT]) {
      const res = await t.call("PATCH", `/${id}/role`, { token: admin, body: { role: "admin" } });
      assert.equal(res.json.error.code, "ROLE_CHANGE_NOT_ALLOWED", id);
    }
    const unknown = await t.call("PATCH", "/f0000000-0000-4000-8000-0000000000f1/role", { token: admin, body: { role: "admin" } });
    assert.equal(unknown.status, 404);
    for (const role of ["doctor", "patient", "owner"]) {
      assert.equal((await t.call("PATCH", `/${RECEP}/role`, { token: admin, body: { role } })).status, 400, role);
    }
  });

  it("demotes an admin when another admin remains", async () => {
    t.repo.add(ADMIN_B, "admin", { fullName: "Bina Admin" });
    const res = await t.call("PATCH", `/${ADMIN_B}/role`, { token: admin, body: { role: "receptionist" } });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.member.role, "receptionist");
  });

  it("the invite hash can never pass as a password", async () => {
    assert.equal(await verifyPassword("", INVITE_PENDING_HASH), false);
    assert.equal(await verifyPassword(INVITE_PENDING_HASH, INVITE_PENDING_HASH), false);
  });
});

describe("staff SQL (Drizzle repository, no database)", () => {
  type Captured = { text: string; values: unknown[] };
  function capture(rowsFor: (sql: string) => unknown[] = () => []) {
    const statements: Captured[] = [];
    const pool = new Pool({ host: "127.0.0.1", port: 1 });
    const fakeQuery = async (config: { text: string } | string, values: unknown[] = []) => {
      const text = typeof config === "string" ? config : config.text;
      statements.push({ text, values });
      const rows = rowsFor(text.toLowerCase());
      return { rows, rowCount: rows.length, fields: [], command: "SELECT" };
    };
    Object.assign(pool, { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) });
    return { repo: createDrizzleStaffRepository(drizzle(pool, { schema }) as never), statements };
  }

  it("creates users, profile, doctor and invite token in one transaction with the unusable hash", async () => {
    const { repo, statements } = capture((sql) => (sql.startsWith('insert into "users"') ? [[RECEP]] : []));
    await assert.rejects(
      repo.create({
        fullName: "Dr Arjun Mehta",
        email: "arjun@example.invalid",
        phone: null,
        role: "doctor",
        doctor: { specialization: "Dermatology", qualification: "MBBS", experienceYears: 9, consultationFee: 700 },
        invite: { tokenHash: "h".repeat(64), expiresAt: NOW },
        actorId: ADMIN_A,
      }),
      /missing after insert/,
    );
    const texts = statements.map((s) => s.text.toLowerCase());
    const begin = texts.indexOf("begin");
    const commit = texts.indexOf("commit");
    const inside = texts.slice(begin + 1, commit);
    assert.ok(begin >= 0 && commit > begin, "one transaction");
    assert.deepEqual(
      inside.map((s) => s.match(/^insert into "(\w+)"/)?.[1]),
      ["users", "profiles", "doctors", "password_reset_tokens", "security_events"],
    );
    const users = statements.find((s) => s.text.toLowerCase().startsWith('insert into "users"'))!;
    assert.ok(users.values.includes(INVITE_PENDING_HASH));
    const doctors = statements.find((s) => s.text.toLowerCase().startsWith('insert into "doctors"'))!;
    assert.ok(doctors.values.includes("700.00"));
  });

  it("locks the admins before changing a role, and revokes refresh tokens in the same transaction", async () => {
    const { repo, statements } = capture((sql) => {
      // The lock, and the plan 82 re-read of admins who aren't disabled.
      if (sql.includes('where "profiles"."role" = $1')) return [[ADMIN_A], [ADMIN_B]];
      if (sql.includes('where "profiles"."id" = $1') && sql.includes("for update")) return [["admin"]];
      return [];
    });
    await repo.changeRole({ id: ADMIN_B, actorId: ADMIN_A, role: "receptionist", now: NOW });
    const texts = statements.map((s) => s.text.toLowerCase());
    const begin = texts.indexOf("begin");
    const lockAdmins = texts.findIndex((s) => s.includes('"profiles"."role" = $1') && s.includes("for update"));
    const update = texts.findIndex((s) => s.startsWith('update "profiles"'));
    const revoke = texts.findIndex((s) => s.startsWith('update "refresh_tokens"'));
    const commit = texts.indexOf("commit");
    assert.ok(begin < lockAdmins && lockAdmins < update && update < revoke && revoke < commit, texts.join("\n"));
    assert.match(texts[lockAdmins]!, /order by "profiles"\."id"/);
  });

  it("does not demote the last admin", async () => {
    const { repo, statements } = capture((sql) => {
      // The lock, and the plan 82 re-read of admins who aren't disabled.
      if (sql.includes('where "profiles"."role" = $1')) return [[ADMIN_A]];
      if (sql.includes('where "profiles"."id" = $1') && sql.includes("for update")) return [["admin"]];
      return [];
    });
    assert.deepEqual(await repo.changeRole({ id: ADMIN_A, actorId: ADMIN_B, role: "receptionist", now: NOW }), { status: "last_admin" });
    assert.ok(!statements.some((s) => s.text.toLowerCase().startsWith("update")), "nothing updated");
  });
});
