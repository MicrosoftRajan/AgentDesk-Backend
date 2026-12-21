/* Plan 79, Stage 4: audio validation, FFmpeg conversion, duration and silence checks, temp clean-up.
Every recording is generated here with FFmpeg (tones, silence, noise): no audio file is committed, and
no real speech is used. Needs `ffmpeg` on PATH (Homebrew locally; apt in the backend image). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { detectAudioKind, kindForContentType } from "../src/modules/asr/audio-signature";
import {
  ASR_TEMP_PREFIX,
  AudioError,
  ffmpegArgs,
  loudestFrameDbfs,
  prepareAudio,
  wavFromPcm,
  type AudioErrorCode,
  type PreprocessOptions,
} from "../src/modules/asr/audio-preprocess";
import { sweepStaleAsrTempDirs } from "../src/modules/asr/asr.sweeper";

let fixtures: string; // generated audio and fake binaries
let tmpRoot: string; // where prepareAudio makes its temp folders; must be empty after every test
const audio: Record<string, Buffer> = {};

function ffmpeg(...args: string[]) {
  execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "ignore" });
}
function fakeBinary(name: string, script: string): string {
  const file = path.join(fixtures, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}
const opts = (extra: Partial<PreprocessOptions> = {}): PreprocessOptions => ({ ffmpegPath: "ffmpeg", maxSeconds: 5, tmpRoot, ...extra });

async function rejectsWith(promise: Promise<unknown>, code: AudioErrorCode) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AudioError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

before(() => {
  fixtures = mkdtempSync(path.join(tmpdir(), "asr-fixtures-"));
  const out = (name: string) => path.join(fixtures, name);
  const tone = (seconds: number, rate = 48000) => ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${rate}:duration=${seconds}`];
  ffmpeg(...tone(2), "-ac", "2", out("tone.wav")); // 48 kHz stereo: must be converted
  ffmpeg(...tone(2), "-c:a", "aac", "-b:a", "64k", out("tone.m4a")); // index at the end: needs a seekable file
  ffmpeg(...tone(2), "-c:a", "libopus", out("tone.webm"));
  ffmpeg(...tone(2), "-c:a", "libopus", out("tone.ogg"));
  ffmpeg(...tone(5, 16000), out("five-seconds.wav"));
  ffmpeg(...tone(7), out("seven-seconds.wav"));
  ffmpeg(...tone(0.2), out("short.wav"));
  ffmpeg("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "2", out("silence.wav"));
  ffmpeg("-f", "lavfi", "-i", "anoisesrc=a=0.0005:d=2:r=16000", out("hiss.wav"));
  ffmpeg(...tone(2), "-af", "volume=-25dB", out("quiet.wav")); // loudest frame about −46 dBFS: still speech level
  ffmpeg("-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-c:v", "mpeg4", "-f", "mp4", out("no-audio.mp4"));
  for (const name of readdirSync(fixtures)) audio[name] = readFileSync(out(name));
});
after(() => rmSync(fixtures, { recursive: true, force: true }));

beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), "asr-tmproot-"));
});
afterEach(() => {
  assert.deepEqual(readdirSync(tmpRoot), [], "a temp folder was left behind");
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("audio signature", () => {
  it("detects the four containers from their bytes", () => {
    assert.equal(detectAudioKind(audio["tone.wav"]!), "wav");
    assert.equal(detectAudioKind(audio["tone.m4a"]!), "mp4");
    assert.equal(detectAudioKind(audio["tone.webm"]!), "webm");
    assert.equal(detectAudioKind(audio["tone.ogg"]!), "ogg");
    assert.equal(detectAudioKind(Buffer.from("ID3\x04 an mp3")), null);
    assert.equal(detectAudioKind(Buffer.from("RIFF")), null);
    assert.equal(detectAudioKind(new Uint8Array()), null);
  });

  it("accepts only the listed Content-Types, ignoring parameters and case", () => {
    assert.equal(kindForContentType("audio/webm;codecs=opus"), "webm");
    assert.equal(kindForContentType("Audio/X-M4A"), "mp4");
    for (const bad of [undefined, "", "audio/mpeg", "audio/flac", "application/octet-stream", "text/plain", "constructor", "__proto__"]) {
      assert.equal(kindForContentType(bad), null, String(bad));
    }
  });
});

describe("prepareAudio: conversion", () => {
  for (const [file, type] of [["tone.wav", "audio/wav"], ["tone.m4a", "audio/x-m4a"], ["tone.webm", "audio/webm;codecs=opus"], ["tone.ogg", "audio/ogg"]] as const) {
    it(`converts ${file} to 16 kHz mono 16-bit WAV`, async () => {
      const result = await prepareAudio(audio[file]!, type, opts());
      assert.ok(Math.abs(result.durationMs - 2000) <= 60, `duration ${result.durationMs}`);
      const wav = Buffer.from(result.wav);
      assert.equal(wav.toString("ascii", 0, 4), "RIFF");
      assert.equal(wav.toString("ascii", 8, 12), "WAVE");
      assert.equal(wav.readUInt16LE(20), 1); // PCM
      assert.equal(wav.readUInt16LE(22), 1); // mono
      assert.equal(wav.readUInt32LE(24), 16000);
      assert.equal(wav.readUInt16LE(34), 16);
      assert.equal(wav.readUInt32LE(40), wav.byteLength - 44);
      assert.equal(wav.readUInt32LE(4), wav.byteLength - 8);
    });
  }

  it("produces a WAV that FFmpeg itself reads back as 16 kHz mono s16", async () => {
    const result = await prepareAudio(audio["tone.m4a"]!, "audio/mp4", opts());
    const file = path.join(fixtures, "roundtrip.wav");
    writeFileSync(file, result.wav);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=sample_rate,channels,sample_fmt", "-of", "csv=p=0", file], { encoding: "utf8" });
    assert.equal(probe.trim(), "s16,16000,1");
  });

  it("accepts exactly the limit (5 s at maxSeconds 5)", async () => {
    const result = await prepareAudio(audio["five-seconds.wav"]!, "audio/wav", opts());
    assert.equal(result.durationMs, 5000);
  });

  it("accepts quiet speech-level audio", async () => {
    const result = await prepareAudio(audio["quiet.wav"]!, "audio/wav", opts());
    assert.ok(result.durationMs > 1900);
  });
});

describe("prepareAudio: rejections", () => {
  it("empty body", async () => {
    await rejectsWith(prepareAudio(new Uint8Array(), "audio/wav", opts()), "empty");
  });

  it("unsupported Content-Type, before anything touches the disk", async () => {
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/mpeg", opts()), "unsupported_type");
    await rejectsWith(prepareAudio(audio["tone.wav"]!, undefined, opts()), "unsupported_type");
  });

  it("bytes that aren't the container the Content-Type names", async () => {
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/ogg", opts()), "file_mismatch");
    await rejectsWith(prepareAudio(Buffer.from("just some text, not audio"), "audio/wav", opts()), "file_mismatch");
  });

  it("corrupted audio: a WAV header followed by garbage", async () => {
    const corrupt = Buffer.concat([Buffer.from("RIFF\x24\x00\x00\x00WAVEjunk", "latin1"), Buffer.alloc(2000, 0x5a)]);
    await rejectsWith(prepareAudio(corrupt, "audio/wav", opts()), "unreadable");
  });

  it("corrupted audio: a truncated M4A with no index", async () => {
    await rejectsWith(prepareAudio(audio["tone.m4a"]!.subarray(0, 4096), "audio/mp4", opts()), "unreadable");
  });

  it("an MP4 with no audio track", async () => {
    await rejectsWith(prepareAudio(audio["no-audio.mp4"]!, "audio/mp4", opts()), "unreadable");
  });

  it("over the duration limit is rejected, never cut short", async () => {
    await rejectsWith(prepareAudio(audio["seven-seconds.wav"]!, "audio/wav", opts()), "too_long");
  });

  it("under 0.3 s", async () => {
    await rejectsWith(prepareAudio(audio["short.wav"]!, "audio/wav", opts()), "too_short");
  });

  it("digital silence and faint hiss are refused as silent", async () => {
    await rejectsWith(prepareAudio(audio["silence.wav"]!, "audio/wav", opts()), "silent");
    await rejectsWith(prepareAudio(audio["hiss.wav"]!, "audio/wav", opts()), "silent");
  });
});

describe("prepareAudio: FFmpeg failures and resource limits", () => {
  it("FFmpeg missing or not executable → ffmpeg_unavailable", async () => {
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ ffmpegPath: path.join(fixtures, "does-not-exist") })), "ffmpeg_unavailable");
    const notExecutable = path.join(fixtures, "not-executable");
    writeFileSync(notExecutable, "#!/bin/sh\n");
    chmodSync(notExecutable, 0o644);
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ ffmpegPath: notExecutable })), "ffmpeg_unavailable");
  });

  it("a hung FFmpeg is killed at the time limit", async () => {
    const slow = fakeBinary("slow-ffmpeg", "sleep 30");
    const started = Date.now();
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ ffmpegPath: slow, timeoutMs: 300 })), "ffmpeg_timeout");
    assert.ok(Date.now() - started < 5000);
  });

  it("FFmpeg output past the cap is stopped as too_long", async () => {
    const spew = fakeBinary("spew-ffmpeg", "exec yes");
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ ffmpegPath: spew })), "too_long");
  });

  it("a shutdown abort kills FFmpeg at once; the temp folder is private while it runs", async () => {
    const slow = fakeBinary("slow-ffmpeg-2", "sleep 30");
    const controller = new AbortController();
    const running = prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ ffmpegPath: slow, signal: controller.signal }));
    await sleep(150);
    const [folder] = readdirSync(tmpRoot);
    assert.ok(folder?.startsWith(ASR_TEMP_PREFIX));
    assert.equal(statSync(path.join(tmpRoot, folder!)).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(path.join(tmpRoot, folder!)), ["input"]);
    assert.equal(statSync(path.join(tmpRoot, folder!, "input")).mode & 0o777, 0o600);
    controller.abort();
    await rejectsWith(running, "aborted");
    await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ signal: controller.signal })), "aborted");
  });

  it("FFmpeg gets only PATH: no secrets in its environment", async () => {
    const envFile = path.join(fixtures, "child-env.txt");
    const spy = fakeBinary("env-ffmpeg", `env > "${envFile}"\nexit 1`);
    process.env.ASR_TEST_SECRET = "do-not-pass-me";
    try {
      await rejectsWith(prepareAudio(audio["tone.wav"]!, "audio/wav", opts({ ffmpegPath: spy })), "unreadable");
    } finally {
      delete process.env.ASR_TEST_SECRET;
    }
    const seen = readFileSync(envFile, "utf8");
    assert.ok(!seen.includes("do-not-pass-me"));
    assert.ok(!/DATABASE_URL|JWT_SECRET|COHERE_API_KEY/.test(seen));
    assert.match(seen, /^PATH=/m);
  });

  it("FFmpeg arguments force the demuxer, allow only the file protocol and never name a client value", () => {
    const args = ffmpegArgs("/tmp/agentdesk-asr-x/input", "mp4", 60);
    assert.deepEqual(args.slice(args.indexOf("-protocol_whitelist"), args.indexOf("-protocol_whitelist") + 2), ["-protocol_whitelist", "file"]);
    assert.equal(args[args.indexOf("-f") + 1], "mov");
    assert.ok(args.indexOf("-protocol_whitelist") < args.indexOf("-i"), "input options come before -i");
    assert.equal(args[args.indexOf("-t") + 1], "61");
    assert.equal(args.at(-1), "pipe:1");
  });
});

describe("PCM helpers", () => {
  it("wavFromPcm writes a valid 44-byte header", () => {
    const wav = Buffer.from(wavFromPcm(Buffer.alloc(3200)));
    assert.equal(wav.byteLength, 44 + 3200);
    assert.equal(wav.readUInt32LE(28), 32000); // byte rate
    assert.equal(wav.readUInt16LE(32), 2); // block align
  });

  it("loudestFrameDbfs: silence is −Infinity, full scale is about 0 dBFS", () => {
    assert.equal(loudestFrameDbfs(Buffer.alloc(960)), -Infinity);
    const full = Buffer.alloc(960);
    for (let i = 0; i < 480; i++) full.writeInt16LE(i % 2 ? 32767 : -32768, i * 2);
    assert.ok(Math.abs(loudestFrameDbfs(full)) < 0.01);
  });
});

describe("stale temp folder sweeper", () => {
  it("removes only old agentdesk-asr-* directories, never links, files or other folders", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "asr-sweep-"));
    try {
      const old = Date.now() / 1000 - 3600;
      const make = (name: string) => {
        mkdirSync(path.join(root, name));
        return path.join(root, name);
      };
      utimesSync(make(`${ASR_TEMP_PREFIX}old`), old, old);
      make(`${ASR_TEMP_PREFIX}fresh`);
      utimesSync(make("someone-else-old"), old, old);
      const target = make("link-target");
      utimesSync(target, old, old);
      symlinkSync(target, path.join(root, `${ASR_TEMP_PREFIX}link`));
      writeFileSync(path.join(root, `${ASR_TEMP_PREFIX}file`), "x");

      assert.equal(await sweepStaleAsrTempDirs({ tmpRoot: root }), 1);
      assert.deepEqual(readdirSync(root).sort(), [`${ASR_TEMP_PREFIX}file`, `${ASR_TEMP_PREFIX}fresh`, `${ASR_TEMP_PREFIX}link`, "link-target", "someone-else-old"]);
      assert.equal(await sweepStaleAsrTempDirs({ tmpRoot: path.join(root, "missing") }), 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
