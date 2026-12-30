/* Plan 105: Whisper and Qwen are never in memory together. First the manager and the gate with models that exist only
in this file, then the process handling with small real programs. No real model is loaded. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseAiEnv } from "../src/config/ai-env";
import { createAsrService } from "../src/modules/asr/asr.service";
import { cleanUpLeftovers, launchModel, leftovers, MODELS, portOpen, type ModelName, type ModelProcess, type ModelSpec } from "../src/services/ai-runtime/model-process";
import type { Sample } from "../src/services/ai-runtime/memory";
import { createModelManager, type ManagerOptions, type RuntimeEvent } from "../src/services/ai-runtime/resource-manager";
import { isAsrError, type AsrProvider, type AsrResult } from "../src/services/asr/provider";
import { createModelGate } from "../src/services/llm/one-at-a-time";
import { isLlmError, LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "../src/services/llm/provider";
import { createLocalRuntime } from "../src/services/llm/select";

const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (isLlmError(e) || isAsrError(e) ? e.code : String(e)));
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail(`never happened: ${what}`);
};
const sampleOf = (over: Partial<Sample> = {}): Sample => ({ at: Date.now(), swapGb: 1, freePercent: 60, footprintGb: null, cpuPercent: null, ...over });
const request = (signal: AbortSignal = new AbortController().signal): LlmRequest => ({ system: "s", messages: [{ role: "user", content: "x" }], mode: { kind: "json_object" }, maxTokens: 10, temperature: 0, signal });

/* A computer with two pretend models. */
function setup(options: Partial<ManagerOptions> & { loadMs?: number; maxWaiting?: number } = {}) {
  const world = {
    inMemory: new Set<ModelName>(), most: 0, launched: [] as ModelName[], events: [] as RuntimeEvent[], sample: sampleOf(),
    failStart: 0, unstoppable: false, answerMs: 1, stops: 0, last: undefined as (ModelProcess & { crash(): void }) | undefined,
  };
  const launch = (name: ModelName) => {
    world.launched.push(name);
    world.inMemory.add(name);
    world.most = Math.max(world.most, world.inMemory.size);
    let alive = true;
    const listeners: Array<() => void> = [];
    const end = () => {
      if (!alive) return;
      alive = false;
      world.inMemory.delete(name);
      for (const l of listeners) l();
    };
    const fails = world.failStart > 0 && world.failStart-- > 0;
    const model = {
      name, pid: 1, alive: () => alive, crash: end, killNow: end,
      async ready() {
        for (const t = Date.now(); Date.now() - t < (options.loadMs ?? 1); ) {
          await sleep(1);
          if (!alive) throw new Error("ended");
        }
        if (fails) throw new Error("no start");
        return 1;
      },
      async stop() {
        world.stops++;
        await sleep(1);
        if (world.unstoppable) return false;
        end();
        return true;
      },
      onExit: (l: () => void) => void listeners.push(l),
    };
    world.last = model;
    return model;
  };
  const manager = createModelManager({ idleMs: 60_000, launch, sample: async () => world.sample, onEvent: (e) => world.events.push(e), recheckMs: 10, pauseMs: 60, watchMs: 5, ...options });
  const gate = createModelGate(options.maxWaiting ?? 2, manager);
  const needs = (name: ModelName) => assert.deepEqual([...world.inMemory], [name], "exactly the right model is loaded");
  /* Like a real request: it fails when its model goes away. */
  const answer = async (name: ModelName, signal?: AbortSignal) => {
    needs(name);
    for (const t = Date.now(); Date.now() - t < world.answerMs; ) {
      await sleep(1);
      if (signal?.aborted) throw new LlmError("aborted");
      if (!world.inMemory.has(name)) return false;
    }
    needs(name);
    return true;
  };
  const llm: LlmProvider = {
    id: "local", model: "m", caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false },
    async complete(req) {
      if (!(await answer("qwen", req.signal))) throw new LlmError("network");
      return { turn: { kind: "json", value: {} } } as LlmResult;
    },
  };
  const asr: AsrProvider = {
    id: "fake", health: async () => true,
    async transcribe() {
      if (!(await answer("whisper"))) throw new (await import("../src/services/asr/provider")).AsrError("unavailable");
      return { text: "t", language: "en", latencyMs: 1 } satisfies AsrResult;
    },
  };
  const speech = gate.speech(asr);
  return { world, manager, gate, clinic: gate.model(llm, "clinic"), patient: gate.model(llm, "patient"), speech, hear: (signal?: AbortSignal) => speech.transcribe({ wav: new Uint8Array(1), language: "en", signal }) };
}
const open: Array<ReturnType<typeof setup>> = [];
const make = (options?: Parameters<typeof setup>[0]) => {
  const s = setup(options);
  open.push(s);
  return s;
};
afterEach(async () => {
  for (const s of open.splice(0)) {
    s.world.unstoppable = false;
    await s.manager.close();
  }
});

describe("one model in memory at a time (plan 105)", () => {
  for (const idleMs of [0, 3, 60_000])
    it(`never two, over 300 random requests with ${idleMs} ms idle time`, async () => {
      const s = make({ idleMs, maxWaiting: 400 });
      let seed = 7 + idleMs;
      const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
      const all: Array<Promise<string>> = [];
      for (let i = 0; i < 300; i++) {
        const r = random();
        if (r < 0.05) s.world.last?.crash();
        all.push(code(r < 0.25 ? s.hear() : r < 0.6 ? s.patient.complete(request()) : s.clinic.complete(request())));
        if (random() < 0.4) await sleep(Math.floor(random() * 8));
      }
      const results = await Promise.all(all);
      assert.equal(s.world.most, 1);
      const bad = results.filter((r) => !["ok", "network", "unavailable"].includes(r));
      assert.deepEqual(bad, []);
      assert.ok(results.filter((r) => r === "ok").length > 200);
      assert.ok(s.world.launched.includes("whisper") && s.world.launched.includes("qwen"));
    });
  it("text never loads Whisper, and Qwen stays for the next message", async () => {
    const s = make();
    assert.deepEqual([s.manager.state(), s.manager.available()], ["IDLE", true]);
    for (let i = 0; i < 3; i++) for (const who of [s.clinic, s.patient]) await who.complete(request());
    assert.deepEqual([s.world.launched, s.manager.loaded()], [["qwen"], "qwen"]);
    await until(() => s.manager.state() === "READY", "ready");
  });
  it("after a recording Whisper is gone, and Qwen is loaded for the reviewed text", async () => {
    const s = make();
    assert.equal((await s.hear()).text, "t");
    await until(() => s.manager.loaded() === "qwen" && s.manager.state() === "READY", "Qwen ready");
    await s.clinic.complete(request());
    assert.deepEqual(s.world.launched, ["whisper", "qwen"]);
  });
  it("a recording stops a waiting Qwen at once", async () => {
    const s = make();
    await s.clinic.complete(request());
    await s.hear();
    assert.deepEqual(s.world.launched.slice(0, 2), ["qwen", "whisper"]);
    assert.equal(s.world.most, 1);
  });
  it("Qwen stops after the idle time; with 0, after the message, and nothing is loaded ahead", async () => {
    const s = make({ idleMs: 20 });
    await s.clinic.complete(request());
    await until(() => s.world.inMemory.size === 0 && s.manager.state() === "IDLE", "idle stop");
    const strict = make({ idleMs: 0 });
    await strict.clinic.complete(request());
    await until(() => strict.world.inMemory.size === 0, "stop after the message");
    await strict.hear();
    await until(() => strict.world.inMemory.size === 0 && strict.manager.state() === "IDLE", "stop after the recording");
    assert.deepEqual(strict.world.launched, ["qwen", "whisper"]);
  });
  it("a message that arrives while the idle stop runs waits for it and is answered", async () => {
    const s = make({ idleMs: 5 });
    for (let i = 0; i < 30; i++) {
      assert.equal(await code(s.clinic.complete(request())), "ok");
      await sleep(3 + (i % 5));
    }
    assert.equal(s.world.most, 1);
  });
});

describe("when something goes wrong (plan 105)", () => {
  it("a model that can't be stopped blocks every other load until it is gone", async () => {
    const s = make();
    await s.clinic.complete(request());
    s.world.unstoppable = true;
    assert.equal(await code(s.hear()), "unavailable");
    assert.deepEqual([s.manager.available(), s.world.launched, s.world.most], [false, ["qwen"], 1]);
    await sleep(40); // also while it is being checked again
    assert.equal(await code(s.clinic.complete(request())), "network");
    assert.equal(await code(s.hear()), "unavailable");
    assert.deepEqual([s.world.launched, s.world.events.filter((e) => e.event === "stuck").length], [["qwen"], 1]);
    s.world.unstoppable = false;
    await until(() => s.manager.state() === "IDLE" && s.manager.available(), "recovered");
    assert.equal(await code(s.hear()), "ok");
    assert.equal(s.world.most, 1);
  });
  it("a failed start fails that request only; three in a row give a pause", async () => {
    const s = make();
    s.world.failStart = 1;
    assert.equal(await code(s.clinic.complete(request())), "network");
    assert.equal(await code(s.clinic.complete(request())), "ok");
    await s.hear();
    await until(() => s.manager.state() === "READY", "ready");
    s.world.last!.crash();
    s.world.failStart = 3;
    for (let i = 0; i < 3; i++) assert.equal(await code(s.clinic.complete(request())), "network");
    const before = s.world.launched.length;
    assert.equal(s.manager.available(), false);
    assert.equal(await code(s.clinic.complete(request())), "network");
    assert.equal(s.world.launched.length, before, "nothing is started during the pause");
    await sleep(70);
    assert.equal(await code(s.clinic.complete(request())), "ok");
  });
  it("a crash while answering fails that request once, and the next one loads the model again", async () => {
    const s = make();
    s.world.answerMs = 30;
    const first = code(s.clinic.complete(request()));
    await until(() => s.manager.state() === "PROCESSING", "processing");
    s.world.last!.crash();
    assert.equal(await first, "network");
    assert.equal(await code(s.clinic.complete(request())), "ok");
    assert.deepEqual(s.world.launched, ["qwen", "qwen"]);
  });
  it("a crash while idle is cleaned up by itself", async () => {
    const s = make();
    await s.clinic.complete(request());
    await until(() => s.manager.state() === "READY", "ready");
    s.world.last!.crash();
    await until(() => s.manager.state() === "IDLE", "idle again");
    assert.equal(s.manager.available(), true);
  });
  it("too little memory, or an unknown amount: nothing is loaded, and it isn't the model's failure", async () => {
    const s = make();
    for (const freePercent of [24, null]) {
      s.world.sample = sampleOf({ freePercent });
      assert.equal(await code(s.clinic.complete(request())), "busy");
    }
    assert.deepEqual([s.world.launched, s.manager.available()], [[], true]);
  });
  it("memory running low ends the model, not the server", async () => {
    const s = make();
    s.world.answerMs = 500;
    const running = code(s.clinic.complete(request()));
    await until(() => s.manager.state() === "PROCESSING", "processing");
    s.world.sample = sampleOf({ swapGb: 2.6 });
    assert.equal(await running, "network");
    s.world.answerMs = 1;
    assert.equal(await code(s.clinic.complete(request())), "ok");
    assert.ok(s.world.events.some((e) => e.event === "low_memory"));
  });
  it("time runs out while loading: the caller is answered at once and the next one uses the model", async () => {
    const s = make({ loadMs: 60 });
    const began = Date.now();
    assert.equal(await code(s.clinic.complete(request(AbortSignal.timeout(10)))), "busy");
    assert.ok(Date.now() - began < 50);
    assert.equal(await code(s.clinic.complete(request())), "ok");
    assert.deepEqual(s.world.launched, ["qwen"]);
  });
  it("a full queue refuses, and time running out while waiting frees the place", async () => {
    const s = make({ loadMs: 30 });
    const first = code(s.clinic.complete(request()));
    const [quick, patient] = [new AbortController(), code(s.patient.complete(request()))];
    const second = code(s.clinic.complete(request(quick.signal)));
    assert.equal(await code(s.clinic.complete(request())), "busy");
    quick.abort();
    assert.equal(await second, "busy");
    const third = code(s.clinic.complete(request()));
    assert.deepEqual(await Promise.all([first, patient, third]), ["ok", "ok", "ok"]);
  });
  it("stopping or loading a model ahead takes nobody's place: three people still fit, a fourth doesn't", async () => {
    for (const idleMs of [0, 60_000]) {
      const s = make({ idleMs, loadMs: 30 });
      if (idleMs === 0) await s.clinic.complete(request()); // Qwen is being stopped now
      else await s.hear(); // Whisper is being stopped and Qwen loaded
      const all = [s.clinic, s.patient, s.clinic, s.clinic].map((who) => code(who.complete(request())));
      assert.deepEqual(await Promise.all(all), ["ok", "ok", "ok", "busy"], `idle ${idleMs}`);
      assert.equal(s.world.most, 1);
    }
  });
  it("an overdue recording ends Whisper, which frees the turn", async () => {
    const s = make();
    s.world.answerMs = 5_000;
    const overdue = new AbortController();
    const recording = code(s.hear(overdue.signal));
    await until(() => s.manager.state() === "PROCESSING", "processing");
    overdue.abort();
    assert.equal(await recording, "unavailable");
    s.world.answerMs = 1;
    assert.equal(await code(s.clinic.complete(request())), "ok");
  });
  it("bad audio never loads a model", async () => {
    const s = make();
    const service = createAsrService({ provider: s.speech, ffmpegPath: "ffmpeg", maxSeconds: 60, timeoutMs: 5_000, patientSurface: () => true, log: () => {} });
    await assert.rejects(service.transcribe("audio/wav", new Uint8Array(20), "en"));
    await assert.rejects(service.transcribe("text/plain", new Uint8Array(20), "en"));
    assert.deepEqual(s.world.launched, []);
  });
});

describe("shutdown (plan 105)", () => {
  const env = parseAiEnv({ LOCAL_LLM_URL: "http://127.0.0.1:8080", LOCAL_LLM_MODEL: "qwen3-4b", DATABASE_URL: "postgres://app:pw@127.0.0.1:5432/x" }).local!;
  const runtimeWith = (s: ReturnType<typeof setup>, graceMs = 20) =>
    createLocalRuntime(env, { manager: s.manager, graceMs, monitor: () => ({ start: () => assert.fail("no health check for managed models"), stop: () => undefined, healthy: () => false }), fetchImpl: (async () => { await sleep(s.world.answerMs); throw new TypeError("fetch failed"); }) as typeof fetch });

  it("while idle, loading, answering, and with a model that can't be stopped", async () => {
    for (const phase of ["IDLE", "LOADING", "PROCESSING"] as const) {
      const s = make({ loadMs: phase === "LOADING" ? 5_000 : 1 });
      s.world.answerMs = 300;
      const runtime = runtimeWith(s);
      runtime.start();
      assert.equal(runtime.staff.healthy!(), true);
      const running = phase === "IDLE" ? undefined : code(runtime.staff.provider.complete(request()));
      await until(() => s.manager.state() === phase, phase);
      const began = Date.now();
      await runtime.drain();
      assert.ok(Date.now() - began < 1_500, phase);
      assert.deepEqual([s.world.inMemory.size, runtime.staff.healthy!()], [0, false], phase);
      if (running) assert.notEqual(await running, "ok");
      assert.notEqual(await code(runtime.patients.provider.complete(request())), "ok");
      assert.equal(s.world.inMemory.size, 0);
    }
    const stuck = make();
    stuck.world.answerMs = 1;
    const runtime = runtimeWith(stuck);
    await code(runtime.staff.provider.complete(request()));
    stuck.world.unstoppable = true;
    await assert.rejects(runtime.drain(), /couldn't be stopped/);
    stuck.manager.killNow();
    assert.equal(stuck.world.inMemory.size, 0);
  });
  it("messages get longer only when the server loads the model itself", () => {
    const s = make();
    assert.equal(runtimeWith(s).turnBudgetMs, 60_000);
    assert.equal(createLocalRuntime(env, { monitor: () => ({ start() {}, stop() {}, healthy: () => true }) }).turnBudgetMs, undefined);
  });
});

/* ---- Real processes -------------------------------------------------------------------------------- */

const freePort = async () => {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address() as AddressInfo;
  s.close();
  await once(s, "close");
  return port;
};
const exists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("model processes (plan 105)", () => {
  let dir: string;
  const pids: number[] = [];
  before(() => void (dir = mkdtempSync(path.join(tmpdir(), "model-process-"))));
  after(() => {
    for (const pid of pids) if (exists(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  const program = async (name: string, body: string): Promise<ModelSpec> => {
    const port = await freePort();
    const [js, script, binary] = [path.join(dir, `${name}.js`), path.join(dir, `${name}.sh`), path.join(dir, name)];
    writeFileSync(js, `const http = require("node:http"), fs = require("node:fs"); const port = ${port}; const dir = ${JSON.stringify(dir)};\n${body}`);
    writeFileSync(script, `#!/bin/bash\nexec "${process.execPath}" "${js}"\n`);
    chmodSync(script, 0o755);
    return { name: "qwen", script, binary, modelFile: path.join(dir, `${name}.gguf`), port, env: { LLM_CONTEXT: "4096" } };
  };
  const SERVE = `http.createServer((q, r) => { r.statusCode = globalThis.loading ? 503 : 200; r.end("{}"); }).listen(port, "127.0.0.1");`;
  const start = (spec: ModelSpec) => {
    const model = launchModel(spec);
    if (model.pid) pids.push(model.pid);
    return model;
  };

  it("is ready only when the model is loaded, gets no secrets, and is really gone after stop()", async () => {
    process.env.TEST_DB_SECRET = "secret";
    const spec = await program("normal", `fs.writeFileSync(dir + "/env", JSON.stringify(process.env)); globalThis.loading = true; setTimeout(() => (globalThis.loading = false), 200); ${SERVE}`);
    const model = start(spec);
    assert.ok((await model.ready(10_000)) >= 200);
    const env = JSON.parse(readFileSync(path.join(dir, "env"), "utf8")) as Record<string, string>;
    delete process.env.TEST_DB_SECRET;
    assert.equal(env.LLM_CONTEXT, "4096");
    assert.deepEqual(Object.keys(env).filter((k) => /SECRET|DATABASE|JWT|KEY/.test(k)), []);
    assert.equal(await model.stop(), true);
    assert.deepEqual([model.alive(), exists(model.pid!), await portOpen(spec.port)], [false, false, false]);
    assert.equal(await model.stop(), true); // again: nothing to do
  });
  it("a program that ignores SIGTERM is killed", async () => {
    const model = start(await program("stubborn", `process.on("SIGTERM", () => {}); ${SERVE}`));
    await model.ready(10_000);
    assert.equal(await model.stop(200), true);
    assert.equal(exists(model.pid!), false);
  });
  it("isn't gone while something still answers on its port", async () => {
    const spec = await program("held", "setInterval(() => {}, 1000)");
    const other = createServer().listen(spec.port, "127.0.0.1");
    await once(other, "listening");
    const model = start(spec);
    assert.equal(await model.stop(200), false);
    other.close();
    await once(other, "close");
    assert.equal(await model.stop(200), true);
  });
  it("a program that ends while starting, is too slow, or doesn't exist", async () => {
    await assert.rejects(start(await program("ends", "process.exit(3)")).ready(10_000), /ended while starting/);
    const slow = start(await program("slow", `globalThis.loading = true; ${SERVE}`));
    await assert.rejects(slow.ready(400), /wasn't ready in time/);
    assert.equal(await slow.stop(), true);
    await assert.rejects(launchModel({ ...(await program("none", "")), script: path.join(dir, "missing.sh") }).ready(5_000), /ended while starting/);
  });

  it("recognises only our own models whose parent is gone", () => {
    const { qwen, whisper } = MODELS;
    const line = (pid: number, parent: number, command: string) => `${String(pid).padStart(5)} ${String(parent).padStart(5)} ${command}`;
    const ps = [
      line(10, 1, `${qwen.binary} --model ${qwen.modelFile} --alias qwen3-4b --port 8080`),
      line(11, 1, `${whisper.binary} -m ${whisper.modelFile} --host 127.0.0.1`),
      line(12, 900, `${qwen.binary} --model ${qwen.modelFile} --port 8080`), // started in a terminal
      line(13, 1, `/opt/homebrew/bin/llama-server --model ${qwen.modelFile}`),
      line(14, 1, `${qwen.binary} --model /tmp/other.gguf`),
      line(15, 1, `vim ${qwen.binary} ${qwen.modelFile}`),
      "",
    ].join("\n");
    assert.deepEqual(leftovers(ps, [qwen, whisper]), [10, 11]);
  });
  it("stops a real leftover, and leaves another program on the port alone", async () => {
    const spec = await program("left", SERVE);
    /* A name of its own in the process list, and a parent that ends at once. */
    writeFileSync(path.join(dir, "leave.sh"), `(exec -a "${spec.binary}" "${process.execPath}" "${path.join(dir, "left.js")}" ${spec.modelFile} --x) > /dev/null 2>&1 &\necho $!\n`);
    const parent = spawn("/bin/bash", [path.join(dir, "leave.sh")], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    parent.stdout.on("data", (d: Buffer) => (out += d.toString()));
    await once(parent, "close");
    const pid = Number(out);
    pids.push(pid);
    for (let i = 0; i < 100 && !(await portOpen(spec.port)); i++) await sleep(50);
    assert.equal(await cleanUpLeftovers([spec]), 1);
    assert.equal(exists(pid), false);
    const other = createServer().listen(spec.port, "127.0.0.1");
    await once(other, "listening");
    await assert.rejects(cleanUpLeftovers([spec]), /in use by another program/);
    assert.equal(other.listening, true);
    other.close();
  });
});

describe("the setting (plan 105)", () => {
  const good = { LOCAL_LLM_URL: "http://127.0.0.1:8080", LOCAL_LLM_MODEL: "qwen3-4b", DATABASE_URL: "postgres://app:pw@127.0.0.1:5432/x", ASR_URL: "http://127.0.0.1:8090", AI_MANAGED_MODELS: "1" };
  const read = (over: Record<string, string>) => {
    const env = parseAiEnv({ ...good, ...over }, 8 * 1024 ** 3);
    return env.local && env.managed;
  };
  it("allows both on 8 GB, because only one is loaded; off unless 1", () => {
    assert.deepEqual([read({}), read({ AI_MODEL_IDLE_SECONDS: "0" }), read({ AI_MODEL_IDLE_SECONDS: "600" })], [{ idleMs: 60_000 }, { idleMs: 0 }, { idleMs: 600_000 }]);
    assert.throws(() => read({ AI_MANAGED_MODELS: "0" }), /less than 16 GB/);
    assert.equal(read({ AI_MANAGED_MODELS: "true", ASR_URL: "" }), undefined);
  });
  it("refuses real data, production, other addresses and a wrong time", () => {
    for (const [over, message] of [
      [{ LOCAL_LLM_REAL_DATA: "1" }, /AI_MANAGED_MODELS can't be used with LOCAL_LLM_REAL_DATA/],
      [{ NODE_ENV: "production" }, /AI_MANAGED_MODELS is refused/],
      [{ LOCAL_LLM_URL: "http://127.0.0.1:8081" }, /needs LOCAL_LLM_URL/],
      [{ ASR_URL: "http://ai-service:8090" }, /needs ASR_URL/],
      [{ AI_MODEL_IDLE_SECONDS: "601" }, /AI_MODEL_IDLE_SECONDS/],
      [{ AI_MODEL_IDLE_SECONDS: "-1" }, /AI_MODEL_IDLE_SECONDS/],
    ] as const) assert.throws(() => read(over as unknown as Record<string, string>), message);
  });
  it("no Docker file sets it", () => {
    for (const file of ["../docker-compose.yml", "../docker-compose.qwen.yml", "Dockerfile"]) {
      let text = "";
      try {
        text = readFileSync(path.join(__dirname, "..", file), "utf8");
      } catch {} // the compose files live outside this repository
      assert.doesNotMatch(text, /AI_MANAGED_MODELS/, file);
    }
  });
});
