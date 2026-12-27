/* Plan 90: what the real-model scripts share: starting llama-server, keeping its raw replies, and
watching this Mac's memory. For local development with synthetic sentences only. Not part of the running
server: no database, no action, no other provider. */
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
export const LLM_URL = "http://127.0.0.1:8080";
export const AI_DIR = path.resolve(__dirname, "../../AgentDesk-AI");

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
export async function startServer(context: 2048 | 4096): Promise<Server> {
  const began = Date.now();
  let log = "";
  const child = spawn("bash", [path.join(AI_DIR, "server/start-llama-server.sh")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LLM_CONTEXT: String(context) } });
  for (const out of [child.stdout, child.stderr]) out.on("data", (d: Buffer) => (log = (log + d.toString()).slice(-4000)));
  const running = () => child.exitCode === null && child.signalCode === null;
  const stop = async () => {
    if (!running()) return;
    const gone = once(child, "exit");
    child.kill("SIGTERM");
    if ((await Promise.race([gone, sleep(10_000, "slow")])) === "slow") {
      child.kill("SIGKILL");
      await gone;
    }
  };
  while (Date.now() - began < 120_000) {
    if (!running()) throw new Error(`llama-server didn't start: ${log.trim().split("\n").at(-1) ?? "no message"}`);
    if (await fetch(`${LLM_URL}/health`).then((r) => r.status === 200, () => false)) return { pid: child.pid!, readyMs: Date.now() - began, stop };
    await sleep(100);
  }
  await stop();
  throw new Error("llama-server wasn't ready in 2 minutes");
}

/* ---- Memory ---------------------------------------------------------------------------------------- */

const SIZE: Record<string, number> = { B: 1 / 1e9, K: 1024 / 1e9, KB: 1024 / 1e9, M: 1024 ** 2 / 1e9, MB: 1024 ** 2 / 1e9, G: 1024 ** 3 / 1e9, GB: 1024 ** 3 / 1e9 };
const inGb = (m: RegExpExecArray | null) => (m ? Number(m[1]) * SIZE[m[2]!]! : null);
/* `sysctl vm.swapusage`: "total = 4096.00M  used = 3261.75M  free = 834.25M  (encrypted)" */
export const parseSwap = (text: string): number | null => inGb(/used = ([\d.]+)([BKMG])/.exec(text));
/* `footprint -p <pid>`: "llama-server [123]: 64-bit    Footprint: 740 MB (16384 bytes per page)" */
export const parseFootprint = (text: string): number | null => inGb(/Footprint: ([\d.]+) (B|KB|MB|GB)/.exec(text));

export type Sample = { at: number; swapGb: number | null; freePercent: number | null; footprintGb: number | null; cpuPercent: number | null };
/* pid null: the server isn't up yet. Asking about process 0 would measure the macOS kernel. */
export async function readSample(pid: number | null): Promise<Sample> {
  const read = (file: string, args: string[]) => run(file, args).then((r) => r.stdout, () => "");
  const ofServer = (file: string, args: string[]) => (pid === null ? Promise.resolve("") : read(file, [...args, String(pid)]));
  const [swap, level, footprint, cpu] = await Promise.all([
    read("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
    read("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"]),
    ofServer("/usr/bin/footprint", ["-p"]),
    ofServer("/bin/ps", ["-o", "%cpu=", "-p"]),
  ]);
  const number = (s: string) => (/^\s*\d+(\.\d+)?\s*$/.test(s) ? Number(s) : null);
  return { at: Date.now(), swapGb: parseSwap(swap), freePercent: number(level), footprintGb: parseFootprint(footprint), cpuPercent: number(cpu) };
}

export const LIMITS = Object.freeze({ swapGrowthGb: 1.5, freePercent: 5, lowForMs: 30_000 });
/* Says why a run has to stop, or null. Swap counts from the first sample, taken before the model loads. */
export function stopReason(samples: readonly Sample[], limits = LIMITS): string | null {
  const start = samples.find((s) => s.swapGb !== null)?.swapGb;
  const last = samples.at(-1);
  if (!last) return null;
  if (start != null && last.swapGb !== null && last.swapGb - start > limits.swapGrowthGb) return `swap grew by more than ${limits.swapGrowthGb} GB`;
  const lastOk = samples.map((s) => s.freePercent === null || s.freePercent >= limits.freePercent).lastIndexOf(true);
  const lowSince = samples[lastOk + 1];
  if (lowSince && last.at - lowSince.at >= limits.lowForMs) return `free memory stayed under ${limits.freePercent}% for ${limits.lowForMs / 1000} s`;
  return null;
}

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
  constructor(private readonly read: (pid: number | null) => Promise<Sample> = readSample, private readonly everyMs = 1000) {}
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
    return stopReason(this.samples);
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
