/* Plan 89: AgentDesk-AI/server/start-llama-server.sh refuses to start unsafely. A fake llama-server
records its arguments, so no model is loaded and nothing listens. Skipped where AgentDesk-AI/ isn't
present. The real server is checked by `npm run test:llm`. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const SCRIPT = path.resolve(__dirname, "../../AgentDesk-AI/server/start-llama-server.sh");
const present = existsSync(SCRIPT);
let dir: string;
let bin: string;

function run(env: Record<string, string>, args: string[] = []) {
  const r = spawnSync("bash", [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "", LLAMA_SERVER_BIN: bin, ...env }, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr };
}
const started = () => existsSync(path.join(dir, "args"));

describe("start-llama-server.sh", { skip: present ? false : "AgentDesk-AI/ is not in this checkout" }, () => {
  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "llm-start-"));
    bin = path.join(dir, "llama-server");
    writeFileSync(bin, `#!/bin/sh\necho "$@" > "${path.join(dir, "args")}"\n`);
    chmodSync(bin, 0o755);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses any argument, so a public host, tools or a prompt log can't be passed (exit 2)", () => {
    for (const args of [["--host", "0.0.0.0"], ["--tools", "all"], ["--log-prompts-dir", "/tmp/x"], ["-v"]]) assert.equal(run({}, args).code, 2, args.join(" "));
    assert.equal(started(), false);
  });

  it("refuses a missing binary and a missing model (exit 1)", () => {
    assert.match(run({ LLAMA_SERVER_BIN: path.join(dir, "missing") }).stderr, /llama-server not found/);
    const r = run({ LLM_MODEL_PATH: path.join(dir, "Qwen3-4B-Q4_K_M.gguf") });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Model file not found/);
  });

  it("refuses a model whose checksum doesn't match, and one with no listed checksum (exit 1)", () => {
    const wrong = path.join(dir, "Qwen3-4B-Q4_K_M.gguf");
    writeFileSync(wrong, "not the model");
    const mismatch = run({ LLM_MODEL_PATH: wrong });
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.stderr, /Checksum mismatch/);
    const unknown = path.join(dir, "other.gguf");
    writeFileSync(unknown, "x");
    const r = run({ LLM_MODEL_PATH: unknown });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /No checksum/);
    assert.equal(started(), false, "llama-server was never started");
  });

  it("takes a context of 4096 or 2048 and nothing else (exit 2)", () => {
    for (const LLM_CONTEXT of ["8192", "0", "4096 --host 0.0.0.0", "abc"]) assert.equal(run({ LLM_CONTEXT }).code, 2, LLM_CONTEXT);
    assert.match(readFileSync(SCRIPT, "utf8"), /CONTEXT="\$\{LLM_CONTEXT:-4096\}"/);
    assert.equal(started(), false);
  });

  it("starts with fixed, safe settings and an empty environment (checked in the script itself)", () => {
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    assert.match(code, /exec \/usr\/bin\/env -i HOME=\S+ PATH=\S+ "\$BIN"/);
    for (const flag of ["--host 127.0.0.1", "--port 8080", "--ctx-size \"$CONTEXT\"", "--parallel 1", "--cache-ram 0", "--reasoning off", "--cors-origins localhost,http://host.docker.internal:8080 ", "--no-ui", "--no-slots", "--offline", "--log-verbosity 3"]) {
      assert.ok(code.includes(` ${flag}`), flag);
    }
    const command = code.slice(code.indexOf("exec /usr/bin/env"));
    for (const bad of ["0.0.0.0", "--tools", "--agent", "--log-prompts-dir", "--log-file", "--slot-save-path", "--props", " -v "]) assert.equal(command.includes(bad), false, bad);
  });
});
