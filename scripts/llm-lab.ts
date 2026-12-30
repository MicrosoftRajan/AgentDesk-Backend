/* Plan 90: what the real-model scripts share: starting llama-server, keeping its raw replies, and
watching this Mac's memory. For local development with synthetic sentences only. Not part of the running
server: no database, no action, no other provider. */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LIMITS, parseFootprint, parseSwap, readSample, stopReason, type Sample } from "../src/services/ai-runtime/memory";
import { AI_DIR, launchModel, MODELS, type ModelSpec } from "../src/services/ai-runtime/model-process";

export { AI_DIR };
export const LLM_URL = "http://127.0.0.1:8080";
export const WHISPER_URL = "http://127.0.0.1:8090";

/* ---- Raw replies ----------------------------------------------------------------------------------- */

export type RawReply = { content: string | null; promptMs: number | null; promptTokens: number | null };

/* Reads llama-server's own body. Anything unexpected is null: a measurement never breaks a run. */
export function readBody(body: string | null): RawReply {
  let v: unknown = null;
  try {
    v = JSON.parse(body ?? "null");
  } catch {}
  const reply = (v ?? {}) as { choices?: Array<{ message?: { content?: unknown } }>; timings?: Record<string, unknown> };
  const number = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
  const content = reply.choices?.[0]?.message?.content;
  const [read, cached] = [number(reply.timings?.prompt_n), number(reply.timings?.cache_n)];
  return { content: typeof content === "string" ? content : null, promptMs: number(reply.timings?.prompt_ms), promptTokens: read === null ? null : read + (cached ?? 0) };
}

/* The adapter never returns a reply it refuses. In an experiment that text is wanted as evidence. */
export function watchFetch(inner: typeof fetch = fetch): { fetch: typeof fetch; take: () => RawReply } {
  let body: string | null = null;
  return {
    fetch: async (input, init) => {
      const res = await inner(input, init);
      body = await res.clone().text().catch(() => null);
      return res;
    },
    /* The last reply, once: a failed request must not get the reply of the one before. */
    take: () => {
      const last = readBody(body);
      body = null;
      return last;
    },
  };
}

/* ---- The server ------------------------------------------------------------------------------------ */

export type Server = { pid: number; readyMs: number; stop: () => Promise<void> };
/* Plan 105: the same start and stop as the server's own (src/services/ai-runtime). */
async function startModel(spec: ModelSpec, env: NodeJS.ProcessEnv): Promise<Server> {
  let log = "";
  const model = launchModel(spec, { extraEnv: env, onOutput: (text) => (log = (log + text).slice(-4000)) });
  const stop = async () => {
    if (!(await model.stop(10_000))) throw new Error(`${spec.name} couldn't be stopped`);
  };
  try {
    return { readyMs: await model.ready(), pid: model.pid!, stop };
  } catch (error) {
    await stop();
    throw new Error(`${error instanceof Error ? error.message : "failed"}: ${log.trim().split("\n").at(-1) || "no message"}`);
  }
}
export const startServer = (context: 2048 | 4096): Promise<Server> => startModel(MODELS.qwen, { ...process.env, LLM_CONTEXT: String(context) });
/* Plan 104: speech-to-text, with the same start script the README uses. */
export const startWhisper = (): Promise<Server> => startModel(MODELS.whisper, process.env);

/* ---- Memory ---------------------------------------------------------------------------------------- */

export { LIMITS, parseFootprint, parseSwap, readSample, stopReason, type Sample };

export type Peaks = { samples: number; peakFootprintGb: number | null; swapStartGb: number | null; swapPeakGb: number | null; lowestFreePercent: number | null; peakCpuPercent: number | null };
export function peaks(samples: readonly Sample[]): Peaks {
  const of = (key: "swapGb" | "freePercent" | "footprintGb" | "cpuPercent") => samples.flatMap((s) => s[key] ?? []);
  const [swap, free, footprint, cpu] = [of("swapGb"), of("freePercent"), of("footprintGb"), of("cpuPercent")];
  const max = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
  return { samples: samples.length, peakFootprintGb: max(footprint), swapStartGb: swap[0] ?? null, swapPeakGb: max(swap), lowestFreePercent: free.length ? Math.min(...free) : null, peakCpuPercent: max(cpu) };
}

/* One sample a second. */
export class Monitor {
  readonly samples: Sample[] = [];
  private pid: number | null = null;
  private stopped = false;
  private loop: Promise<void> | null = null;
  constructor(private readonly read: (pid: number | null) => Promise<Sample> = readSample, private readonly everyMs = 1000, private readonly limits: { swapGrowthGb: number; freePercent: number; lowForMs: number } = LIMITS) {}
  /* The first sample is the state before the model loads. */
  async start(): Promise<void> {
    this.samples.push(await this.read(this.pid));
    this.loop = (async () => {
      while (!this.stopped) {
        await sleep(this.everyMs);
        if (!this.stopped) this.samples.push(await this.read(this.pid));
      }
    })();
  }
  watch(pid: number | null): void {
    this.pid = pid;
  }
  reason(): string | null {
    return stopReason(this.samples, this.limits);
  }
  async stop(): Promise<Peaks> {
    this.stopped = true;
    await this.loop;
    return peaks(this.samples);
  }
}

/* ---- This computer --------------------------------------------------------------------------------- */

const quiet = (file: string, args: string[], cwd?: string) => {
  try {
    return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], ...(cwd ? { cwd } : {}) }).trim();
  } catch {
    return "";
  }
};
export const git = (...args: string[]) => quiet("git", args, path.resolve(__dirname, ".."));
/* The model and the memory size: no serial number, computer name or user name. */
export const hardware = () => `${quiet("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"])}, ${Number(quiet("/usr/sbin/sysctl", ["-n", "hw.memsize"])) / 1024 ** 3} GB, macOS ${quiet("/usr/bin/sw_vers", ["-productVersion"])}`;

/* What would make the numbers unfair or the run unsafe. The start script checks the port and checksum. */
export function preflight(facts: { processes: string; power: string; freeDiskGb: number }): string[] {
  const problems: string[] = [];
  if (/llama-server/.test(facts.processes)) problems.push("another llama-server is running");
  if (/whisper-server/.test(facts.processes)) problems.push("Whisper is running: stop it first, they don't share this Mac");
  if (!/AC Power/.test(facts.power)) problems.push("the Mac isn't plugged in");
  if (facts.freeDiskGb < 5) problems.push("less than 5 GB of disk is free, and swap needs room");
  return problems;
}
export const readFacts = () => ({
  processes: quiet("/bin/ps", ["-axo", "comm="]),
  power: quiet("/usr/bin/pmset", ["-g", "batt"]),
  freeDiskGb: Number(quiet("/bin/df", ["-k", AI_DIR]).split("\n").at(-1)?.split(/\s+/)[3] ?? 0) / 1024 ** 2,
});
