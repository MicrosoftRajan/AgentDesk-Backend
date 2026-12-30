/* Plan 105: one model server as a child process: start it, wait until it is ready, stop it and make sure it is
gone. Which program, which model file and which port is fixed here and in AgentDesk-AI's start scripts, which also
check the model's SHA-256 every time. Nothing from a request ever becomes part of a command.

- The child gets PATH, HOME and its own settings: no database address, no login key.
- Its output is dropped unless a script asks for it.
- It stays in the server's process group, so whoever kills the group kills the model as well. */
import { execFile, spawn } from "node:child_process";
import { connect } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

export type ModelName = "whisper" | "qwen";
export type ModelSpec = {
  name: ModelName;
  /* The start script, and the program and model file it ends up running. */
  script: string;
  binary: string;
  modelFile: string;
  port: number;
  env?: Record<string, string>;
};

/* The same from src/ and from dist/: both are one folder below backend/. */
export const AI_DIR = path.resolve(__dirname, "../../../../AgentDesk-AI");
export const MODELS: Readonly<Record<ModelName, ModelSpec>> = Object.freeze({
  whisper: {
    name: "whisper",
    script: path.join(AI_DIR, "server/start-whisper-server.sh"),
    binary: path.join(AI_DIR, "whisper.cpp/build/bin/whisper-server"),
    modelFile: path.join(AI_DIR, "whisper.cpp/models/ggml-large-v3-turbo-q5_0.bin"),
    port: 8090,
  },
  qwen: {
    name: "qwen",
    script: path.join(AI_DIR, "server/start-llama-server.sh"),
    binary: path.join(AI_DIR, "llama.cpp/b13368/llama-server"),
    modelFile: path.join(AI_DIR, "models/Qwen3-4B-Q4_K_M.gguf"),
    port: 8080,
    env: { LLM_CONTEXT: "4096" },
  },
});

const POLL_MS = 50;
export const STOP_GRACE_MS = 5_000;
export const READY_TIMEOUT_MS = 120_000;

export type ModelProcess = {
  readonly name: ModelName;
  readonly pid: number | undefined;
  alive(): boolean;
  /* Resolves with the start-up time. Rejects when the process ends first or takes too long; it isn't stopped then. */
  ready(timeoutMs?: number): Promise<number>;
  /* SIGTERM, then SIGKILL. True only when the process has ended, its ID is free and its port is closed. Can be
  called again. */
  stop(graceMs?: number): Promise<boolean>;
  /* For the exit hook, where nothing can be waited for. */
  killNow(): void;
  /* Called once when the process ends, for whatever reason. */
  onExit(listener: () => void): void;
};

export const portOpen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1_000, () => done(true)); // something is there, it just doesn't answer
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

const pidExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

async function within(ms: number, check: () => Promise<boolean>): Promise<boolean> {
  for (const end = Date.now() + ms; ; await sleep(POLL_MS)) {
    if (await check()) return true;
    if (Date.now() >= end) return false;
  }
}

/* `extraEnv` and `onOutput` are for the scripts; the server uses neither. */
export function launchModel(spec: ModelSpec, options: { extraEnv?: NodeJS.ProcessEnv; onOutput?: (text: string) => void } = {}): ModelProcess {
  const began = Date.now();
  const child = spawn("/bin/bash", [spec.script], {
    stdio: ["ignore", options.onOutput ? "pipe" : "ignore", options.onOutput ? "pipe" : "ignore"],
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? "/", ...spec.env, ...options.extraEnv },
  });
  if (options.onOutput) for (const out of [child.stdout, child.stderr]) out?.on("data", (d: Buffer) => options.onOutput!(d.toString()));
  let ended = false;
  const listeners: Array<() => void> = [];
  const end = () => {
    if (ended) return;
    ended = true;
    for (const listener of listeners) listener();
  };
  child.once("exit", end);
  child.once("error", () => {
    if (child.pid === undefined) end(); // it never started
  });
  const gone = async () => ended && (child.pid === undefined || !pidExists(child.pid)) && !(await portOpen(spec.port));

  return {
    name: spec.name,
    pid: child.pid,
    alive: () => !ended,
    async ready(timeoutMs = READY_TIMEOUT_MS) {
      while (Date.now() - began < timeoutMs) {
        if (ended) throw new Error(`${spec.name} ended while starting`);
        const ok = await fetch(`http://127.0.0.1:${spec.port}/health`, { redirect: "manual", signal: AbortSignal.timeout(2_000) }).then(async (r) => {
          await r.body?.cancel().catch(() => undefined);
          return r.status === 200;
        }, () => false);
        /* Asked again: the answer must come from this process, not from one that was there before. */
        if (ok && !ended) return Date.now() - began;
        await sleep(POLL_MS);
      }
      throw new Error(`${spec.name} wasn't ready in time`);
    },
    async stop(graceMs = STOP_GRACE_MS) {
      if (!ended) child.kill("SIGTERM");
      if (await within(graceMs, gone)) return true;
      if (!ended) child.kill("SIGKILL");
      return within(graceMs, gone);
    },
    killNow() {
      if (!ended) child.kill("SIGKILL");
    },
    onExit(listener) {
      if (ended) listener();
      else listeners.push(listener);
    },
  };
}

/* ---- Left behind by a server that was killed ------------------------------------------------------- */

/* From `ps -axo pid=,ppid=,command=`. Only our own program with our own model file, and only when its parent is
gone (macOS gives it parent 1 then): a model somebody started in a terminal is never touched. */
export function leftovers(ps: string, specs: readonly ModelSpec[]): number[] {
  return ps.split("\n").flatMap((line) => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    if (!command || parent !== "1") return [];
    return specs.some((s) => command.startsWith(`${s.binary} `) && `${command} `.includes(` ${s.modelFile} `)) ? [Number(pid)] : [];
  });
}

/* Stops leftovers, then makes sure the ports are free. Throws with a message that can be shown. */
export async function cleanUpLeftovers(specs: readonly ModelSpec[] = Object.values(MODELS), graceMs = STOP_GRACE_MS): Promise<number> {
  const { stdout } = await promisify(execFile)("/bin/ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 16 * 1024 ** 2 });
  const pids = leftovers(stdout, specs);
  const send = (pid: number, signal: NodeJS.Signals) => {
    try {
      process.kill(pid, signal);
    } catch {}
  };
  for (const pid of pids) {
    const ended = async () => !pidExists(pid);
    send(pid, "SIGTERM");
    if (await within(graceMs, ended)) continue;
    send(pid, "SIGKILL");
    if (!(await within(graceMs, ended))) throw new Error("a model left behind by an earlier run can't be stopped");
  }
  for (const s of specs) if (await portOpen(s.port)) throw new Error(`port ${s.port} is in use by another program: stop it first`);
  return pids.length;
}
