import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { createLiveHub, type LiveHub, type LiveSocket } from "../src/modules/live/live.hub";
import { attachLiveServer, CLOSE, LIVE_PATH, type LiveServerOptions } from "../src/modules/live/live.server";
import type { UserRole } from "../src/models/enums";
import { signAccessToken } from "../src/utils/jwt";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const OTHER_SECRET = new TextEncoder().encode("another-secret-that-is-long-enough-987654");

const ADMIN = "a0000000-0000-4000-8000-000000000001";
const RECEPTION = "a0000000-0000-4000-8000-000000000002";
const DR_ANITA = "a0000000-0000-4000-8000-000000000003";
const DR_BHARAT = "a0000000-0000-4000-8000-000000000004";
const PAT_RIYA = "a0000000-0000-4000-8000-000000000005";
const PAT_SAM = "a0000000-0000-4000-8000-000000000006";
const APPT = "b0000000-0000-4000-8000-000000000001";
const DOCTOR_ROW = "c0000000-0000-4000-8000-000000000001";
const ACTION = "d0000000-0000-4000-8000-000000000001";

type Json = Record<string, unknown>;

let running: { server: Server; close: () => Promise<void> } | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // A refused handshake leaves nothing to close.
    }
  }
  if (running) {
    await running.close();
    running.server.closeAllConnections();
    await new Promise<void>((resolve) => running!.server.close(() => resolve()));
    running = undefined;
  }
});

async function startLive(options: Partial<LiveServerOptions> = {}): Promise<{ url: string; hub: LiveHub }> {
  const hub = options.hub ?? createLiveHub();
  const server = createServer((_req, res) => res.writeHead(404).end());
  const live = attachLiveServer(server, { hub, jwtSecret: SECRET, clock: () => new Date(), ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  running = { server, close: live.close };
  const { port } = server.address() as AddressInfo;
  return { url: `ws://127.0.0.1:${port}${LIVE_PATH}`, hub };
}

function token(userId: string, role: UserRole, ttlSeconds = 900, secret = SECRET): Promise<string> {
  return signAccessToken({ userId, role }, secret, ttlSeconds, new Date());
}

/* A client that records every message and the close code. */
function connect(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  sockets.push(ws);
  const messages: Json[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (data) => {
    messages.push(JSON.parse(data.toString()) as Json);
    waiters.splice(0).forEach((w) => w());
  });
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  const rejected = new Promise<number>((resolve) => ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
  ws.on("error", () => {});
  // A refused handshake rejects this; only tests that expect a connection await it.
  const opened = once(ws, "open");
  opened.catch(() => {});
  return {
    ws,
    messages,
    closed,
    rejected,
    opened,
    async next(): Promise<Json> {
      const seen = messages.length;
      while (messages.length === seen) await new Promise<void>((r) => waiters.push(r));
      return messages[seen]!;
    },
  };
}

/* Connects, signs in, and waits for the server's "ready". */
async function signedIn(url: string, userId: string, role: UserRole) {
  const client = connect(url);
  await client.opened;
  client.ws.send(JSON.stringify({ type: "auth", token: await token(userId, role) }));
  assert.deepEqual(await client.next(), { type: "ready" });
  return client;
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe("live updates: connection checks", () => {
  it("refuses other paths with 404", async () => {
    const { url } = await startLive();
    const client = connect(url.replace(LIVE_PATH, "/api/v1/other"));
    assert.equal(await client.rejected, 404);
  });

  it("refuses an Origin that is not on the allowlist with 403", async () => {
    const { url } = await startLive({ allowedOrigins: ["http://localhost:8081"] });
    const client = connect(url, { Origin: "https://evil.example" });
    assert.equal(await client.rejected, 403);
  });

  it("accepts a configured web origin and a missing Origin (native app)", async () => {
    const { url } = await startLive({ allowedOrigins: ["http://localhost:8081"] });
    const web = connect(url, { Origin: "http://localhost:8081" });
    await web.opened;
    const native = connect(url);
    await native.opened;
  });

  it("plan 75: accepts each origin in allowedOrigins, and still refuses others", async () => {
    const { url } = await startLive({ allowedOrigins: ["http://localhost:8081", "https://app.example.com"] });
    await connect(url, { Origin: "https://app.example.com" }).opened;
    assert.equal(await connect(url, { Origin: "https://other.example.com" }).rejected, 403);
  });

  it("plan 75: with no allowedOrigins, refuses every browser Origin but still accepts native apps", async () => {
    const { url } = await startLive();
    assert.equal(await connect(url, { Origin: "http://localhost:8081" }).rejected, 403);
    await connect(url).opened;
  });

  it("refuses upgrades over the per-IP limit with 429", async () => {
    const { url } = await startLive({ upgradeLimit: { windowMs: 60_000, limit: 2 } });
    await connect(url).opened;
    await connect(url).opened;
    assert.equal(await connect(url).rejected, 429);
  });

  it("closes with 4401 when no auth message arrives in time", async () => {
    const { url } = await startLive({ authTimeoutMs: 100 });
    const client = connect(url);
    assert.equal(await client.closed, CLOSE.invalidToken);
  });

  it("closes with 4401 for a token signed with another secret", async () => {
    const { url, hub } = await startLive();
    const client = connect(url);
    await client.opened;
    client.ws.send(JSON.stringify({ type: "auth", token: await token(ADMIN, "admin", 900, OTHER_SECRET) }));
    assert.equal(await client.closed, CLOSE.invalidToken);
    assert.equal(hub.size(), 0);
  });

  it("closes with 4400 for a message that is not a valid auth message", async () => {
    const { url } = await startLive();
    for (const bad of ["not json", JSON.stringify({ type: "subscribe" }), JSON.stringify({ type: "auth", token: "x", extra: 1 })]) {
      const client = connect(url);
      await client.opened;
      client.ws.send(bad);
      assert.equal(await client.closed, CLOSE.invalidMessage);
    }
  });

  it("closes with 4400 for any message after sign-in", async () => {
    const { url } = await startLive();
    const client = await signedIn(url, ADMIN, "admin");
    client.ws.send(JSON.stringify({ type: "auth", token: "again" }));
    assert.equal(await client.closed, CLOSE.invalidMessage);
  });

  it("closes a message bigger than 4 KB", async () => {
    const { url } = await startLive();
    const client = connect(url);
    await client.opened;
    client.ws.send("x".repeat(5 * 1024));
    assert.equal(await client.closed, 1009);
  });

  it("closes with 4429 past the per-user socket cap", async () => {
    const { url } = await startLive({ hub: createLiveHub({ maxSocketsPerUser: 1 }) });
    await signedIn(url, PAT_RIYA, "patient");
    const second = connect(url);
    await second.opened;
    second.ws.send(JSON.stringify({ type: "auth", token: await token(PAT_RIYA, "patient") }));
    assert.equal(await second.closed, CLOSE.tooManySockets);
  });

  it("closes with 4401 when the token expires", async () => {
    // The server's clock is 59 s ahead, so a 60 s token has under a second left
    // (iat is rounded down to the second, so it can be less, but never below zero here).
    const { url, hub } = await startLive({ clock: () => new Date(Date.now() + 59_000) });
    const client = connect(url);
    await client.opened;
    client.ws.send(JSON.stringify({ type: "auth", token: await token(PAT_RIYA, "patient", 60) }));
    assert.deepEqual(await client.next(), { type: "ready" });
    assert.equal(await client.closed, CLOSE.invalidToken);
    await tick();
    assert.equal(hub.size(), 0);
  });

  it("closes open sockets on shutdown", async () => {
    const { url } = await startLive();
    const client = await signedIn(url, ADMIN, "admin");
    await running!.close();
    assert.equal(await client.closed, CLOSE.shuttingDown);
  });
});

/* Plan 81 (F1, F2): anyone who can reach the port can send these, before any sign-in. The server runs in
a child process, because the bug was an uncaught error that ended the whole process. */
describe("live updates: bad network input never stops the server (plan 81)", () => {
  let child: ChildProcess | undefined;
  let stderr = "";
  afterEach(() => {
    child?.kill("SIGKILL");
    child = undefined;
  });

  async function startChild(): Promise<number> {
    stderr = "";
    child = spawn(process.execPath, ["--import", "tsx", path.join(__dirname, "fixtures", "live-crash-server.ts")], {
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
    const [line] = (await once(child.stdout!, "data")) as [Buffer];
    return Number(/port (\d+)/.exec(line.toString())![1]);
  }

  const upgrade = (target: string) =>
    `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;

  /* Sends one raw request; resolves to everything the server answered ("" when it only hung up). */
  function raw(port: number, target: string): Promise<string> {
    return new Promise((resolve) => {
      let reply = "";
      const socket = tcpConnect(port, "127.0.0.1", () => socket.write(upgrade(target)));
      socket.on("data", (d) => (reply += d.toString()));
      socket.on("error", () => {});
      socket.on("close", () => resolve(reply));
    });
  }

  async function assertStillServing(port: number) {
    await tick(200);
    assert.equal(child!.exitCode, null, `the server process ended: ${stderr.split("\n").find((l) => /Error/.test(l)) ?? ""}`);
    const client = connect(`ws://127.0.0.1:${port}${LIVE_PATH}`);
    await client.opened;
    client.ws.send(JSON.stringify({ type: "auth", token: await token(ADMIN, "admin") }));
    assert.deepEqual(await client.next(), { type: "ready" });
  }

  it("answers 400 to an upgrade whose path can't be parsed, and keeps running", async () => {
    const port = await startChild();
    for (const target of ["//", "//[", "http://["]) {
      assert.match(await raw(port, target), /^HTTP\/1\.1 400 /, target);
    }
    await assertStillServing(port);
  });

  it("survives clients that reset the connection while their upgrade is refused", async () => {
    const port = await startChild();
    await Promise.all(
      Array.from({ length: 60 }, () => {
        return new Promise<void>((resolve) => {
          const socket = tcpConnect(port, "127.0.0.1", () => {
            socket.write(upgrade("/not-live"));
            setImmediate(() => socket.resetAndDestroy());
          });
          socket.on("error", () => {});
          socket.on("close", () => resolve());
        });
      }),
    );
    await assertStillServing(port);
  });
});

describe("live updates: who hears what", () => {
  async function everyone(url: string) {
    return {
      admin: await signedIn(url, ADMIN, "admin"),
      reception: await signedIn(url, RECEPTION, "receptionist"),
      anita: await signedIn(url, DR_ANITA, "doctor"),
      bharat: await signedIn(url, DR_BHARAT, "doctor"),
      riya: await signedIn(url, PAT_RIYA, "patient"),
      sam: await signedIn(url, PAT_SAM, "patient"),
    };
  }
  const got = (c: { messages: Json[] }) => c.messages.slice(1); // skip "ready"

  it("appointment.changed reaches the front desk, that doctor and that patient, with the ID only", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "appointment.changed", appointmentId: APPT, doctorProfileId: DR_ANITA, patientProfileId: PAT_RIYA });
    await tick();
    const expected = [{ type: "appointment.changed", appointmentId: APPT }];
    assert.deepEqual(got(c.admin), expected);
    assert.deepEqual(got(c.reception), expected);
    assert.deepEqual(got(c.anita), expected);
    assert.deepEqual(got(c.riya), expected);
    assert.deepEqual(got(c.bharat), []);
    assert.deepEqual(got(c.sam), []);
  });

  it("a walk-in appointment (no patient login) reaches only staff", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "appointment.changed", appointmentId: APPT, doctorProfileId: DR_ANITA, patientProfileId: null });
    await tick();
    assert.equal(got(c.riya).length + got(c.sam).length + got(c.bharat).length, 0);
    assert.equal(got(c.admin).length + got(c.reception).length + got(c.anita).length, 3);
  });

  it("a patient whose ID matches the doctor field does not receive it", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "appointment.changed", appointmentId: APPT, doctorProfileId: PAT_SAM, patientProfileId: null });
    await tick();
    assert.deepEqual(got(c.sam), []);
  });

  it("prescriptions.changed reaches only that doctor and that patient, never the front desk (48b)", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "prescriptions.changed", appointmentId: APPT, doctorProfileId: DR_ANITA, patientProfileId: PAT_RIYA });
    // A patient whose login matches the doctor field must not receive it either.
    hub.publish({ type: "prescriptions.changed", appointmentId: APPT, doctorProfileId: PAT_SAM, patientProfileId: null });
    await tick();
    const expected = [{ type: "prescriptions.changed", appointmentId: APPT }];
    assert.deepEqual(got(c.anita), expected);
    assert.deepEqual(got(c.riya), expected);
    for (const other of [c.admin, c.reception, c.bharat, c.sam]) assert.deepEqual(got(other), []);
  });

  it("slots.changed reaches everyone signed in", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "slots.changed", doctorId: DOCTOR_ROW, date: "2026-11-27" });
    await tick();
    for (const client of Object.values(c)) {
      assert.deepEqual(got(client), [{ type: "slots.changed", doctorId: DOCTOR_ROW, date: "2026-11-27" }]);
    }
  });

  it("ai_action.changed reaches the front desk and the requesting staff member, never patients", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "ai_action.changed", actionId: ACTION, requestedBy: DR_BHARAT });
    await tick();
    const expected = [{ type: "ai_action.changed", actionId: ACTION }];
    assert.deepEqual(got(c.admin), expected);
    assert.deepEqual(got(c.reception), expected);
    assert.deepEqual(got(c.bharat), expected);
    assert.deepEqual(got(c.anita), []);
    assert.deepEqual(got(c.riya), []);
    assert.deepEqual(got(c.sam), []);
  });

  it("notifications.changed reaches only that user, even the front desk doesn't hear it (39b)", async () => {
    const { url, hub } = await startLive();
    const c = await everyone(url);
    hub.publish({ type: "notifications.changed", userId: PAT_RIYA });
    await tick();
    assert.deepEqual(got(c.riya), [{ type: "notifications.changed" }]);
    for (const other of [c.admin, c.reception, c.anita, c.bharat, c.sam]) assert.deepEqual(got(other), []);
  });

  it("a socket that has not signed in hears nothing", async () => {
    const { url, hub } = await startLive();
    const client = connect(url);
    await client.opened;
    hub.publish({ type: "slots.changed", doctorId: DOCTOR_ROW, date: "2026-11-27" });
    await tick();
    assert.deepEqual(client.messages, []);
  });
});

describe("live hub: publish never throws", () => {
  it("keeps delivering when one socket's send throws", () => {
    const hub = createLiveHub();
    const received: string[] = [];
    const broken: LiveSocket = { readyState: 1, send: () => { throw new Error("broken pipe"); } };
    const healthy: LiveSocket = { readyState: 1, send: (d) => void received.push(d) };
    hub.add(broken, { userId: ADMIN, role: "admin" });
    hub.add(healthy, { userId: RECEPTION, role: "receptionist" });
    assert.doesNotThrow(() => hub.publish({ type: "slots.changed", doctorId: DOCTOR_ROW, date: "2026-11-27" }));
    assert.equal(received.length, 1);
  });

  it("skips sockets that are no longer open", () => {
    const hub = createLiveHub();
    const received: string[] = [];
    hub.add({ readyState: 3, send: (d) => void received.push(d) }, { userId: ADMIN, role: "admin" });
    hub.publish({ type: "slots.changed", doctorId: DOCTOR_ROW, date: "2026-11-27" });
    assert.deepEqual(received, []);
  });
});
