/* Plan 90, moved here from scripts/llm-lab.ts by plan 105: how full this Mac's memory is, and when a model has to
stop because of it. macOS only: elsewhere every number is null. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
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
export function stopReason(samples: readonly Sample[], limits: { swapGrowthGb: number; freePercent: number; lowForMs: number } = LIMITS): string | null {
  const start = samples.find((s) => s.swapGb !== null)?.swapGb;
  const last = samples.at(-1);
  if (!last) return null;
  if (start != null && last.swapGb !== null && last.swapGb - start > limits.swapGrowthGb) return `swap grew by more than ${limits.swapGrowthGb} GB`;
  const lastOk = samples.map((s) => s.freePercent === null || s.freePercent >= limits.freePercent).lastIndexOf(true);
  const lowSince = samples[lastOk + 1];
  if (lowSince && last.at - lowSince.at >= limits.lowForMs) return `free memory stayed under ${limits.freePercent}% for ${limits.lowForMs / 1000} s`;
  return null;
}
