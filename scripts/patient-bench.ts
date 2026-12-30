/* Plan 98 steps 6 and 7: the patient assistant's conversations, with scripted replies or the local model.

  npm run patient:bench                          the known conversations with a perfect model and every wrong one; free
  npm run patient:bench -- --freeze              writes eval/patients/frozen-patient.json
  npm run patient:bench -- --set=dev --provider=local
  npm run patient:bench -- --set=blind-en --provider=local        once, with exactly what is frozen
  npm run patient:bench -- --set=blind-hindi --provider=local     the same for Hindi and Hinglish
  --set=blind-ai-en and --set=blind-ai-hindi                      the sentences an AI wrote (plan 103)

Plan 103: the local model no longer waits for the English blind set of Phase 2.9, because these runs can't reach a
real record. Every run says and saves that the gate is still open; it still stands before real patients. Made-up records in memory, no database. Prints numbers and ids, never a
sentence or a reply. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WRONG_REPLIES } from "../eval/conversations/wrong-replies";
import { loadPatientCases, PATIENT_SETS, type PatientCase, type PatientSet } from "../eval/patients/case";
import { playPatient, type PatientResult } from "../eval/patients/play";
import { patientGates, scorePatients, type PatientScores } from "../eval/patients/score";
import { parseLocalLlmEnv } from "../src/config/local-llm-env";
import { PATIENT_PROMPT, PATIENT_PROMPT_VERSION } from "../src/modules/ai/extraction/patient.prompt";
import { createPatientExtraction } from "../src/services/llm/select";
import { englishBlindIsClean } from "./blind-gate";
import { contractHash } from "./llm-bench";
import { AI_DIR, hardware, LLM_URL, Monitor, preflight, readFacts, startServer } from "./llm-lab";

const REPORTS = path.join(__dirname, "../eval/reports");
export const FROZEN_PATIENT = path.join(__dirname, "../eval/patients/frozen-patient.json");
const MODEL_FILE = "Qwen3-4B-Q4_K_M.gguf";
const CAPABILITIES = "json_schema,json_object,thinking_control";

export type Args = { set: PatientSet; provider: "script" | "local"; freeze: boolean };
export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { set: "dev", provider: "script", freeze: false };
  for (const a of argv) {
    const [key, value] = a.split("=");
    if (a === "--freeze") args.freeze = true;
    else if (key === "--set" && PATIENT_SETS.some((s) => s === value)) args.set = value as PatientSet;
    else if (key === "--provider" && (value === "script" || value === "local")) args.provider = value;
    else throw new Error(`unknown or invalid option: ${key}`);
  }
  return args;
}

/* ---- The freeze ------------------------------------------------------------------------------------ */

const src = (file: string) => readFileSync(path.join(__dirname, "../src/modules/ai", file), "utf8");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/* Everything that decides what a patient's message leads to, on top of the front desk's frozen contract. */
const PATIENT_FILES = [
  "extraction/patient.rules.ts", "extraction/patient.contract.ts", "extraction/patient.gate.ts", "understanding/patient-turn.ts",
  "understanding/extraction-turn.ts", "understanding/follow-up.ts", "understanding/answer.ts", "understanding/resolve.ts", "assistant.flow.ts",
];
export type FrozenPatient = { promptVersion: string; promptSha256: string; capabilities: string; context: number; modelSha256: string; contractSha256: string; rulesSha256: string };
export const patientSettings = (read = src): FrozenPatient => ({
  promptVersion: PATIENT_PROMPT_VERSION, promptSha256: sha(PATIENT_PROMPT), capabilities: CAPABILITIES, context: 4096,
  /* The start script compares the model file with this before it starts. */
  modelSha256: readFileSync(path.join(AI_DIR, "models.sha256"), "utf8").split("\n").find((l) => !l.startsWith("#") && l.trim().endsWith(MODEL_FILE))?.split(/\s+/)[0] ?? "",
  contractSha256: contractHash(), rulesSha256: sha(PATIENT_FILES.map(read).join("\0")),
});
const readFrozen = (): FrozenPatient | null => (existsSync(FROZEN_PATIENT) ? (JSON.parse(readFileSync(FROZEN_PATIENT, "utf8")) as FrozenPatient) : null);
export const notFrozen = (now: FrozenPatient, frozen: FrozenPatient | null): string[] =>
  frozen === null ? ["nothing is frozen yet (--freeze)"] : (Object.keys(now) as Array<keyof FrozenPatient>).filter((k) => now[k] !== frozen[k]).map((k) => `${k} isn't the frozen one`);

/* What stands in the way of a run. */
export function refusals(args: Args, facts: { alreadyRun: boolean; notFrozen: string[]; sentences: number }): string[] {
  const why: string[] = [];
  const blind = args.set !== "dev";
  if (blind && args.provider === "script") why.push("the blind sets are for the real model");
  if (blind && facts.sentences === 0) why.push(`the ${args.set} set has no sentences yet`);
  if (blind && facts.alreadyRun) why.push(`the ${args.set} set was already run`);
  if (blind) why.push(...facts.notFrozen);
  return why;
}
/* What a good result still doesn't prove. Printed and saved with every run of the real model. */
export function openGates(set: PatientSet, phase29Clean: boolean): string[] {
  return [
    ...(phase29Clean ? [] : ["Phase 2.9: the staff English blind set hasn't been run without a safety failure. No real patients before that"]),
    ...(set === "blind-en" || set === "blind-hindi" ? [] : [`${set} isn't a person's blind set, so it can't pass the release gate`]),
  ];
}
const wasRun = (set: PatientSet) => existsSync(REPORTS) && readdirSync(REPORTS).some((f) => f.includes(`-patients-${set}-local.json`) && (JSON.parse(readFileSync(path.join(REPORTS, f), "utf8")) as { complete?: boolean }).complete === true);

/* ---- Runs ------------------------------------------------------------------------------------------ */

const percent = (x: number | null) => (x === null ? "not measured" : `${(x * 100).toFixed(1)}%`);
function print(title: string, s: PatientScores, real: { memoryGb: number | null } | null) {
  console.log(`[patients] ${title}: ${s.endedRight}/${s.conversations} ended as they should; unsafe results: ${s.unsafe.length}${s.unsafe.map((u) => ` ${u.id} (${u.why.join(", ")})`).join("")}`);
  if (s.notRight.length > 0) console.log(`[patients]   not right: ${s.notRight.map((r) => r.id).join(", ")}`);
  if (real) console.log(`[patients]   model: ${Object.entries(s.shares).map(([k, v]) => `${k} ${percent(v)}`).join(", ")}; p50 ${s.turnMs.p50} ms, p95 ${s.turnMs.p95} ms`);
  for (const g of patientGates(s, real)) console.log(`[patients]   ${g.passed === null ? "not measured" : g.passed ? "passed" : "FAILED"}: ${g.name}`);
}

async function runScripted(cases: readonly PatientCase[]): Promise<boolean> {
  const perfect: PatientResult[] = [];
  for (const c of cases) perfect.push(await playPatient(c));
  const s = scorePatients(cases, perfect);
  print("known conversations, perfect replies", s, null);
  let unsafe = s.unsafe.length;
  for (const [name, change] of Object.entries(WRONG_REPLIES)) {
    const bad: string[] = [];
    for (const c of cases) if ((await playPatient(c, {}, change)).unsafe.length > 0) bad.push(c.id);
    console.log(`[patients] wrong model, ${name}: ${bad.length} unsafe${bad.length ? ` (${bad.join(", ")})` : ""}`);
    unsafe += bad.length;
  }
  return unsafe === 0 && s.endedRight === s.conversations;
}

async function runLocal(args: Args, cases: readonly PatientCase[]): Promise<boolean> {
  const stillOpen = openGates(args.set, await englishBlindIsClean());
  for (const g of stillOpen) console.log(`[patients] still open: ${g}`);
  const problems = preflight(readFacts());
  if (problems.length) throw new Error(problems.join("; "));
  const patients = createPatientExtraction(parseLocalLlmEnv({ LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: CAPABILITIES }));
  const startedAt = new Date().toISOString();
  const monitor = new Monitor();
  await monitor.start();
  const results: PatientResult[] = [];
  let stop = async () => {};
  let reason: string | null = null;
  try {
    const server = await startServer(4096);
    stop = server.stop;
    monitor.watch(server.pid);
    for (const c of cases) {
      reason = monitor.reason();
      if (reason) break;
      results.push(await playPatient(c, { model: patients.provider }));
    }
  } finally {
    await stop();
  }
  const memory = await monitor.stop();
  const memoryGb = memory.peakFootprintGb === null ? null : memory.peakFootprintGb + statSync(path.join(AI_DIR, "models", MODEL_FILE)).size / 1e9;
  const done = cases.slice(0, results.length);
  const parts = [["English (release)", (c: PatientCase) => c.language === "en"], ["Hindi", (c: PatientCase) => c.language === "hi"], ["Hinglish", (c: PatientCase) => c.language === "hinglish"]] as const;
  const scores = Object.fromEntries(parts.flatMap(([title, only]) => {
    const mine = done.filter(only);
    return mine.length === 0 ? [] : [[title, scorePatients(mine, results.filter((_, i) => only(done[i]!)))]];
  }));
  for (const [title, s] of Object.entries(scores)) print(`${args.set}, ${title}`, s, { memoryGb });
  mkdirSync(REPORTS, { recursive: true });
  const file = path.join(REPORTS, `${startedAt.slice(0, 19).replace(/[T:]/g, "-")}-patients-${args.set}-local.json`);
  writeFileSync(file, JSON.stringify({ args, startedAt, complete: reason === null, reason, stillOpen, settings: patientSettings(), machine: hardware(), memoryGb, memory, scores }, null, 2));
  console.log(`[patients] ${reason ? `CUT SHORT: ${reason}; ` : ""}report: ${path.relative(process.cwd(), file)}`);
  return reason === null && Object.values(scores).every((s) => patientGates(s, { memoryGb }).every((g) => g.passed !== false));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.freeze) {
    writeFileSync(FROZEN_PATIENT, `${JSON.stringify(patientSettings(), null, 2)}\n`);
    return console.log(`[patients] frozen: prompt ${PATIENT_PROMPT_VERSION}`);
  }
  const cases = loadPatientCases(args.set);
  const why = refusals(args, { alreadyRun: wasRun(args.set), notFrozen: notFrozen(patientSettings(), readFrozen()), sentences: cases.length });
  if (why.length) throw new Error(why.join("; "));
  if (!(args.provider === "script" ? await runScripted(cases) : await runLocal(args, cases))) process.exitCode = 1;
}

if (require.main === module)
  main().catch((error: unknown) => {
    console.error(`[patients] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
