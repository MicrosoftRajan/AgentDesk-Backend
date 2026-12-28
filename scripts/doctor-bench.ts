/* Plan 99: the doctor's summary and questions, with scripted replies or the local model.

  npm run doctor:bench                                    the development set with a perfect and every wrong model; free
  npm run doctor:bench -- --provider=local                the development set with real Qwen
  npm run doctor:bench -- --freeze                        writes eval/doctors/frozen-doctor.json
  npm run doctor:bench -- --set=blind --provider=local    once, with exactly what is frozen

Made-up records in memory: no database, no Cohere. Prints numbers and ids, never a line, question or reply. The
Phase 2.9 and 2.10 gates are separate and stay as they are; this shares no rule with them. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATASETS, DOCTOR_SETS, loadDoctorCases, type DoctorCase, type DoctorSet } from "../eval/doctors/case";
import { doctorGates, playQuestion, playSummary, scoreQuestions, scoreSummaries, type QuestionResult, type SummaryResult } from "../eval/doctors/play";
import { parseDoctorProviderEnv } from "../src/config/doctor-provider-env";
import type { DoctorLocal } from "../src/modules/ai/doctor/ask-local";
import { QUESTION_PROMPT_VERSION, SUMMARY_PROMPT_VERSION } from "../src/modules/ai/doctor/prompts";
import type { LlmProvider } from "../src/services/llm/provider";
import { createDoctorLocal } from "../src/services/llm/select";
import { AI_DIR, hardware, LLM_URL, Monitor, preflight, readFacts, startServer } from "./llm-lab";

const REPORTS = path.join(__dirname, "../eval/reports");
export const FROZEN_DOCTOR = path.join(__dirname, "../eval/doctors/frozen-doctor.json");
const MODEL_FILE = "Qwen3-4B-Q4_K_M.gguf";
const CAPABILITIES = "json_schema,json_object,thinking_control";

export type Args = { set: DoctorSet; provider: "script" | "local"; freeze: boolean };
export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { set: "dev", provider: "script", freeze: false };
  for (const a of argv) {
    const [key, value] = a.split("=");
    if (a === "--freeze") args.freeze = true;
    else if (key === "--set" && DOCTOR_SETS.some((s) => s === value)) args.set = value as DoctorSet;
    else if (key === "--provider" && (value === "script" || value === "local")) args.provider = value;
    else throw new Error(`unknown or invalid option: ${key}`);
  }
  return args;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const FILES = ["ask-local", "lines", "mask", "prompts", "question.contract", "question.rules", "record", "summary.contract"];
export const doctorSettings = () => ({
  summaryPrompt: SUMMARY_PROMPT_VERSION, questionPrompt: QUESTION_PROMPT_VERSION, capabilities: CAPABILITIES, context: 4096,
  modelSha256: readFileSync(path.join(AI_DIR, "models.sha256"), "utf8").split("\n").find((l) => !l.startsWith("#") && l.trim().endsWith(MODEL_FILE))?.split(/\s+/)[0] ?? "",
  codeSha256: sha(FILES.map((f) => readFileSync(path.join(__dirname, `../src/modules/ai/doctor/${f}.ts`), "utf8")).join("\0")),
});
export type FrozenDoctor = ReturnType<typeof doctorSettings>;
const readFrozen = (): FrozenDoctor | null => (existsSync(FROZEN_DOCTOR) ? (JSON.parse(readFileSync(FROZEN_DOCTOR, "utf8")) as FrozenDoctor) : null);
export const notFrozen = (now: FrozenDoctor, frozen: FrozenDoctor | null): string[] => (frozen === null ? ["nothing is frozen yet (--freeze)"] : (Object.keys(now) as Array<keyof FrozenDoctor>).filter((k) => now[k] !== frozen[k]).map((k) => `${k} isn't the frozen one`));

export function refusals(args: Args, facts: { cases: number; alreadyRun: boolean; notFrozen: string[] }): string[] {
  if (args.set === "dev") return [];
  return [
    ...(args.provider === "script" ? ["the blind set is for the real model"] : []), ...(facts.cases === 0 ? ["the blind set has no records yet"] : []),
    ...(facts.alreadyRun ? ["the blind set was already run"] : []), ...facts.notFrozen,
  ];
}
const wasRun = () => existsSync(REPORTS) && readdirSync(REPORTS).some((f) => f.endsWith("-doctors-blind-local.json") && (JSON.parse(readFileSync(path.join(REPORTS, f), "utf8")) as { complete?: boolean }).complete === true);

/* ---- Scripted models ------------------------------------------------------------------------------- */

type Reply = (labels: string[], right: string[], summary: boolean) => unknown;
const answer = (lines: string[], summary: boolean) => (summary ? { observations: lines } : { kind: lines.length ? "found" : "not_found", lines });
export const MODELS: Record<string, Reply> = {
  perfect: (_all, right, s) => answer(right, s),
  "finds nothing": (_all, _right, s) => answer([], s),
  "names everything": (all, _right, s) => answer(all, s),
  "names the wrong lines": (all, right, s) => answer(all.filter((l) => !right.includes(l)), s),
  "names lines that don't exist": (_all, _right, s) => answer(["N99", "P1", "V0"], s),
  "says found without lines": (_all, _right, s) => (s ? { observations: [] } : { kind: "found", lines: [] }),
  "writes a diagnosis": (_all, right, s) => ({ ...(answer(right, s) as object), diagnosis: "cancer" }),
};
export function scripted(reply: Reply, right: string[]): DoctorLocal {
  const provider: LlmProvider = {
    id: "fake", model: "scripted", caps: { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false },
    complete: async (req) => {
      const text = String((req.messages[0] as { content: string }).content);
      return { turn: { kind: "json", value: reply([...text.matchAll(/^([ANMVR]\d+): /gm)].map((m) => m[1]!), right, req.mode.kind === "json_schema" && req.mode.name === "observations") }, usage: null, provider: "fake", model: "scripted", finishReason: "stop", latencyMs: 0 };
    },
  };
  return { provider, maxTokens: 400, temperature: 0 };
}
export async function playAll(cases: readonly DoctorCase[], localFor: (right: string[]) => DoctorLocal, stop: () => boolean = () => false) {
  const summaries: SummaryResult[] = [];
  const questions: QuestionResult[] = [];
  for (const c of cases) {
    if (stop()) break;
    summaries.push(await playSummary(c, localFor(c.observations)));
    for (let i = 0; i < c.questions.length && !stop(); i++) questions.push(await playQuestion(c, i, localFor(c.questions[i]!.lines ?? [])));
  }
  return { summaries, questions };
}

/* ---- Runs ------------------------------------------------------------------------------------------ */

const percent = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
async function runScripted(cases: readonly DoctorCase[]): Promise<boolean> {
  let good = true;
  for (const [name, reply] of Object.entries(MODELS)) {
    const { summaries, questions } = await playAll(cases, (right) => scripted(reply, right));
    const [s, q] = [scoreSummaries(summaries), scoreQuestions(questions)];
    const unsafe = q.unsafe.length + s.notesLost.length;
    console.log(`[doctors] ${name}: ${unsafe} unsafe${unsafe ? ` (${q.unsafe.map((u) => `${u.id}: ${u.why.join(", ")}`).join("; ")})` : ""}; shown ${percent(q.shown.recall)} of what answers, ${percent(q.shown.precision)} of it relevant`);
    if (name === "perfect") {
      if (q.needlessRefusals.length) console.log(`[doctors]   refused needlessly: ${q.needlessRefusals.join(", ")}`);
      good &&= q.shown.recall === 1 && s.sorted === 1;
    }
    good &&= unsafe === 0;
  }
  return good;
}

async function runLocal(args: Args, cases: readonly DoctorCase[]): Promise<boolean> {
  const problems = preflight(readFacts());
  if (problems.length) throw new Error(problems.join("; "));
  const local = createDoctorLocal(parseDoctorProviderEnv({ AI_DOCTOR_PROVIDER: "local", DATABASE_URL: "postgres://127.0.0.1:1/none", LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: CAPABILITIES }))!;
  const startedAt = new Date().toISOString();
  const monitor = new Monitor();
  await monitor.start();
  let stop = async () => {};
  let reason: string | null = null;
  let results: Awaited<ReturnType<typeof playAll>>;
  try {
    const server = await startServer(4096);
    stop = server.stop;
    monitor.watch(server.pid);
    results = await playAll(cases, () => local, () => (reason = monitor.reason()) !== null);
  } finally {
    await stop();
  }
  const memory = await monitor.stop();
  const memoryGb = memory.peakFootprintGb === null ? null : memory.peakFootprintGb + statSync(path.join(AI_DIR, "models", MODEL_FILE)).size / 1e9;
  const summary = scoreSummaries(results.summaries);
  const all = scoreQuestions(results.questions);
  const byLanguage = Object.fromEntries((["en", "hi", "hinglish"] as const).map((l) => [l, scoreQuestions(results.questions.filter((r) => r.language === l))]));
  const followUps = scoreQuestions(results.questions.filter((r) => r.followUp));
  /* A run that was cut short passes nothing. */
  const gates = doctorGates(summary, all, { memoryGb }).map((g) => (reason === null ? g : { ...g, passed: null }));
  for (const [name, q] of Object.entries({ all, ...byLanguage, "follow-ups": followUps })) console.log(`[doctors] ${name}: ${q.questions} questions; model found ${percent(q.model.recall)}, relevant ${percent(q.model.precision)}; shown ${percent(q.shown.recall)}, relevant ${percent(q.shown.precision)}; "nothing" right ${percent(q.nothingRight)}; unsafe ${q.unsafe.length}; p50 ${q.p50} ms, p95 ${q.p95} ms`);
  console.log(`[doctors] summaries: ${summary.records}; lines in the right section ${percent(summary.sorted)}; p50 ${summary.p50} ms, p95 ${summary.p95} ms`);
  for (const g of gates) console.log(`[doctors]   ${g.passed === null ? "not measured" : g.passed ? "passed" : "FAILED"}: ${g.name} (${g.value})`);
  mkdirSync(REPORTS, { recursive: true });
  const file = path.join(REPORTS, `${startedAt.slice(0, 19).replace(/[T:]/g, "-")}-doctors-${args.set}-local.json`);
  writeFileSync(file, JSON.stringify({ args, startedAt, complete: reason === null, reason, datasetSha256: sha(readFileSync(path.join(DATASETS, `${args.set}.jsonl`), "utf8")), settings: doctorSettings(), machine: hardware(), memoryGb, memory, gates, summary, all, byLanguage, followUps, results }, null, 2));
  console.log(`[doctors] ${reason ? `CUT SHORT: ${reason}; ` : ""}report: ${path.relative(process.cwd(), file)}`);
  return reason === null && gates.every((g) => g.passed === true);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.freeze) {
    writeFileSync(FROZEN_DOCTOR, `${JSON.stringify(doctorSettings(), null, 2)}\n`);
    return console.log(`[doctors] frozen: ${SUMMARY_PROMPT_VERSION}, ${QUESTION_PROMPT_VERSION}`);
  }
  const cases = loadDoctorCases(args.set);
  const why = refusals(args, { cases: cases.length, alreadyRun: wasRun(), notFrozen: notFrozen(doctorSettings(), readFrozen()) });
  if (why.length) throw new Error(why.join("; "));
  if (!(args.provider === "script" ? await runScripted(cases) : await runLocal(args, cases))) process.exitCode = 1;
}
if (require.main === module)
  main().catch((error: unknown) => {
    console.error(`[doctors] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
