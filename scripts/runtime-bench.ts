/* Plan 105: loading Whisper and Qwen together (plan 104) against one after the other. Local development only.

  npm run runtime:bench                        all three setups, about 15 minutes
  npm run runtime:bench -- --setup=both        both loaded all the time (plan 104)
  npm run runtime:bench -- --setup=idle        one at a time, Qwen stays for 60 s
  npm run runtime:bench -- --setup=strict      one at a time, stopped after every request

Every setup gets the same made-up sentences and macOS voices, through the server's own queue, manager, FFmpeg step and
adapters. There is no HTTP and no database in these numbers; scripts/unlocked-live.ts runs those. A voice request is the
recording plus the answer, with no time for reading in between, which is the slowest case for loading.
Five times a second it looks for model programs: with one at a time, two at once is a failure.
Prints and saves numbers, never a transcript or a reply. */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { loadDoctorCases, toRecord } from "../eval/doctors/case";
import { percentile } from "../eval/numbers";
import { parseLocalLlmEnv } from "../src/config/local-llm-env";
import { noteLines } from "../src/modules/ai/doctor/lines";
import { sortNotes } from "../src/modules/ai/doctor/summary.contract";
import { EXTRACTION_PROMPT, EXTRACTION_PROMPT_VERSION } from "../src/modules/ai/extraction/extraction.prompt";
import { askForQuotes } from "../src/modules/ai/extraction/extraction.request";
import { PATIENT_PROMPT, PATIENT_PROMPT_VERSION } from "../src/modules/ai/extraction/patient.prompt";
import { createAsrHealthMonitor } from "../src/modules/asr/asr.health";
import { createAsrService } from "../src/modules/asr/asr.service";
import { LIMITS, parseFootprint } from "../src/services/ai-runtime/memory";
import { cleanUpLeftovers, MODELS } from "../src/services/ai-runtime/model-process";
import { createModelManager, type RuntimeEvent } from "../src/services/ai-runtime/resource-manager";
import { createWhisperServerProvider } from "../src/services/asr/whisper-server.adapter";
import { createLocalRuntime, MANAGED_DEADLINE_MS, type LocalExtraction } from "../src/services/llm/select";
import { LAST_RESORT } from "./dev-local-ai";
import { hardware, LLM_URL, Monitor, preflight, readFacts, startServer, startWhisper, WHISPER_URL, type Server } from "./llm-lab";

const SETUPS = ["both", "idle", "strict"] as const;
type Setup = (typeof SETUPS)[number];
const TEXTS = 10;
const VOICES = 15; // each loads Whisper and Qwen once: 30 switches
const TOGETHER = 5;
const SAID = ["Book Rohan with Doctor Rao on Monday at 4 PM", "Cancel Rohan's Friday visit", "Move Rohan's visit from Friday to Monday at 11 AM", "Please book Ramesh Gupta with Doctor Bharat Kumar on Tuesday at 10 AM", "Is Doctor Kumar free on Tuesday"];

const run = promisify(execFile);
const ms = (xs: number[]) => ({ n: xs.length, p50: Math.round(percentile(xs, 50) ?? 0), p95: Math.round(percentile(xs, 95) ?? 0), max: Math.round(Math.max(0, ...xs)) });

/* Which model programs run, and how much memory they and the mapped model file take together. */
class Watcher {
  samples = 0;
  overlaps = 0;
  peakModelsGb = 0;
  worstPressure = 0;
  private on = true;
  private loops: Promise<void>[] = [];
  private readonly qwenFileGb = statSync(MODELS.qwen.modelFile).size / 1e9;
  private async pids() {
    const { stdout } = await run("/bin/ps", ["-axo", "pid=,comm="]);
    const of = (binary: string) => stdout.split("\n").flatMap((l) => (l.trim().endsWith(binary) ? [Number(l.trim().split(/\s+/)[0])] : []));
    return { whisper: of(MODELS.whisper.binary), qwen: of(MODELS.qwen.binary) };
  }
  start() {
    const every = (wait: number, job: () => Promise<void>) => this.loops.push((async () => { while (this.on) { await job().catch(() => undefined); await sleep(wait); } })());
    every(200, async () => {
      const { whisper, qwen } = await this.pids();
      this.samples++;
      if (whisper.length + qwen.length > 1) this.overlaps++;
    });
    every(1000, async () => {
      const { whisper, qwen } = await this.pids();
      const sizes = await Promise.all([...whisper, ...qwen].map((pid) => run("/usr/bin/footprint", ["-p", String(pid)]).then((r) => parseFootprint(r.stdout) ?? 0, () => 0)));
      this.peakModelsGb = Math.max(this.peakModelsGb, sizes.reduce((a, b) => a + b, 0) + qwen.length * this.qwenFileGb);
      this.worstPressure = Math.max(this.worstPressure, Number((await run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"])).stdout) || 0);
    });
  }
  async stop() {
    this.on = false;
    await Promise.all(this.loops);
    const { whisper, qwen } = await this.pids();
    return { samples: this.samples, overlaps: this.overlaps, peakModelsGb: this.peakModelsGb, worstPressure: this.worstPressure, leftRunning: whisper.length + qwen.length };
  }
}

async function measure(setup: Setup, audio: Buffer[]) {
  const events: RuntimeEvent[] = [];
  const monitor = new Monitor(undefined, 1000, setup === "both" ? LIMITS : LAST_RESORT);
  await monitor.start();
  const watcher = new Watcher();
  watcher.start();
  const manager = setup === "both" ? undefined : createModelManager({ idleMs: setup === "idle" ? 60_000 : 0, onEvent: (e) => events.push(e) });
  if (manager) process.once("exit", manager.killNow);
  const env = parseLocalLlmEnv({ LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: "json_schema,json_object,thinking_control" });
  const runtime = createLocalRuntime(env, { manager, monitor: (provider) => createAsrHealthMonitor({ provider }) });
  const asr = createAsrService({ provider: runtime.gate.speech(createWhisperServerProvider({ baseUrl: WHISPER_URL })), ffmpegPath: "ffmpeg", maxSeconds: 60, timeoutMs: 60_000, patientSurface: () => true });
  const servers: Server[] = [];
  const cases = loadDoctorCases("dev").filter((c) => c.notes.length > 0);
  const inference: number[] = [];
  const failures: string[] = [];
  let reason: string | null = null;

  const timed = async (what: string, job: () => Promise<unknown>): Promise<number | null> => {
    const began = performance.now();
    try {
      await job();
      return performance.now() - began;
    } catch (error) {
      failures.push(`${what}: ${(error as { code?: string }).code ?? "error"}`);
      return null;
    }
  };
  const ask = async (local: LocalExtraction, text: string, prompt: string, version: string) => {
    const { meta } = await askForQuotes(local.provider, text, { signal: AbortSignal.timeout(MANAGED_DEADLINE_MS), maxTokens: local.maxTokens, temperature: local.temperature, prompt }, version);
    inference.push(meta.latencyMs);
  };
  const staff = (i: number) => timed("staff", () => ask(runtime.staff, SAID[i % SAID.length]!, EXTRACTION_PROMPT, EXTRACTION_PROMPT_VERSION));
  const patient = (i: number) => timed("patient", () => ask(runtime.patients, ["Please cancel my appointment on Friday", "I'd like to see Dr Rao on Monday at 4 pm"][i % 2]!, PATIENT_PROMPT, PATIENT_PROMPT_VERSION));
  const doctor = (i: number) => timed("doctor", () => sortNotes(runtime.doctors, noteLines(toRecord(cases[i % cases.length]!))));
  const speak = (i: number) => timed("recording", () => asr.transcribe("audio/mp4", new Uint8Array(audio[i % audio.length]!), "en"));
  const keep = (list: number[], value: number | null) => void (value !== null && list.push(value));
  const go = async (count: number, job: (i: number) => Promise<void>) => {
    for (let i = 0; i < count; i++) {
      reason ??= monitor.reason();
      if (!reason) await job(i);
    }
  };

  const times = { firstText: [] as number[], laterText: [] as number[], transcribe: [] as number[], answerAfterVoice: [] as number[], voiceTotal: [] as number[], three: [] as number[], threeAndRecording: [] as number[] };
  const swapDrift: Array<number | null> = [];
  try {
    if (setup === "both") {
      servers.push(await startServer(4096));
      servers.push(await startWhisper());
    }
    await go(TEXTS, async (i) => keep(i === 0 || setup === "strict" ? times.firstText : times.laterText, await staff(i)));
    await go(VOICES, async (i) => {
      const heard = await speak(i);
      const answered = await staff(i);
      keep(times.transcribe, heard);
      keep(times.answerAfterVoice, answered);
      if (heard !== null && answered !== null) times.voiceTotal.push(heard + answered);
      swapDrift.push(monitor.samples.at(-1)?.swapGb ?? null);
    });
    await go(TOGETHER, async (i) => (await Promise.all([staff(i), patient(i), doctor(i)])).forEach((t) => keep(times.three, t)));
    await go(TOGETHER, async (i) => (await Promise.all([staff(i), patient(i), doctor(i), speak(i)])).forEach((t) => keep(times.threeAndRecording, t)));
  } finally {
    await asr.drain();
    await runtime.drain();
    for (const s of servers) await s.stop();
  }
  const models = await watcher.stop();
  const memory = await monitor.stop();
  const of = (event: RuntimeEvent["event"], model: string) => ms(events.flatMap((e) => (e.event === event && e.model === model && e.ms !== undefined ? [e.ms] : [])));
  return {
    setup, complete: reason === null, reason, failures,
    loads: setup === "both" ? { qwen: servers[0] && ms([servers[0].readyMs]), whisper: servers[1] && ms([servers[1].readyMs]) } : { qwen: of("loaded", "qwen"), whisper: of("loaded", "whisper") },
    stops: { qwen: of("stopped", "qwen"), whisper: of("stopped", "whisper") },
    problems: events.filter((e) => e.event !== "loaded" && e.event !== "stopped"),
    inference: ms(inference),
    times: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, ms(v)])),
    models, memory, swapDrift,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const only = args[0]?.replace("--setup=", "") as Setup | undefined;
  if (args.length > 1 || (only && !SETUPS.includes(only))) throw new Error("the only option is --setup=both|idle|strict");
  await cleanUpLeftovers();
  const problems = preflight(readFacts());
  if (problems.length) throw new Error(problems.join("; "));

  const dir = mkdtempSync(path.join(tmpdir(), "runtime-bench-"));
  const results: Awaited<ReturnType<typeof measure>>[] = [];
  try {
    const audio = SAID.map((text, i) => {
      const [aiff, m4a] = [path.join(dir, `${i}.aiff`), path.join(dir, `${i}.m4a`)];
      execFileSync("say", ["-v", "Rishi", "-o", aiff, text]);
      execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-i", aiff, "-c:a", "aac", "-b:a", "64k", m4a], { stdio: "ignore" });
      return readFileSync(m4a);
    });
    for (const setup of only ? [only] : SETUPS) {
      console.log(`[runtime] ${setup}...`);
      const r = await measure(setup, audio);
      results.push(r);
      const line = (name: string, t: { n: number; p50: number; p95: number }) => console.log(`[runtime]   ${name}: p50 ${t.p50} ms, p95 ${t.p95} ms (${t.n})`);
      for (const [name, t] of Object.entries(r.times)) if (t.n) line(name, t);
      line("inference", r.inference);
      for (const [kind, both] of Object.entries({ load: r.loads, stop: r.stops })) for (const [model, t] of Object.entries(both)) if (t?.n) line(`${kind} ${model}`, t);
      console.log(`[runtime]   models ${r.models.peakModelsGb.toFixed(2)} GB at most; both present in ${r.models.overlaps}/${r.models.samples} samples; swap ${r.memory.swapStartGb?.toFixed(2)} → ${r.memory.swapPeakGb?.toFixed(2)} GB; lowest free ${r.memory.lowestFreePercent}%; pressure ${r.models.worstPressure}; left running ${r.models.leftRunning}`);
      if (r.failures.length || r.problems.length || r.reason) console.log(`[runtime]   failures: ${[...r.failures, ...r.problems.map((p) => `${p.model} ${p.event}`), ...(r.reason ? [`stopped early: ${r.reason}`] : [])].join("; ")}`);
      if (r.models.leftRunning || r.reason || (setup !== "both" && r.models.overlaps)) process.exitCode = 1;
      await sleep(15_000); // memory settles before the next setup
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (results.length) {
      const reports = path.join(__dirname, "../eval/reports");
      mkdirSync(reports, { recursive: true });
      const file = path.join(reports, `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-runtime.json`);
      writeFileSync(file, JSON.stringify({ machine: hardware(), power: "AC", results }, null, 2));
      console.log(`[runtime] report: ${path.relative(process.cwd(), file)}`);
    }
  }
}

if (require.main === module)
  main().then(() => process.exit(), (error: unknown) => {
    console.error(`[runtime] ${error instanceof Error ? error.message : "failed"}`);
    process.exit(1);
  });
