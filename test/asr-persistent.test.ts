/* Plan 79, Stage 6: "a running backend never abandons a whisper-server connection", tested against a
fake whisper-server that copies whisper.cpp c331e9ca's lock, thread pool and abort checks
(helpers/fake-whisper-server.ts). The real adapter, queue, health monitor and FFmpeg are used.
Times are scaled down (60 s → a few hundred ms) so the suite runs in seconds. Needs `ffmpeg`. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AsrHttpError } from "../src/modules/asr/asr.errors";
import { createAsrHealthMonitor } from "../src/modules/asr/asr.health";
import { createAsrService, type AsrServiceDeps } from "../src/modules/asr/asr.service";
import type { AsrProvider } from "../src/services/asr/provider";
import { createWhisperServerProvider } from "../src/services/asr/whisper-server.adapter";
import { startFakeWhisperServer, type FakeWhisperOptions, type FakeWhisperServer, type InferenceRecord } from "./helpers/fake-whisper-server";

const SECRET_TRANSCRIPT = "काल्पनिक मरीज़ का पर्चा follow up";
let fixtures: string;
let tone: Buffer;
let tmpRoot: string;
let fake: FakeWhisperServer | undefined;
const children: ChildProcess[] = [];
const lines: string[] = [];
const original = console.error;

before(() => {
  fixtures = mkdtempSync(path.join(tmpdir(), "asr-persistent-"));
  const file = path.join(fixtures, "tone.wav");
  execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", file], { stdio: "ignore" });
  tone = readFileSync(file);
});
after(() => rmSync(fixtures, { recursive: true, force: true }));
beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), "asr-persistent-tmp-"));
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
});
afterEach(async () => {
  console.error = original;
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  await fake?.close();
  fake = undefined;
  assert.deepEqual(readdirSync(tmpRoot), [], "a temp folder was left behind");
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function startFake(options: FakeWhisperOptions = {}) {
  fake = await startFakeWhisperServer({ transcript: SECRET_TRANSCRIPT, ...options });
  return fake;
}

/** A backend (service + real adapter + real health monitor) pointed at the fake. */
function backend(target: FakeWhisperServer, over: Partial<AsrServiceDeps> = {}) {
  const real = createWhisperServerProvider({ baseUrl: target.url });
  const probes = { calls: 0, inFlight: 0, peak: 0 };
  const provider: AsrProvider = {
    id: real.id,
    transcribe: (request) => real.transcribe(request),
    health: async () => {
      probes.calls++;
      probes.inFlight++;
      probes.peak = Math.max(probes.peak, probes.inFlight);
      try {
        return await real.health();
      } finally {
        probes.inFlight--;
      }
    },
  };
  const health = createAsrHealthMonitor({ provider, intervalMs: 40, answerWindowMs: 150 });
  const service = createAsrService({
    provider,
    ffmpegPath: "ffmpeg",
    maxSeconds: 5,
    timeoutMs: 5000,
    patientSurface: () => true,
    tmpRoot,
    health,
    log: (line) => lines.push(line),
    ...over,
  });
  const caller = { userId: "f0000000-0000-4000-8000-00000000000f", role: "admin" as const };
  return {
    service,
    probes,
    health,
    available: () => service.status(caller).available,
    /** Resolves to the HTTP status and code the client would get. */
    transcribe: () =>
      service.transcribe("audio/wav", tone, "auto").then(
        (result) => ({ status: 200, code: "OK", result }),
        (error: unknown) => {
          assert.ok(error instanceof AsrHttpError, String(error));
          return { status: error.status, code: error.code, result: undefined };
        },
      ),
  };
}

/** A raw client of the fake (like curl): tagged, one connection, closed after the reply. */
function rawInference(target: FakeWhisperServer, name: string, holdMs: number) {
  return new Promise<number>((resolve) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: new URL(target.url).port, path: "/inference", method: "POST", agent: false, headers: { Connection: "close", "x-fake-client": name, "x-fake-inference-ms": String(holdMs), "Content-Length": "4" } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", () => resolve(0));
    req.end("test");
  });
}

/** A separate backend process with one request in flight; kill it to leave a leftover. */
async function dyingBackend(target: FakeWhisperServer) {
  const before = target.backend().length;
  const child = spawn(process.execPath, ["--import", "tsx", path.join(__dirname, "fixtures", "asr-dying-backend.ts")], {
    env: { PATH: process.env.PATH, ASR_URL: target.url },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  await waitFor(() => target.backend().length > before, 15_000);
  return { child, record: target.backend()[before]! };
}

async function waitFor(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

describe("persistent inference: one backend process", () => {
  it("4 requests at once with client timeouts: 1 upstream connection, none abandoned", async () => {
    const target = await startFake({ inferenceMs: 700 });
    const b = backend(target, { timeoutMs: 300 });
    b.service.start();
    await waitFor(() => b.available());

    const results = await Promise.all([b.transcribe(), b.transcribe(), b.transcribe(), b.transcribe()]);
    assert.deepEqual(results.map((r) => `${r.status} ${r.code}`).sort(), ["503 ASR_BUSY", "503 ASR_UNAVAILABLE", "503 ASR_UNAVAILABLE", "504 ASR_TIMEOUT"]);
    // The client was answered, but the upstream request is still open, and status says so.
    assert.equal(target.openInference("backend"), 1);
    assert.equal(b.available(), false);

    await target.settled();
    assert.equal(target.peaks.backendInference, 1, "never more than one /inference connection");
    assert.equal(target.backend().length, 1, "the waiting requests never went upstream");
    assert.deepEqual(target.backend().map((r) => [r.state, r.closedWhileWaiting]), [["replied", false]]);

    // After the late reply the slot is free and the status recovers; the next request goes through.
    await waitFor(() => b.available());
    target.config.inferenceMs = 50;
    assert.equal((await b.transcribe()).status, 200);
    await b.service.drain();
    // The late transcript was dropped: never returned, never logged.
    assert.equal(lines.some((l) => l.includes("काल्पनिक")), false);
  });

  it("a request still at whisper-server at shutdown is answered 503 after the grace, and its connection is not closed", async () => {
    const target = await startFake({ inferenceMs: 600 });
    const b = backend(target, { shutdownGraceMs: 150 });
    const running = b.transcribe();
    await waitFor(() => target.openInference("backend") === 1);
    const started = Date.now();
    await b.service.drain();
    assert.ok(Date.now() - started >= 140);
    assert.deepEqual(await running, { status: 503, code: "ASR_UNAVAILABLE", result: undefined });
    assert.equal(target.backend()[0]!.state, "running", "not aborted: it ends with the process, or when it replies");
    await target.settled();
    assert.equal(target.backend()[0]!.state, "replied");
  });

  it("a reply over 1 MB is cut off; the model lock is already free, so the next request goes straight through", async () => {
    const target = await startFake({ inferenceMs: 50 });
    target.config.oversizedReplies = 1;
    const b = backend(target);
    assert.deepEqual(await b.transcribe(), { status: 502, code: "ASR_FAILED", result: undefined });
    assert.equal(target.lock.isHeld, false);
    const started = Date.now();
    const next = await b.transcribe();
    assert.equal(next.status, 200);
    assert.equal(next.result?.transcript, SECRET_TRANSCRIPT);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.ok(lines.includes("[asr] whisper-server failed: reply_too_large"));
  });

  it("an upstream request open past the stuck limit logs only ASR_RUNTIME_STUCK, once", async () => {
    const target = await startFake({ inferenceMs: 700 });
    const b = backend(target, { timeoutMs: 150, stuckAfterMs: 300 });
    assert.equal((await b.transcribe()).status, 504);
    await target.settled();
    await sleep(50);
    assert.deepEqual(lines.filter((l) => l.includes("STUCK")), ["[asr] ASR_RUNTIME_STUCK"]);
  });
});

describe("persistent inference: health probes", () => {
  it("with whisper-server's 8 threads all blocked, at most one probe is outstanding and status is unavailable", async () => {
    const target = await startFake({ threads: 8 });
    // 8 connections hold all 8 threads: one has the lock for 600 ms, 7 wait behind it.
    const holders = [rawInference(target, "holder", 600), ...Array.from({ length: 7 }, (_, i) => rawInference(target, `waiter-${i}`, 20))];
    await waitFor(() => target.busyThreads() === 8);
    const b = backend(target);
    b.service.start();
    await sleep(400);
    assert.equal(b.probes.calls, 1, "no second probe while one is open");
    assert.equal(b.probes.inFlight, 1);
    assert.equal(target.pendingSockets(), 1, "the probe is queued behind the 8 busy threads");
    assert.equal(b.available(), false);

    // The blocked requests clear, the threads free up, the probe is answered, and status recovers.
    assert.deepEqual(await Promise.all(holders), [200, 200, 200, 200, 200, 200, 200, 200]);
    await waitFor(() => b.available(), 3000);
    assert.equal(b.probes.peak, 1);
    await b.service.drain();
  });
});

describe("persistent inference: backends that die", () => {
  it("restart: A dies while waiting on the lock; B's first request waits behind A's leftover, using one connection", async () => {
    const target = await startFake({ inferenceMs: 100, preAbortMs: 40 });
    target.config.holdOthers = true; // plan 81: released below, not after a fixed time that a busy machine can miss
    const holder = rawInference(target, "holder", 500); // like a long curl holding the model
    await waitFor(() => target.lock.isHeld);
    const a = await dyingBackend(target);
    a.child.kill("SIGKILL");
    await waitFor(() => a.record.closedWhileWaiting);
    assert.equal(a.record.state, "waiting", "a leftover can't be cancelled while it waits");

    const b = backend(target);
    const sent = b.transcribe();
    await waitFor(() => target.backend().length === 2); // B is waiting behind A's leftover
    target.config.holdOthers = false;
    const reply = await sent;
    assert.equal(reply.status, 200);
    assert.equal(await holder, 200);
    assert.equal(a.record.state, "aborted", "the leftover stopped at its first abort check once it got the lock");
    const ofB = target.backend().filter((r) => r !== a.record);
    assert.equal(ofB.length, 1, "B used one /inference connection");
    assert.equal(target.peaks.backendInference, 2, "at most A's leftover plus B's request");
  });

  it("crash loop (the known limit): 3 dead backends leave 3 leftovers; each clears at its first abort check, and the live backend adds none", async () => {
    const target = await startFake({ inferenceMs: 100, preAbortMs: 40 });
    target.config.holdOthers = true; // plan 81: starting 3 processes can take longer than any fixed hold
    const holder = rawInference(target, "holder", 600);
    await waitFor(() => target.lock.isHeld);
    const dead: InferenceRecord[] = [];
    for (let i = 0; i < 3; i++) {
      const d = await dyingBackend(target);
      d.child.kill("SIGKILL");
      await waitFor(() => d.record.closedWhileWaiting);
      dead.push(d.record);
    }
    const live = backend(target);
    const sent = live.transcribe();
    await waitFor(() => target.backend().length === 4); // the live request is waiting behind the 3 leftovers
    target.config.holdOthers = false;
    const reply = await sent;
    assert.equal(reply.status, 200);
    assert.equal(await holder, 200);
    await target.settled();
    assert.deepEqual(dead.map((r) => r.state), ["aborted", "aborted", "aborted"]);
    const ofLive = target.backend().filter((r) => !dead.includes(r));
    assert.deepEqual(ofLive.map((r) => [r.state, r.closedWhileWaiting]), [["replied", false]]);
  });
});

describe("shutdown: a request past the grace while FFmpeg is still converting", () => {
  it("gets 503, FFmpeg is killed and its temp folder removed, and nothing goes upstream", async () => {
    const target = await startFake();
    const slowFfmpeg = path.join(fixtures, "slow-ffmpeg.sh");
    writeFileSync(slowFfmpeg, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(slowFfmpeg, 0o755);
    const b = backend(target, { ffmpegPath: slowFfmpeg, shutdownGraceMs: 150 });
    const running = b.transcribe();
    await waitFor(() => readdirSync(tmpRoot).length === 1); // FFmpeg is running in its temp folder
    await b.service.drain();
    assert.deepEqual(await running, { status: 503, code: "ASR_UNAVAILABLE", result: undefined });
    await waitFor(() => readdirSync(tmpRoot).length === 0, 2000);
    assert.equal(target.records.length, 0);
  });
});

describe("persistent inference: logging", () => {
  it("every line written during these tests is a fixed code: no transcript, path or upstream text", () => {
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.match(line, /^\[asr\] (transcribe failed: [a-z0-9_]+|whisper-server failed: [a-z0-9_]+|ASR_RUNTIME_STUCK|temp sweep failed)$/, line);
      assert.equal(/[\\/]|काल्पनिक|follow up/.test(line), false, line);
    }
  });
});
