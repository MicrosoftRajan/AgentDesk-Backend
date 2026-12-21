/* Plan 79, Stage 5: SIGTERM with a transcription in progress, through the real startServer.

The fixture's provider never answers (whisper-server stuck on a request). On SIGTERM the ASR drain
starts first; the running request gets its grace (500 ms here, 6 s in production), then the caller gets
503 ASR_UNAVAILABLE with Retry-After 10, the HTTP server closes and the process exits 0, well before the
10 s forced exit. The open upstream call is never aborted: it ends with the process. Needs `ffmpeg`. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { signAccessToken } from "../src/utils/jwt";

const SECRET = "test-secret-that-is-long-enough-0123456789";
const NOW = new Date();
const ADMIN = "f0000000-0000-4000-8000-00000000000f";
const FIXTURE = path.join(__dirname, "fixtures", "asr-shutdown-server.ts");

function toneWav(): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "asr-shutdown-"));
  try {
    const file = path.join(dir, "tone.wav");
    execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", file], { stdio: "ignore" });
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ASR shutdown (real startServer, SIGTERM)", () => {
  /* 500 ms keeps the usual run fast; the production grace (6 s) checks the plan's timeline: the
  caller is answered at T+6 s and the server has closed before T+7 s, well before the 10 s forced exit. */
  for (const grace of [{ ms: 500, env: { FIXTURE_GRACE_MS: "500" }, exitBy: 5000 }, { ms: 6000, env: {}, exitBy: 7000 }]) {
  it(`answers the running caller 503 after the grace (${grace.ms} ms) and exits 0 before the forced exit`, async () => {
    const child = spawn(process.execPath, ["--import", "tsx", FIXTURE], {
      env: { PATH: process.env.PATH, FIXTURE_JWT_SECRET: SECRET, FIXTURE_NOW: NOW.toISOString(), ...grace.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

    try {
      const port = await until(() => /fixture: port (\d+)/.exec(stdout)?.[1], 15_000);
      const token = await signAccessToken({ userId: ADMIN, role: "admin" }, new TextEncoder().encode(SECRET), 900, NOW);
      const base = `http://127.0.0.1:${port}/api/v1/asr`;

      const running = fetch(`${base}/transcribe`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" }, body: new Uint8Array(toneWav()) });
      await until(() => (stdout.includes("fixture: upstream call 1") ? true : undefined), 10_000);

      const started = Date.now();
      child.kill("SIGTERM");
      const res = await running;
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "10");
      assert.equal(body.success, false);
      assert.equal(body.error.code, "ASR_UNAVAILABLE");

      const answeredAfter = Date.now() - started;
      const code = await exited;
      const exitedAfter = Date.now() - started;
      assert.equal(code, 0, `exit code; stderr: ${stderr}`);
      assert.ok(answeredAfter >= grace.ms - 50, `answered after the grace (${answeredAfter} ms)`);
      // The client's keep-alive connection must not hold shutdown open (undici keeps it ~3 s).
      assert.ok(exitedAfter - answeredAfter < 1500, `exited soon after answering (${answeredAfter} → ${exitedAfter} ms)`);
      assert.ok(exitedAfter < grace.exitBy, `closed by ${grace.exitBy} ms, before the 10 s forced exit (${exitedAfter} ms)`);
      assert.match(stdout, /SIGTERM received, shutting down/);
      assert.match(stdout, /Shutdown complete/);
      assert.equal(stdout.includes("fixture: upstream call 2"), false);
      // Nothing sensitive: only the fixed shutdown lines and the one ASR code.
      assert.equal(stderr.trim(), "[asr] transcribe failed: shutdown");
      assert.equal(/agentdesk-asr-|\/tmp|\/var\/folders/.test(stdout + stderr), false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
  }
});

async function until<T>(read: () => T | undefined, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("timed out waiting for the fixture");
    await sleep(20);
  }
}
