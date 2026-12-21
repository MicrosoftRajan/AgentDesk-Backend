/* Plan 79, Stage 6: AgentDesk-AI/server/start-whisper-server.sh refuses to start unsafely (brief case 12:
a missing model makes the script exit with an error, so the API answers 503).

The script lives in AgentDesk-AI/, which Stage 7 takes out of this repository; the test is skipped
where that folder isn't present. A fake whisper-server binary records its arguments, so no model is
ever loaded and nothing listens. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const SCRIPT = path.resolve(__dirname, "../../AgentDesk-AI/server/start-whisper-server.sh");
const present = existsSync(SCRIPT);
let dir: string;
let bin: string;

function run(env: Record<string, string>, args: string[] = []) {
  const r = spawnSync("bash", [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "", WHISPER_SERVER_BIN: bin, ...env }, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr };
}

describe("start-whisper-server.sh", { skip: present ? false : "AgentDesk-AI/ is not in this checkout" }, () => {
  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "asr-start-"));
    bin = path.join(dir, "whisper-server");
    writeFileSync(bin, `#!/bin/sh\necho "$@" > "${path.join(dir, "args")}"\n`);
    chmodSync(bin, 0o755);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses any argument, so a public host or --convert can't be passed (exit 2)", () => {
    for (const args of [["--host", "0.0.0.0"], ["--convert"], ["--public", "x"]]) assert.equal(run({}, args).code, 2, args.join(" "));
    assert.equal(existsSync(path.join(dir, "args")), false);
  });

  it("refuses a missing model (exit 1), so the backend's /status stays unavailable", () => {
    const r = run({ WHISPER_MODEL_PATH: path.join(dir, "ggml-large-v3-turbo-q5_0.bin") });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Model file not found/);
  });

  it("refuses a model whose checksum doesn't match, and a model with no listed checksum (exit 1)", () => {
    const wrong = path.join(dir, "ggml-large-v3-turbo-q5_0.bin");
    writeFileSync(wrong, "not the model");
    assert.match(run({ WHISPER_MODEL_PATH: wrong }).stderr, /Checksum mismatch/);
    const unknown = path.join(dir, "ggml-other.bin");
    writeFileSync(unknown, "x");
    const r = run({ WHISPER_MODEL_PATH: unknown });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /No checksum/);
    assert.equal(existsSync(path.join(dir, "args")), false, "whisper-server was never started");
  });

  it("refuses a bad thread count and a missing binary (exit 1)", () => {
    const model = path.join(dir, "ggml-large-v3-turbo-q5_0.bin");
    writeFileSync(model, "x");
    assert.equal(run({ WHISPER_MODEL_PATH: model, WHISPER_THREADS: "0" }).code, 1);
    assert.equal(run({ WHISPER_MODEL_PATH: model, WHISPER_SERVER_BIN: path.join(dir, "missing") }).code, 1);
  });

  it("starts whisper-server only on 127.0.0.1:8090 (checked in the script itself)", () => {
    const text = readFileSync(SCRIPT, "utf8");
    assert.match(text, /exec "\$BIN" -m "\$MODEL" --host 127\.0\.0\.1 --port 8090 /);
    assert.equal(/0\.0\.0\.0/.test(text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n")), false);
  });
});
