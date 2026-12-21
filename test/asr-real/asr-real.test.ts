/* Plan 79, Stage 6: opt-in check against a RUNNING whisper-server (`npm run test:asr`), like test:pg.
Not part of `npm test`.

Start it first: AgentDesk-AI/server/start-whisper-server.sh (listens on 127.0.0.1:8090), or set
ASR_TEST_URL. Needs macOS `say` (voices Samantha and Lekha) and `ffmpeg`.

The speech is made here at run time from made-up phrases and a made-up doctor; no recording is
committed and no real patient is involved. Text-to-speech audio is clean but unnatural, so checks look
for keywords, never exact text. Every request goes through the real API: token, role, upload,
FFmpeg, the queue, the whisper-server adapter and the transcript clean-up. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createApp } from "../../src/app";
import { createAsrService } from "../../src/modules/asr/asr.service";
import { createWhisperServerProvider } from "../../src/services/asr/whisper-server.adapter";
import { signAccessToken } from "../../src/utils/jwt";
import { FakeAuthRepository } from "../helpers/fake-auth-repository";

const ASR_URL = process.env.ASR_TEST_URL ?? "http://127.0.0.1:8090";
const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date();

const SAMPLES = [
  {
    name: "English (Samantha), M4A",
    voice: "Samantha",
    text: "Please book an appointment with Doctor Kalpana Rao tomorrow at ten in the morning.",
    format: "m4a",
    language: "en",
    expectLanguage: "en",
    keywords: ["appointment", "tomorrow", "rao", "kalpana", "ten", "10", "morning"],
    minHits: 3,
  },
  {
    name: "Hindi (Lekha), WebM, language=hi",
    voice: "Lekha",
    text: "कल सुबह दस बजे डॉक्टर कल्पना राव के साथ अपॉइंटमेंट बुक कीजिए",
    format: "webm",
    language: "hi",
    expectLanguage: "hi",
    keywords: ["कल", "सुबह", "दस", "बजे", "राव", "बुक", "साथ"],
    minHits: 3,
  },
  {
    name: "Hindi (Lekha), WebM, language=auto",
    voice: "Lekha",
    text: "कल सुबह दस बजे डॉक्टर कल्पना राव के साथ अपॉइंटमेंट बुक कीजिए",
    format: "webm",
    language: "auto",
    expectLanguage: undefined,
    keywords: ["कल", "सुबह", "दस", "बजे", "राव", "बुक", "साथ", "kal", "subah", "baje"],
    minHits: 2,
  },
  {
    name: "Hinglish (Lekha), WAV, language=auto",
    voice: "Lekha",
    text: "Kal subah das baje doctor Kalpana Rao ke saath appointment book karo.",
    format: "wav",
    language: "auto",
    expectLanguage: undefined,
    keywords: ["kal", "subah", "baje", "appointment", "book", "rao", "कल", "बजे", "अपॉइंटमेंट", "अपोइंटमेंट", "बुक", "राव"],
    minHits: 2,
  },
] as const;

let dir: string;
let tmpRoot: string;
let base: string;
let token: string;
let close: () => Promise<void>;
const lines: string[] = [];
const audio = new Map<string, Buffer>();

before(async () => {
  const health = await fetch(`${ASR_URL}/health`).catch(() => undefined);
  assert.equal(health?.status, 200, `whisper-server isn't answering at ${ASR_URL}/health. Start AgentDesk-AI/server/start-whisper-server.sh first.`);

  dir = mkdtempSync(path.join(tmpdir(), "asr-real-"));
  tmpRoot = mkdtempSync(path.join(tmpdir(), "asr-real-tmp-"));
  for (const s of SAMPLES) {
    const aiff = path.join(dir, `${s.name.replace(/\W+/g, "-")}.aiff`);
    execFileSync("say", ["-v", s.voice, "-o", aiff, s.text]);
    const out = aiff.replace(/\.aiff$/, `.${s.format}`);
    const codec = s.format === "m4a" ? ["-c:a", "aac", "-b:a", "64k"] : s.format === "webm" ? ["-c:a", "libopus"] : ["-ar", "48000"];
    execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", aiff, ...codec, out], { stdio: "ignore" });
    audio.set(s.name, readFileSync(out));
  }

  const service = createAsrService({
    provider: createWhisperServerProvider({ baseUrl: ASR_URL }),
    ffmpegPath: "ffmpeg",
    maxSeconds: 60,
    timeoutMs: 60_000,
    patientSurface: () => true,
    tmpRoot,
    log: (line) => lines.push(line),
  });
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    asr: { service, log: (line) => lines.push(line) },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/asr`;
  token = await signAccessToken({ userId: "e0000000-0000-4000-8000-00000000000e", role: "receptionist" }, SECRET, 900, NOW);
  close = async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  };
});

after(async () => {
  await close?.();
  rmSync(dir, { recursive: true, force: true });
  rmSync(tmpRoot, { recursive: true, force: true });
});

const TYPES = { m4a: "audio/mp4", webm: "audio/webm", wav: "audio/wav" } as const;

describe("real whisper-server, synthetic speech", () => {
  it("the status route answers (shape only: the health monitor is not started here)", async () => {
    const res = await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { data: { available: boolean } };
    // The health monitor isn't started in this test (no start()), so only the route's shape is checked.
    assert.equal(res.status, 200);
    assert.equal(typeof body.data.available, "boolean");
  });

  for (const s of SAMPLES) {
    it(s.name, async (t) => {
      const started = Date.now();
      const res = await fetch(`${base}/transcribe?language=${s.language}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": TYPES[s.format] },
        body: new Uint8Array(audio.get(s.name)!),
      });
      const body = (await res.json()) as { data: { transcript: string; language: string; durationMs: number; flags: { possibleRepetition: boolean }; reviewRequired: boolean } };
      const ms = Date.now() - started;
      assert.equal(res.status, 200, JSON.stringify(body));
      const { transcript, language, durationMs, reviewRequired } = body.data;
      t.diagnostic(`${ms} ms for ${durationMs} ms of audio; language ${language}; transcript: ${transcript}`);
      assert.equal(reviewRequired, true);
      assert.ok(transcript.length > 0);
      assert.equal(transcript, transcript.normalize("NFC").trim());
      assert.equal(/\uFFFD/.test(transcript), false);
      if (s.expectLanguage) assert.equal(language, s.expectLanguage);
      if (s.expectLanguage === "hi") assert.match(transcript, /[\u0900-\u097F]/, "Devanagari kept");
      const lower = transcript.toLocaleLowerCase();
      const hits = s.keywords.filter((k) => lower.includes(k.toLocaleLowerCase()));
      assert.ok(hits.length >= s.minHits, `keywords found: ${hits.join(", ") || "none"}`);
    });
  }

  it("left no temp folder and logged nothing but fixed codes", () => {
    assert.deepEqual(readdirSync(tmpRoot), []);
    for (const line of lines) assert.match(line, /^\[asr\] (transcribe failed|whisper-server failed): [a-z0-9_]+$/);
  });
});
