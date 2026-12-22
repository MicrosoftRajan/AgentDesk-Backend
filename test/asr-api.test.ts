/* Plan 79, Stage 5: POST /api/v1/asr/transcribe and GET /api/v1/asr/status over real HTTP.

Real createApp, real token checks, real FFmpeg on generated tones (no speech, no real patient data),
and an in-process fake provider in place of whisper-server. The full fake whisper-server suite (its
model lock, 8 threads and unlimited queue) is Stage 6. Needs `ffmpeg` on PATH. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { createAsrHealthMonitor, type AsrHealthMonitor } from "../src/modules/asr/asr.health";
import { createAsrService, type AsrServiceDeps } from "../src/modules/asr/asr.service";
import { AsrError } from "../src/services/asr/provider";
import { createWhisperServerProvider } from "../src/services/asr/whisper-server.adapter";
import { FakeTranscriber, SAMPLE_TRANSCRIPTS } from "./helpers/fake-transcriber";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date("2026-12-20T05:20:00.000Z");
const USER = {
  admin: "f0000000-0000-4000-8000-00000000000f",
  reception: "e0000000-0000-4000-8000-00000000000e",
  doctor: "d0000000-0000-4000-8000-0000000000d1",
  patient: "a0000000-0000-4000-8000-00000000000a",
} as const;
/* A made-up line in Hindi; it must come back byte for byte and must never reach a log. */
const SECRET_TEXT = "कल सुबह दस बजे डॉक्टर काल्पनिक के साथ अपॉइंटमेंट";

type Json = Record<string, any>;
let fixtures: string;
let tmpRoot: string;
const audio: Record<string, Buffer> = {};
const logs: string[] = [];
const consoleLines: string[] = [];

function ffmpeg(...args: string[]) {
  execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "ignore" });
}

before(() => {
  fixtures = mkdtempSync(path.join(tmpdir(), "asr-api-fixtures-"));
  const out = (name: string) => path.join(fixtures, name);
  const tone = (seconds: number) => ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`];
  ffmpeg(...tone(2), out("tone.wav"));
  ffmpeg(...tone(2), "-c:a", "aac", "-b:a", "64k", out("tone.m4a"));
  ffmpeg(...tone(2), "-c:a", "libopus", out("tone.webm"));
  ffmpeg(...tone(7), out("seven-seconds.wav"));
  ffmpeg(...tone(0.2), out("short.wav"));
  ffmpeg("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "2", out("silence.wav"));
  for (const name of readdirSync(fixtures)) audio[name] = readFileSync(out(name));
  // A WAV header followed by garbage: right signature, unreadable content.
  audio["corrupt.wav"] = Buffer.concat([Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1"), Buffer.alloc(4000, 0x5a)]);
});
after(() => rmSync(fixtures, { recursive: true, force: true }));

/* Every console line printed during these tests is captured and checked, not just the ASR log. */
const original = { error: console.error, log: console.log, warn: console.warn };
beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), "asr-api-tmproot-"));
  for (const k of ["error", "log", "warn"] as const) console[k] = (...args: unknown[]) => void consoleLines.push(args.map(String).join(" "));
});
afterEach(() => {
  Object.assign(console, original);
  assert.deepEqual(readdirSync(tmpRoot), [], "a temp folder was left behind");
  rmSync(tmpRoot, { recursive: true, force: true });
});

/* The fake's default reply wraps the secret Hindi line in spaces, which the API must trim. */
class FakeProvider extends FakeTranscriber {
  constructor() {
    super({ text: `  ${SECRET_TEXT}  `, language: "hi", latencyMs: 5 });
  }
}

const fixedHealth = (healthy: () => boolean): AsrHealthMonitor => ({ start() {}, stop() {}, healthy });

async function startApp(over: Partial<AsrServiceDeps> & { noProvider?: boolean } = {}) {
  const provider = new FakeProvider();
  const service = createAsrService({
    provider: over.noProvider ? undefined : provider,
    ffmpegPath: "ffmpeg",
    maxSeconds: 5,
    timeoutMs: 10_000,
    patientSurface: () => true,
    tmpRoot,
    health: fixedHealth(() => true),
    log: (line) => logs.push(line),
    ...over,
  });
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    asr: { service, log: (line) => logs.push(line) },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api/v1/asr`;
  const token = (role: UserRole, userId: string) => signAccessToken({ userId, role }, SECRET, 900, NOW);
  const tokens = {
    admin: await token("admin", USER.admin),
    reception: await token("receptionist", USER.reception),
    doctor: await token("doctor", USER.doctor),
    patient: await token("patient", USER.patient),
  };
  async function transcribe(opts: { token?: string; bytes?: Buffer; type?: string; query?: string } = {}) {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.type) headers["Content-Type"] = opts.type;
    const res = await fetch(`${base}/transcribe${opts.query ?? ""}`, { method: "POST", headers, body: opts.bytes ? new Uint8Array(opts.bytes) : undefined });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
  }
  async function status(tokenValue?: string, query = "") {
    const res = await fetch(`${base}/status${query}`, { headers: tokenValue ? { Authorization: `Bearer ${tokenValue}` } : {} });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
  }
  /* A raw HTTP upload the test controls: `chunks` are written with a delay before each; with
  `contentLength` larger than what is sent, the upload stalls. Reports when the answer came. */
  function rawUpload(tokenValue: string, opts: { contentLength: number; chunks: { bytes: Buffer; delayMs?: number }[] }) {
    const startedAt = Date.now();
    let req!: ReturnType<typeof httpRequest>;
    const answer = new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Json; elapsedMs: number }>((resolve, reject) => {
      req = httpRequest(
        { host: "127.0.0.1", port, path: "/api/v1/asr/transcribe", method: "POST", headers: { Authorization: `Bearer ${tokenValue}`, "Content-Type": "audio/wav", "Content-Length": String(opts.contentLength) } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json, elapsedMs: Date.now() - startedAt });
          });
        },
      );
      req.on("error", (error) => reject(error));
      void (async () => {
        for (const chunk of opts.chunks) {
          if (chunk.delayMs) await sleep(chunk.delayMs);
          if (req.destroyed) return;
          req.write(chunk.bytes);
        }
      })();
    });
    answer.catch(() => {}); // a test that aborts the upload doesn't read the answer
    return { answer, abort: () => req.destroy() };
  }
  /* Sends only the headers and a few bytes of a declared 5 MB body, then stalls. */
  const partialUpload = (tokenValue: string) => rawUpload(tokenValue, { contentLength: 5 * 1024 * 1024, chunks: [{ bytes: audio["tone.wav"]!.subarray(0, 64) }] }).answer;
  return {
    base,
    provider,
    service,
    transcribe,
    status,
    rawUpload,
    partialUpload,
    tokens,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

const wav = () => audio["tone.wav"]!;
function assertError(r: { status: number; body: Json }, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.equal(r.body.success, false);
  assert.equal(r.body.error.code, code);
  assert.equal(typeof r.body.error.message, "string");
  assert.deepEqual(Object.keys(r.body).sort(), ["error", "meta", "success"]);
  assert.equal(typeof r.body.meta.timestamp, "string");
}

describe("ASR API: who may call it", () => {
  it("no token → 401 on both routes", async () => {
    const app = await startApp();
    try {
      assertError(await app.transcribe({ bytes: wav(), type: "audio/wav" }), 401, "AUTH_INVALID_TOKEN");
      assertError(await app.status(), 401, "AUTH_INVALID_TOKEN");
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("a doctor gets 403 AUTH_INSUFFICIENT_ROLE on both routes", async () => {
    const app = await startApp();
    try {
      assertError(await app.transcribe({ token: app.tokens.doctor, bytes: wav(), type: "audio/wav" }), 403, "AUTH_INSUFFICIENT_ROLE");
      assertError(await app.status(app.tokens.doctor), 403, "AUTH_INSUFFICIENT_ROLE");
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("a patient gets 403 AI_SURFACE_NOT_AVAILABLE while the patient switch is off", async () => {
    const app = await startApp({ patientSurface: () => false });
    try {
      assertError(await app.transcribe({ token: app.tokens.patient, bytes: wav(), type: "audio/wav" }), 403, "AI_SURFACE_NOT_AVAILABLE");
      assertError(await app.status(app.tokens.patient), 403, "AI_SURFACE_NOT_AVAILABLE");
      // Staff are unaffected by the patient switch.
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" })).status, 200);
    } finally {
      await app.close();
    }
  });

  it("the closed patient switch answers before the body is read", async () => {
    const app = await startApp({ patientSurface: () => false });
    try {
      const r = await app.partialUpload(app.tokens.patient);
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, "AI_SURFACE_NOT_AVAILABLE");
    } finally {
      await app.close();
    }
  });

  it("admin, receptionist and patient (switch on) get 200", async () => {
    const app = await startApp();
    try {
      for (const t of [app.tokens.admin, app.tokens.reception, app.tokens.patient]) {
        assert.equal((await app.transcribe({ token: t, bytes: wav(), type: "audio/wav" })).status, 200);
        assert.equal((await app.status(t)).status, 200);
      }
    } finally {
      await app.close();
    }
  });
});

describe("ASR API: the response contract", () => {
  it("200: exactly { transcript, language, durationMs, flags, reviewRequired } with no-store", async () => {
    const app = await startApp();
    try {
      const r = await app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav", query: "?language=hi" });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.deepEqual(Object.keys(r.body).sort(), ["data", "meta", "success"]);
      assert.equal(r.body.success, true);
      assert.deepEqual(r.body.data, {
        transcript: SECRET_TEXT,
        language: "hi",
        durationMs: 2000,
        flags: { possibleRepetition: false },
        reviewRequired: true,
      });
      // The provider got 16 kHz mono WAV and the requested language.
      const sent = app.provider.calls[0]!;
      assert.equal(sent.language, "hi");
      assert.equal(Buffer.from(sent.wav.subarray(0, 4)).toString("latin1"), "RIFF");
      assert.equal(Buffer.from(sent.wav).readUInt32LE(24), 16000);
      assert.equal(Buffer.from(sent.wav).readUInt16LE(22), 1);
    } finally {
      await app.close();
    }
  });

  it("language defaults to auto; M4A and WebM are accepted", async () => {
    const app = await startApp();
    try {
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: audio["tone.m4a"], type: "audio/mp4" })).status, 200);
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: audio["tone.webm"], type: "audio/webm;codecs=opus" })).status, 200);
      assert.deepEqual(app.provider.calls.map((c) => c.language), ["auto", "auto"]);
    } finally {
      await app.close();
    }
  });

  it("an empty transcript is 200 with \"\", and a repetition is flagged without changing the text", async () => {
    const app = await startApp();
    try {
      app.provider.result = { text: "   ", language: "unknown", latencyMs: 1 };
      const empty = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assert.equal(empty.status, 200);
      assert.equal(empty.body.data.transcript, "");
      const run = "please move my visit to next friday";
      app.provider.result = { text: `${run} ${run}`, language: "en", latencyMs: 1 };
      const rep = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assert.equal(rep.body.data.transcript, `${run} ${run}`);
      assert.equal(rep.body.data.flags.possibleRepetition, true);
    } finally {
      await app.close();
    }
  });
});

describe("ASR API: brief cases 1–3 (fixed English, Hindi and Hinglish transcripts)", () => {
  for (const [name, sample] of Object.entries(SAMPLE_TRANSCRIPTS)) {
    it(`${name}: returned trimmed, byte for byte, marked for review`, async () => {
      const app = await startApp();
      try {
        app.provider.result = { ...sample, latencyMs: 3 };
        const r = await app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.data, { transcript: sample.text.trim(), language: sample.language, durationMs: 2000, flags: { possibleRepetition: false }, reviewRequired: true });
        assert.equal(Buffer.from(r.body.data.transcript).equals(Buffer.from(sample.text.trim())), true);
      } finally {
        await app.close();
      }
    });
  }
});

describe("ASR API: brief case 11 (runtime down), with the real adapter", () => {
  it("nothing listening at ASR_URL: 503 ASR_UNAVAILABLE with Retry-After 15", async () => {
    // A port that was free a moment ago: bind, read it, close.
    const probe = (await import("node:net")).createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = (probe.address() as AddressInfo).port;
    probe.close();
    await once(probe, "close");
    const app = await startApp({ provider: createWhisperServerProvider({ baseUrl: `http://127.0.0.1:${port}` }) });
    try {
      const r = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assertError(r, 503, "ASR_UNAVAILABLE");
      assert.equal(r.headers.get("retry-after"), "15");
      assert.ok(consoleLines.includes("[asr] whisper-server failed: unavailable"));
    } finally {
      await app.close();
    }
  });
});

describe("ASR API: request validation", () => {
  it("rejects a bad language and unknown query keys with 400 VALIDATION_ERROR", async () => {
    const app = await startApp();
    try {
      assertError(await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav", query: "?language=fr" }), 400, "VALIDATION_ERROR");
      assertError(await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav", query: "?model=large" }), 400, "VALIDATION_ERROR");
      assertError(await app.status(app.tokens.admin, "?x=1"), 400, "VALIDATION_ERROR");
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("maps every audio problem to its code, and never calls the provider", async () => {
    const app = await startApp();
    try {
      const t = app.tokens.admin;
      assertError(await app.transcribe({ token: t, bytes: Buffer.from("ID3\x04 an mp3"), type: "audio/mpeg" }), 415, "UNSUPPORTED_FILE_TYPE");
      assertError(await app.transcribe({ token: t, bytes: wav(), type: "text/plain" }), 415, "UNSUPPORTED_FILE_TYPE");
      // A JSON body over 100 KB is refused by the app-wide JSON parser first (existing behaviour).
      assertError(await app.transcribe({ token: t, bytes: wav(), type: "application/json" }), 413, "PAYLOAD_TOO_LARGE");
      assertError(await app.transcribe({ token: t, bytes: wav() }), 415, "UNSUPPORTED_FILE_TYPE");
      assertError(await app.transcribe({ token: t, type: "audio/wav" }), 400, "AUDIO_EMPTY");
      assertError(await app.transcribe({ token: t, bytes: Buffer.alloc(0), type: "audio/wav" }), 400, "AUDIO_EMPTY");
      assertError(await app.transcribe({ token: t, bytes: audio["tone.m4a"], type: "audio/wav" }), 400, "FILE_MISMATCH");
      assertError(await app.transcribe({ token: t, bytes: audio["corrupt.wav"], type: "audio/wav" }), 400, "AUDIO_UNREADABLE");
      assertError(await app.transcribe({ token: t, bytes: audio["short.wav"], type: "audio/wav" }), 400, "AUDIO_TOO_SHORT");
      const long = await app.transcribe({ token: t, bytes: audio["seven-seconds.wav"], type: "audio/wav" });
      assertError(long, 413, "AUDIO_TOO_LONG");
      assert.match(long.body.error.message, /5 seconds/);
      assertError(await app.transcribe({ token: t, bytes: audio["silence.wav"], type: "audio/wav" }), 422, "AUDIO_SILENT");
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("a body over 10 MB gets 413 PAYLOAD_TOO_LARGE", async () => {
    const app = await startApp();
    try {
      const big = Buffer.concat([wav(), Buffer.alloc(10 * 1024 * 1024 + 1 - wav().length)]);
      assertError(await app.transcribe({ token: app.tokens.admin, bytes: big, type: "audio/wav" }), 413, "PAYLOAD_TOO_LARGE");
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("10 requests a minute per user; the 11th gets 429 RATE_LIMITED before its body is read", async () => {
    const app = await startApp();
    try {
      for (let i = 0; i < 10; i++) assert.equal((await app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" })).status, 200);
      const r = await app.partialUpload(app.tokens.reception);
      assert.equal(r.status, 429);
      assert.equal(r.body.error.code, "RATE_LIMITED");
      // Another user has their own allowance.
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" })).status, 200);
    } finally {
      await app.close();
    }
  });
});

describe("ASR API: upstream, queue and timeouts", () => {
  it("no provider configured: 503 ASR_UNAVAILABLE with Retry-After, and status false", async () => {
    const app = await startApp({ noProvider: true });
    try {
      const r = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assertError(r, 503, "ASR_UNAVAILABLE");
      assert.equal(r.headers.get("retry-after"), "15");
      assert.deepEqual((await app.status(app.tokens.admin)).body.data, { available: false });
    } finally {
      await app.close();
    }
  });

  it("provider errors: unavailable → 503; http_500 and utf8_invalid → 502 ASR_FAILED", async () => {
    const app = await startApp();
    try {
      app.provider.error = new AsrError("unavailable");
      const down = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assertError(down, 503, "ASR_UNAVAILABLE");
      assert.equal(down.headers.get("retry-after"), "15");
      app.provider.error = new AsrError("http_500");
      const failed = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assertError(failed, 502, "ASR_FAILED");
      assert.equal(failed.headers.get("retry-after"), null);
      app.provider.error = new AsrError("utf8_invalid");
      assertError(await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" }), 502, "ASR_FAILED");
    } finally {
      await app.close();
    }
  });

  it("concurrency: one at a time upstream, two waiting, the fourth gets 503 ASR_BUSY (Retry-After 5)", async () => {
    const app = await startApp();
    try {
      let release!: () => void;
      app.provider.hold = new Promise((r) => (release = r));
      const first = app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      await waitFor(() => app.provider.calls.length === 1);
      const waiting = [app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" }), app.transcribe({ token: app.tokens.patient, bytes: wav(), type: "audio/wav" })];
      await sleep(50);
      const busy = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assertError(busy, 503, "ASR_BUSY");
      assert.equal(busy.headers.get("retry-after"), "5");
      assert.equal(app.provider.calls.length, 1);
      release();
      const all = await Promise.all([first, ...waiting]);
      assert.deepEqual(all.map((r) => r.status), [200, 200, 200]);
      assert.equal(app.provider.peak, 1);
    } finally {
      await app.close();
    }
  });

  it("upstream timeout: 504 ASR_TIMEOUT, status false while the upstream request stays open, the slot held", async () => {
    const app = await startApp({ timeoutMs: 400 });
    try {
      let release!: () => void;
      app.provider.hold = new Promise((r) => (release = r));
      const r = await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      assertError(r, 504, "ASR_TIMEOUT");
      assert.deepEqual((await app.status(app.tokens.admin)).body.data, { available: false });
      // The next request waits for the open upstream request instead of starting a second one.
      const next = app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" });
      await sleep(100);
      assert.equal(app.provider.calls.length, 1);
      release();
      assert.equal((await next).status, 200);
      assert.equal(app.provider.peak, 1);
      assert.deepEqual((await app.status(app.tokens.admin)).body.data, { available: true });
    } finally {
      await app.close();
    }
  });

  it("a request still waiting at its deadline gets 503 ASR_UNAVAILABLE (Retry-After 15) and never goes upstream", async () => {
    const app = await startApp({ timeoutMs: 400 });
    try {
      let release!: () => void;
      app.provider.hold = new Promise((r) => (release = r));
      const first = app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      await waitFor(() => app.provider.calls.length === 1);
      const waited = await app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" });
      assertError(waited, 503, "ASR_UNAVAILABLE");
      assert.equal(waited.headers.get("retry-after"), "15");
      assertError(await first, 504, "ASR_TIMEOUT");
      release();
      await sleep(50);
      assert.equal(app.provider.calls.length, 1);
    } finally {
      await app.close();
    }
  });

  it("shutdown drain: waiting and new requests get 503 (Retry-After 10); the running one finishes in the grace", async () => {
    const app = await startApp({ shutdownGraceMs: 2000 });
    try {
      let release!: () => void;
      app.provider.hold = new Promise((r) => (release = r));
      const running = app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      await waitFor(() => app.provider.calls.length === 1);
      const waiting = app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" });
      await sleep(80);
      const drained = app.service.drain();
      const w = await waiting;
      assertError(w, 503, "ASR_UNAVAILABLE");
      assert.equal(w.headers.get("retry-after"), "10");
      const late = await app.transcribe({ token: app.tokens.patient, bytes: wav(), type: "audio/wav" });
      assertError(late, 503, "ASR_UNAVAILABLE");
      assert.deepEqual((await app.status(app.tokens.admin)).body.data, { available: false });
      release();
      assert.equal((await running).status, 200);
      await drained;
    } finally {
      await app.close();
    }
  });
});

describe("ASR API: the deadline starts on arrival, upload included", () => {
  it("a stalled upload is answered 503 (Retry-After 15) at its deadline, without waiting for the body", async () => {
    const app = await startApp({ timeoutMs: 400 });
    try {
      const r = await app.partialUpload(app.tokens.admin);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "ASR_UNAVAILABLE");
      assert.equal(r.headers["retry-after"], "15");
      assert.equal(r.headers.connection, "close");
      assert.equal(app.provider.calls.length, 0);
      assert.ok(logs.includes("[asr] transcribe failed: upload_timeout"));
    } finally {
      await app.close();
    }
  });

  it("answers the stalled upload at the deadline measured from arrival", async () => {
    const app = await startApp({ timeoutMs: 400 });
    try {
      const { answer } = app.rawUpload(app.tokens.admin, { contentLength: 5 * 1024 * 1024, chunks: [{ bytes: wav().subarray(0, 64) }] });
      const r = await answer;
      assert.equal(r.status, 503);
      assert.ok(r.elapsedMs >= 380 && r.elapsedMs < 1000, `answered after ${r.elapsedMs} ms`);
      // The place it held is free again.
      await sleep(20);
      assert.equal((await app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" })).status, 200);
    } finally {
      await app.close();
    }
  });

  it("a fetch client uploading too slowly gets the 503 itself, not a broken connection", async () => {
    const app = await startApp({ timeoutMs: 400 });
    try {
      const body = Buffer.concat([wav(), Buffer.alloc(2 * 1024 * 1024)]);
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset >= body.length) return controller.close();
          if (offset > 0) await sleep(50);
          controller.enqueue(new Uint8Array(body.subarray(offset, offset + 64 * 1024)));
          offset += 64 * 1024;
        },
      });
      const res = await fetch(`${app.base}/transcribe`, {
        method: "POST",
        headers: { Authorization: `Bearer ${app.tokens.admin}`, "Content-Type": "audio/wav", "Content-Length": String(body.length) },
        body: stream,
        duplex: "half",
      } as RequestInit);
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as Json).error.code, "ASR_UNAVAILABLE");
      assert.equal(res.headers.get("retry-after"), "15");
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("a slow upload uses up the deadline: 504 about 400 ms from arrival, not 400 ms after the upload", async () => {
    const app = await startApp({ timeoutMs: 400 });
    let release!: () => void;
    app.provider.hold = new Promise((r) => (release = r));
    try {
      const body = wav();
      const parts = 10;
      const size = Math.ceil(body.length / parts);
      const chunks = Array.from({ length: parts }, (_, i) => ({ bytes: body.subarray(i * size, (i + 1) * size), delayMs: i === 0 ? 0 : 30 }));
      const r = await app.rawUpload(app.tokens.admin, { contentLength: body.length, chunks }).answer; // upload ends ≈ 270 ms
      assert.equal(r.status, 504, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "ASR_TIMEOUT");
      assert.ok(r.elapsedMs >= 380 && r.elapsedMs < 600, `answered after ${r.elapsedMs} ms (upload ≈ 270 ms + 400 ms would be ≈ 670 ms)`);
    } finally {
      release();
      await app.close();
    }
  });

  it("an upload finishing after its deadline never reaches the provider", async () => {
    const app = await startApp({ timeoutMs: 300 });
    try {
      // The body ends at about 350 ms, just past the deadline; the server has already answered.
      const body = wav();
      const r = await app.rawUpload(app.tokens.admin, { contentLength: body.length, chunks: [{ bytes: body.subarray(0, 100) }, { bytes: body.subarray(100), delayMs: 350 }] }).answer.catch(() => undefined);
      if (r) assert.equal(r.status, 503);
      await sleep(100);
      assert.equal(app.provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });
});

describe("ASR API: one recording at a time per person (plan 81)", () => {
  it("a second recording from the same person is refused while the first runs; another person still gets in", async () => {
    const app = await startApp();
    let release!: () => void;
    app.provider.hold = new Promise((r) => (release = r));
    try {
      const first = app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      await waitFor(() => app.provider.calls.length === 1);
      const again = await app.partialUpload(app.tokens.admin);
      assert.equal(again.status, 503);
      assert.equal(again.body.error.code, "ASR_BUSY");
      const other = app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" });
      release();
      assert.deepEqual([(await first).status, (await other).status], [200, 200]);
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" })).status, 200, "free again afterwards");
    } finally {
      release();
      await app.close();
    }
  });

  it("hanging up doesn't free the person's place while their recording is still being transcribed", async () => {
    const app = await startApp();
    let release!: () => void;
    app.provider.hold = new Promise((r) => (release = r));
    try {
      const upload = app.rawUpload(app.tokens.admin, { contentLength: wav().length, chunks: [{ bytes: wav() }] });
      await waitFor(() => app.provider.calls.length === 1);
      upload.abort();
      await sleep(50);
      const again = await app.partialUpload(app.tokens.admin);
      assert.equal(again.status, 503);
      assert.equal(again.body.error.code, "ASR_BUSY");
      release();
      await sleep(50);
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" })).status, 200);
    } finally {
      release();
      await app.close();
    }
  });
});

describe("ASR API: upload memory", () => {
  it("at most 3 requests in progress: a 4th is refused ASR_BUSY before its body is read", async () => {
    const app = await startApp();
    try {
      const stalled = [app.tokens.admin, app.tokens.reception, app.tokens.patient].map((t) => app.rawUpload(t, { contentLength: 5 * 1024 * 1024, chunks: [{ bytes: wav().subarray(0, 64) }] }));
      await sleep(80);
      const r = await app.partialUpload(app.tokens.admin);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "ASR_BUSY");
      assert.equal(r.headers["retry-after"], "5");
      assert.ok(r.elapsedMs < 300, `answered before the body (${r.elapsedMs} ms)`);

      // A client that disconnects mid-upload frees its place.
      stalled[0]!.abort();
      await sleep(50);
      assert.equal((await app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" })).status, 200);
      for (const s of stalled) s.abort();
    } finally {
      await app.close();
    }
  });

  it("with one upstream and two waiting, a 4th is refused before its body is read", async () => {
    const app = await startApp();
    let release!: () => void;
    app.provider.hold = new Promise((r) => (release = r));
    try {
      const first = app.transcribe({ token: app.tokens.admin, bytes: wav(), type: "audio/wav" });
      await waitFor(() => app.provider.calls.length === 1);
      const waiting = [app.transcribe({ token: app.tokens.reception, bytes: wav(), type: "audio/wav" }), app.transcribe({ token: app.tokens.patient, bytes: wav(), type: "audio/wav" })];
      await sleep(80);
      const r = await app.partialUpload(app.tokens.admin);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "ASR_BUSY");
      release();
      assert.deepEqual((await Promise.all([first, ...waiting])).map((x) => x.status), [200, 200, 200]);
    } finally {
      release();
      await app.close();
    }
  });

  it("after shutdown starts, a new upload is refused (Retry-After 10) before its body is read", async () => {
    const app = await startApp();
    try {
      await app.service.drain();
      const r = await app.partialUpload(app.tokens.admin);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "ASR_UNAVAILABLE");
      assert.equal(r.headers["retry-after"], "10");
      assert.ok(r.elapsedMs < 300);
    } finally {
      await app.close();
    }
  });
});

describe("ASR status", () => {
  it("reports the health monitor", async () => {
    let healthy = false;
    const app = await startApp({ health: fixedHealth(() => healthy) });
    try {
      const r = await app.status(app.tokens.reception);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.deepEqual(Object.keys(r.body).sort(), ["data", "meta", "success"]);
      assert.deepEqual(r.body.data, { available: false });
      healthy = true;
      assert.deepEqual((await app.status(app.tokens.reception)).body.data, { available: true });
    } finally {
      await app.close();
    }
  });

  it("monitor: healthy after a fast probe; a probe slower than the window means unhealthy, is never aborted or doubled", async () => {
    let calls = 0;
    let answer!: (ok: boolean) => void;
    const slow = { health: () => (calls++, new Promise<boolean>((r) => (answer = r))) };
    const monitor = createAsrHealthMonitor({ provider: slow, intervalMs: 20, answerWindowMs: 60 });
    monitor.start();
    assert.equal(monitor.healthy(), false);
    await sleep(150);
    assert.equal(calls, 1, "no second probe while one is open");
    assert.equal(monitor.healthy(), false);
    answer(true); // answered, but too late to count
    await sleep(5);
    assert.equal(monitor.healthy(), false);
    await waitFor(() => calls === 2);
    answer(true);
    await sleep(5);
    assert.equal(monitor.healthy(), true);
    monitor.stop();
    assert.equal(monitor.healthy(), false);

    const down = createAsrHealthMonitor({ provider: { health: async () => false }, intervalMs: 20 });
    down.start();
    await sleep(30);
    assert.equal(down.healthy(), false);
    down.stop();
  });
});

describe("ASR logging", () => {
  it("logs only fixed codes: no transcript, user, path, audio or FFmpeg output", () => {
    assert.ok(logs.length > 0, "the failures above were logged");
    for (const line of [...logs, ...consoleLines]) {
      assert.match(line, /^\[asr\] (transcribe failed: [a-z0-9_]+|whisper-server failed: [a-z0-9_]+|ASR_RUNTIME_STUCK|temp sweep failed)$/, line);
      assert.equal(line.includes(SECRET_TEXT), false);
      for (const id of Object.values(USER)) assert.equal(line.includes(id), false);
      assert.equal(/[\\/]/.test(line), false, "no path");
    }
    for (const code of ["unsupported_type", "empty", "file_mismatch", "unreadable", "too_short", "too_long", "silent", "not_configured", "upstream_unavailable", "upstream_http_500", "queue_full", "timeout", "wait_timeout", "shutdown", "rate_limited", "surface_closed", "upload_timeout"]) {
      assert.ok(logs.includes(`[asr] transcribe failed: ${code}`), code);
    }
  });
});

async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}
