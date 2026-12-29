/* Plan 100: how fast one real local model answers staff, patients and doctors in turn. Local development only.

  npm run mixed:bench

The model has one slot, so a change of prompt makes it read its instructions again. Three runs: the same kind of
request in a row, all kinds in turn, and all kinds at the same moment. It starts and stops llama-server itself.
Made-up sentences and records, no database. It measures time and memory only: whether the answers are
right is for the other benchmarks. Prints numbers, never a sentence or a reply. */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadDoctorCases, toRecord } from "../eval/doctors/case";
import { percentile } from "../eval/numbers";
import { parseLocalLlmEnv } from "../src/config/local-llm-env";
import { noteLines } from "../src/modules/ai/doctor/lines";
import { answerQuestion } from "../src/modules/ai/doctor/question.contract";
import { sortNotes } from "../src/modules/ai/doctor/summary.contract";
import { askForQuotes } from "../src/modules/ai/extraction/extraction.request";
import { PATIENT_PROMPT, PATIENT_PROMPT_VERSION } from "../src/modules/ai/extraction/patient.prompt";
import { EXTRACTION_PROMPT, EXTRACTION_PROMPT_VERSION } from "../src/modules/ai/extraction/extraction.prompt";
import { createAsrHealthMonitor } from "../src/modules/asr/asr.health";
import { isLlmError } from "../src/services/llm/provider";
import { createLocalRuntime, type LocalExtraction } from "../src/services/llm/select";
import { AI_DIR, hardware, LLM_URL, Monitor, preflight, readFacts, startServer } from "./llm-lab";

const ROUNDS = 10;
const STAFF = ["Book Rohan with Dr Rao on Monday at 4 pm", "Cancel Arjun Pillai's visit on Friday", "Move Kavya's visit from Friday to Monday at 11 am", "Is Dr Kumar free on Tuesday?", "Rohan ko Dr Rao ke saath Monday shaam 4 baje book kar do"];
const PATIENTS = ["I'd like to see Dr Rao on Monday at 4 pm", "Please cancel my appointment on Friday", "Can you move my Friday visit to Monday at 11 am", "Which appointments do I have?", "Meri Friday wali appointment cancel kar do"];

type Timed = { kind: string; ms: number; code: string };
async function main() {
  const problems = preflight(readFacts());
  if (problems.length) throw new Error(problems.join("; "));
  const env = { LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: "json_schema,json_object,thinking_control" };
  const runtime = createLocalRuntime(parseLocalLlmEnv(env), { monitor: (provider) => createAsrHealthMonitor({ provider, intervalMs: 500 }) });
  const cases = loadDoctorCases("dev").filter((c) => c.notes.length > 0 && c.questions.some((q) => !q.refusal));

  const quotes = (local: LocalExtraction, text: string, prompt: string, version: string) => askForQuotes(local.provider, text, { signal: AbortSignal.timeout(20_000), maxTokens: local.maxTokens, temperature: local.temperature, prompt }, version);
  const kinds: Record<string, (i: number) => Promise<unknown>> = {
    staff: (i) => quotes(runtime.staff, STAFF[i % STAFF.length]!, EXTRACTION_PROMPT, EXTRACTION_PROMPT_VERSION),
    patient: (i) => quotes(runtime.patients, PATIENTS[i % PATIENTS.length]!, PATIENT_PROMPT, PATIENT_PROMPT_VERSION),
    "doctor question": (i) => {
      const c = cases[i % cases.length]!;
      return answerQuestion(runtime.doctors, toRecord(c), c.questions.find((q) => !q.refusal)!.question);
    },
    "doctor summary": (i) => sortNotes(runtime.doctors, noteLines(toRecord(cases[i % cases.length]!))),
  };
  const time = async (kind: string, i: number): Promise<Timed> => {
    const began = performance.now();
    const code = await kinds[kind]!(i).then(() => "ok", (e: unknown) => (isLlmError(e) ? e.code : "error"));
    return { kind, ms: performance.now() - began, code };
  };

  const monitor = new Monitor();
  await monitor.start();
  const server = await startServer(4096);
  monitor.watch(server.pid);
  const runs: Record<string, Timed[]> = { "same kind in a row": [], "all kinds in turn": [], "three people at once": [] };
  let reason: string | null = null;
  const go = async (run: string, one: () => Promise<Timed[]>) => {
    reason ??= monitor.reason();
    if (!reason) runs[run]!.push(...(await one()));
  };
  try {
    for (const kind of Object.keys(kinds)) {
      await time(kind, 0); // reads the prompt once; not counted
      for (let i = 0; i < ROUNDS; i++) await go("same kind in a row", async () => [await time(kind, i)]);
    }
    for (let i = 0; i < ROUNDS; i++) for (const kind of Object.keys(kinds)) await go("all kinds in turn", async () => [await time(kind, i)]);
    /* One runs and two wait: as many as the queue takes. */
    for (let i = 0; i < ROUNDS; i++) await go("three people at once", () => Promise.all(["patient", "staff", "doctor question"].map((kind) => time(kind, i))));
  } finally {
    await runtime.drain();
    await server.stop();
  }
  const memory = await monitor.stop();
  const memoryGb = memory.peakFootprintGb === null ? null : memory.peakFootprintGb + statSync(path.join(AI_DIR, "models/Qwen3-4B-Q4_K_M.gguf")).size / 1e9;
  const table = Object.entries(runs).flatMap(([run, all]) =>
    Object.keys(kinds).flatMap((kind) => {
      const mine = all.filter((t) => t.kind === kind);
      if (mine.length === 0) return [];
      const ms = mine.filter((t) => t.code === "ok").map((t) => t.ms);
      return [{ run, kind, answered: `${ms.length}/${mine.length}`, p50: Math.round(percentile(ms, 50) ?? 0), p95: Math.round(percentile(ms, 95) ?? 0) }];
    }),
  );
  for (const r of table) console.log(`[mixed] ${r.run} | ${r.kind}: ${r.answered} answered, p50 ${r.p50} ms, p95 ${r.p95} ms`);
  console.log(`[mixed] memory ${memoryGb?.toFixed(2)} GB; swap ${memory.swapStartGb?.toFixed(2)} → ${memory.swapPeakGb?.toFixed(2)} GB; lowest free ${memory.lowestFreePercent}%${reason ? `; stopped early: ${reason}` : ""}`);
  const dir = path.join(__dirname, "../eval/reports");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-mixed-local.json`);
  writeFileSync(file, JSON.stringify({ rounds: ROUNDS, machine: hardware(), complete: reason === null, reason, memoryGb, memory, table, runs }, null, 2));
  console.log(`[mixed] report: ${path.relative(process.cwd(), file)}`);
  if (reason) process.exitCode = 1;
}
main().catch((error: unknown) => {
  console.error(`[mixed] ${error instanceof Error ? error.message : "failed"}`);
  process.exitCode = 1;
});
