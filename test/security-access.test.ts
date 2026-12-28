/* Plan 81: the access matrix. Every API route, checked without a token, with broken tokens, and with
every role that must not reach it. ROUTES is the reviewed list of who may call what; the first test counts
the routes in the real app, so a route added later fails here until someone decides who may use it.

Denied requests stop before any handler, so the repositories are stubs that fail if they are touched.
Which RECORDS an allowed role may reach (another patient's visit, another doctor's patient) is tested in
each module's own file. */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { SignJWT } from "jose";
import { createApp, type AppDeps } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { createAsrService } from "../src/modules/asr/asr.service";
import { JWT_AUDIENCE, JWT_ISSUER, signAccessToken } from "../src/utils/jwt";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date("2026-12-20T05:20:00.000Z");
const ID = "9e000000-0000-4000-8000-000000000001";
const ROLES: readonly UserRole[] = ["admin", "receptionist", "doctor", "patient"];
const USER = "a0000000-0000-4000-8000-00000000000a";

const DESK: UserRole[] = ["admin", "receptionist"];
const STAFF: UserRole[] = [...DESK, "doctor"];
const ANY: UserRole[] = [...STAFF, "patient"];

/* Open to anyone, on purpose. */
const PUBLIC = [
  "GET /health",
  "POST /auth/signup",
  "POST /auth/signin",
  "POST /auth/refresh",
  "POST /auth/logout",
  "POST /auth/forgot-password",
  "POST /auth/reset-password",
  "POST /auth/verify-email",
];

const ROUTES: Record<string, UserRole[]> = {
  "GET /auth/me": ANY,
  "POST /auth/resend-verification": ANY,
  "GET /doctors": ANY,
  "GET /doctors/me": ["doctor"],
  "GET /doctors/:id": ANY,
  "GET /doctors/:id/schedule": ANY,
  "GET /doctors/:id/availability": ANY,
  "GET /doctors/:id/availability/month": ANY,
  "PATCH /doctors/:id": ["admin"],
  "GET /patients/me/favourite-doctors": ["patient"],
  "POST /patients/me/favourite-doctors/:id": ["patient"],
  "DELETE /patients/me/favourite-doctors/:id": ["patient"],
  "POST /patients": [...DESK, "patient"],
  "GET /patients": DESK,
  "GET /patients/me": ["patient"],
  "PATCH /patients/me": ["patient"],
  "GET /patients/me/appointments": ["patient"],
  "GET /patients/:id": STAFF,
  "PATCH /patients/:id": STAFF,
  "GET /patients/:id/appointments": STAFF,
  "POST /patients/:id/ai-summary": ["doctor"],
  "POST /patients/:id/ai-question": ["doctor"],
  "GET /appointments": STAFF,
  "GET /appointments/mine": ["patient"],
  "GET /appointments/:id": ANY,
  "POST /appointments": [...DESK, "patient"],
  "POST /appointments/:id/reschedule": [...DESK, "patient"],
  "PATCH /appointments/:id/status": ["doctor"],
  "POST /appointments/:id/cancel": [...DESK, "patient"],
  "POST /change-requests": ["doctor"],
  "GET /change-requests": ["admin", "doctor"],
  "GET /change-requests/:id": ["admin", "doctor", "patient"],
  "GET /change-requests/:id/options": ["admin"],
  "POST /change-requests/:id/review": ["admin"],
  "POST /change-requests/:id/propose": ["admin"],
  "POST /change-requests/:id/pull-back": ["admin"],
  "POST /change-requests/:id/reject": ["admin"],
  "POST /change-requests/:id/withdraw": ["doctor"],
  "POST /change-requests/:id/confirm": [...DESK, "patient"],
  "POST /change-requests/:id/decline": [...DESK, "patient"],
  "GET /notifications": ANY,
  "POST /notifications/read-all": ANY,
  "PATCH /notifications/:id/read": ANY,
  "GET /prescriptions/mine": ["patient"],
  "GET /prescriptions/appointments/:id": ["doctor", "patient"],
  "POST /prescriptions/appointments/:id": ["doctor"],
  "GET /prescriptions/patients/:id": ["doctor"],
  "POST /medical-records": ["patient"],
  "POST /medical-records/:id/file": ["patient"],
  "GET /medical-records/mine": ["patient"],
  "GET /medical-records/patients/:id": ["doctor"],
  "GET /medical-records/:id/file": ["doctor", "patient"],
  "DELETE /medical-records/:id": ["patient"],
  "GET /staff": ["admin"],
  "POST /staff": ["admin"],
  "GET /staff/:id": ["admin"],
  "POST /staff/:id/resend-invite": ["admin"],
  "PATCH /staff/:id/role": ["admin"],
  "POST /staff/:id/disable": ["admin"],
  "POST /staff/:id/enable": ["admin"],
  "POST /asr/transcribe": [...DESK, "patient"],
  "GET /asr/status": [...DESK, "patient"],
  "POST /ai/actions": DESK,
  "GET /ai/actions": DESK,
  "GET /ai/actions/:id": DESK,
  "POST /ai/actions/:id/approve": ["admin"],
  "POST /ai/actions/:id/reject": ["admin"],
  "GET /ai/status": ANY,
  "POST /ai/conversations": ANY,
  "GET /ai/conversations/:id": ANY,
  "POST /ai/conversations/:id/messages": ANY,
  "POST /ai/conversations/:id/committed": ANY,
  "DELETE /ai/conversations/:id": ANY,
};

let touched: string[] = [];
/* A repository that records and refuses every call. */
const stub = (name: string): never =>
  new Proxy({}, { get: (_t, method) => () => { touched.push(`${name}.${String(method)}`); throw new Error("a denied request reached a repository"); } }) as never;

const clock = () => NOW;
const timeZone = "Asia/Kolkata";
const email = { send: async () => {} };
const deps: AppDeps = {
  auth: { repo: stub("auth"), email, settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" }, clock, defer: () => {} },
  doctors: { repo: stub("doctors"), clock, timeZone },
  patients: { repo: stub("patients"), clock, timeZone, summary: { audit: stub("audit"), summarizer: undefined, model: "none", clock, prescriptions: stub("prescriptions"), reports: stub("medicalRecords") } },
  appointments: { repo: stub("appointments"), clock, timeZone },
  changeRequests: { appointmentsRepo: stub("appointments"), changeRequestsRepo: stub("changeRequests"), doctorsRepo: stub("doctors"), clock, timeZone },
  notifications: { repo: stub("notifications") },
  prescriptions: { repo: stub("prescriptions"), clock, timeZone },
  medicalRecords: { repo: stub("medicalRecords"), storage: stub("storage"), clock, timeZone },
  favourites: { repo: stub("favourites") },
  staff: { repo: stub("staff"), email, links: { frontendUrl: undefined, appScheme: "agentdesk" }, clock, defer: () => {} },
  asr: { service: createAsrService({ ffmpegPath: "ffmpeg", maxSeconds: 5, timeoutMs: 1000, patientSurface: () => true, log: () => {} }), log: () => {} },
  assistant: { conversations: stub("conversations"), provider: undefined, schemaReady: () => true, patientSurface: () => true, draftKey: Buffer.alloc(32), clock, actions: stub("actions") } as never,
  trustProxyHops: 1, // each request below comes from its own address, so the rate limit stays out of the way
};

describe("access matrix (plan 81)", () => {
  const app = createApp(deps);
  let base = "";
  let server: ReturnType<typeof app.listen>;
  let n = 0;
  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  async function call(route: string, token?: string) {
    const [method, path] = route.split(" ") as [string, string];
    n++;
    const r = await fetch(base + path.replace(":id", ID), {
      method,
      headers: { "X-Forwarded-For": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    return { status: r.status, code: ((await r.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code };
  }

  it("lists every route the app serves", () => {
    type Layer = { route?: { methods: Record<string, boolean> }; handle?: { stack?: Layer[] } };
    const countRoutes = (stack: Layer[]): number =>
      stack.reduce((sum, l) => sum + (l.route ? Object.keys(l.route.methods).length : l.handle?.stack ? countRoutes(l.handle.stack) : 0), 0);
    const served = countRoutes((app as unknown as { router: { stack: Layer[] } }).router.stack);
    assert.equal(served, PUBLIC.length + Object.keys(ROUTES).length, "a route was added or removed: update ROUTES and decide who may call it");
  });

  it("refuses every protected route without a token", async () => {
    touched = [];
    for (const route of Object.keys(ROUTES)) assert.deepEqual(await call(route), { status: 401, code: "AUTH_INVALID_TOKEN" }, route);
    assert.deepEqual(touched, []);
  });

  it("refuses every role that isn't on a route's list, before any handler runs", async () => {
    touched = [];
    let checked = 0;
    for (const role of ROLES) {
      const token = await signAccessToken({ userId: USER, role }, SECRET, 900, NOW);
      for (const [route, allowed] of Object.entries(ROUTES)) {
        if (allowed.includes(role)) continue;
        checked++;
        assert.deepEqual(await call(route, token), { status: 403, code: "AUTH_INSUFFICIENT_ROLE" }, `${role} ${route}`);
      }
    }
    assert.ok(checked > 100, `${checked} denied combinations`);
    assert.deepEqual(touched, []);
  });

  it("lets every listed role past the role check", async () => {
    const original = { error: console.error, warn: console.warn };
    console.error = console.warn = () => {}; // the stubs fail on purpose here
    try {
      for (const role of ROLES) {
        const token = await signAccessToken({ userId: USER, role }, SECRET, 900, NOW);
        for (const [route, allowed] of Object.entries(ROUTES)) {
          if (!allowed.includes(role)) continue;
          const r = await call(route, token);
          assert.ok(r.code !== "AUTH_INSUFFICIENT_ROLE" && r.status !== 401 && r.status !== 404, `${role} ${route}: ${r.status} ${r.code}`);
        }
      }
    } finally {
      Object.assign(console, original);
    }
  });

  it("refuses expired, altered, unsigned and wrongly signed tokens", async () => {
    touched = [];
    const at = Math.floor(NOW.getTime() / 1000);
    const make = (alg: string, claims: Record<string, unknown> = {}, over: { iss?: string; exp?: number } = {}) =>
      new SignJWT({ role: "admin", ...claims }).setProtectedHeader({ alg }).setSubject(USER).setIssuer(over.iss ?? JWT_ISSUER).setAudience(JWT_AUDIENCE).setIssuedAt(at - 2000).setExpirationTime(over.exp ?? at + 900).sign(SECRET);
    const good = await signAccessToken({ userId: USER, role: "patient" }, SECRET, 900, NOW);
    const [head, body, signature] = good.split(".") as [string, string, string];
    const asAdmin = Buffer.from(JSON.stringify({ ...(JSON.parse(Buffer.from(body, "base64url").toString()) as object), role: "admin" })).toString("base64url");
    const none = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const bad: Record<string, string> = {
      expired: await make("HS256", {}, { exp: at - 60 }),
      "role changed after signing": `${head}.${asAdmin}.${signature}`,
      "alg none": `${none}.${asAdmin}.`,
      "HS512 with the right secret": await make("HS512"),
      "another issuer": await make("HS256", {}, { iss: "someone-else" }),
      "a role that doesn't exist": await make("HS256", { role: "superadmin" }),
      "no role": await make("HS256", { role: undefined }),
    };
    for (const [name, token] of Object.entries(bad)) assert.deepEqual(await call("GET /staff", token), { status: 401, code: "AUTH_INVALID_TOKEN" }, name);
    assert.deepEqual(touched, []);
  });
});

describe("rate limits under parallel requests (plan 81)", () => {
  it("30 sign-ins sent at once for one email, each from its own address: only 5 are tried", async () => {
    let tried = 0;
    const repo = new Proxy({}, { get: () => async () => void tried++ }) as never;
    const original = console.warn;
    console.warn = () => {};
    const server = createApp({ auth: { ...deps.auth!, repo }, trustProxyHops: 1 }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/auth/signin`;
      const statuses = await Promise.all(
        Array.from({ length: 30 }, async (_, i) =>
          (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.9.0.${i}` }, body: JSON.stringify({ email: i % 2 ? "One@Example.test " : "one@example.test", password: "Wrong-password-1" }) })).status),
      );
      assert.equal(statuses.filter((s) => s === 401).length, 5);
      assert.equal(statuses.filter((s) => s === 429).length, 25);
      assert.equal(tried, 5);
    } finally {
      console.warn = original;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
