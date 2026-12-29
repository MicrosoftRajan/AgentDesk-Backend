/* Plan 90: the benchmark of the local model. It starts llama-server itself, asks it about every case of a
set, one at a time, and stops it. Local development only, with made-up sentences: no database, no
action, and nothing here is used by the running server.

  npm run llm:bench -- --set=dev --prompt=1
      --mode=json_schema|json_object   --context=4096|2048
      --lang=en|hi|hinglish|mixed      --sample=100      only part of the dev set
      --restarts=5                     also measures five cold starts afterwards
  npm run llm:bench -- --set=final     only with exactly what frozen.json says; the same for holdout
  npm run llm:bench -- --freeze --prompt=N [--mode --context]     writes frozen.json

In eval/reports/ (git-ignored) it saves the raw replies (<name>.jsonl), the settings (<name>.meta.json)
and the report. Rescore them without the model: npm run eval:extraction -- --replies=<name>.jsonl */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FROZEN_SETS, LANGS, SETS, loadSet, type ExtractionCase, type Lang, type SetName } from "../eval/extraction/case.schema";
import { fromModel } from "../eval/extraction/model-source";
import { PROMPTS, promptHash } from "../eval/extraction/prompts";
import { runMetaSchema, writeReport, type RunMeta } from "../eval/extraction/report";
import { REPORT_DIR, evaluate } from "../eval/extraction/run";
import { loadReplies, recorded, type Reply } from "../eval/extraction/sources";
import { parseLocalLlmEnv } from "../src/config/local-llm-env";
import { requestExtraction } from "../src/modules/ai/extraction/extraction.request";
import { createLocalProvider } from "../src/services/llm/local.adapter";
import { AI_DIR, LLM_URL, Monitor, git, hardware, preflight, readFacts, startServer, watchFetch } from "./llm-lab";

const MODEL = { name: "qwen3-4b", file: "Qwen3-4B-Q4_K_M.gguf", quantization: "Q4_K_M" };
const RUNTIME = "llama.cpp b13368, Metal, all layers on the GPU, one slot";
export const FROZEN_FILE = path.join(__dirname, "../eval/extraction/frozen.json");

/* ---- Options and the freeze ------------------------------------------------------------------------ */

export type Options = { set: SetName; prompt: string; mode: "json_schema" | "json_object"; context: 2048 | 4096; lang?: Lang; sample?: number; restarts: number; freeze: boolean };
export function parseOptions(argv: readonly string[]): Options {
  const given: Record<string, string> = {};
  for (const arg of argv) {
    const [, name, value] = /^--([a-z]+)(?:=(.+))?$/.exec(arg) ?? [];
    if (!name || !["set", "prompt", "mode", "context", "lang", "sample", "restarts", "freeze"].includes(name) || Object.hasOwn(given, name) || (value === undefined) !== (name === "freeze")) throw new Error(`unknown or repeated option: ${arg.slice(0, 40)}`);
    given[name] = value ?? "yes";
  }
  const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const value = given[name] ?? fallback;
    if (!(allowed as readonly string[]).includes(value)) throw new Error(`--${name} must be one of ${allowed.join(", ")}`);
    return value as T;
  };
  const whole = (name: string, max: number) => {
    if (given[name] === undefined) return undefined;
    const n = Number(given[name]);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`--${name} must be a whole number from 1 to ${max}`);
    return n;
  };
  const set = pick("set", SETS, "dev");
  if (set === "main") throw new Error("--set=main mixes dev and holdout: use dev, holdout or final");
  const lang = given.lang === undefined ? undefined : pick("lang", LANGS, "en");
  const sample = whole("sample", 300);
  if (FROZEN_SETS.includes(set) && (lang || sample)) throw new Error(`--set=${set} is run whole, once`);
  return { set, prompt: pick("prompt", Object.keys(PROMPTS), "1"), mode: pick("mode", ["json_schema", "json_object"], "json_schema"), context: Number(pick("context", ["4096", "2048"], "4096")) as 2048 | 4096, ...(lang ? { lang } : {}), ...(sample ? { sample } : {}), restarts: whole("restarts", 10) ?? 0, freeze: given.freeze !== undefined };
}

export type Frozen = { promptVersion: string; promptSha256: string; mode: string; context: number; modelSha256: string; contractSha256: string };
const src = (file: string) => readFileSync(path.join(__dirname, "../src/modules/ai", file), "utf8");
/* The code that decides the final result. */
export const contractHash = (read = src) =>
  createHash("sha256").update(["caller", "correct", "evidence", "intent", "schema", "validate"].map((f) => read(`extraction/extraction.${f}.ts`)).concat(["assistant.normalize.ts", "assistant.move.ts", "tools/names.ts"].map(read)).join("\0")).digest("hex");

export const settingsOf = (o: Pick<Options, "prompt" | "mode" | "context">, modelSha256: string, contractSha256: string): Frozen => ({
  promptVersion: o.prompt, promptSha256: promptHash(PROMPTS[o.prompt]!.text), mode: o.mode, context: o.context, modelSha256, contractSha256,
});
/* What differs from the frozen settings. Anything at all means the final set may not be run. */
export const frozenProblems = (now: Frozen, frozen: Frozen | null): string[] =>
  frozen === null ? ["nothing is frozen yet (--freeze)"] : (Object.keys(now) as Array<keyof Frozen>).filter((k) => now[k] !== frozen[k]).map((k) => `${k} isn't the frozen one`);

/* A final or holdout set is run once. A run that was cut short may be repeated. */
export const alreadyRun = (set: SetName, metas: readonly RunMeta[]) => metas.some((m) => m.set === set && m.complete);
const savedMetas = (dir: string): RunMeta[] =>
  !existsSync(dir) ? [] : readdirSync(dir).filter((f) => f.endsWith(".meta.json")).flatMap((f) => {
    try {
      return runMetaSchema.safeParse(JSON.parse(readFileSync(path.join(dir, f), "utf8"))).data ?? [];
    } catch {
      return [];
    }
  });

/* Spread evenly over the set, and always the same ones. */
export function choose(cases: readonly ExtractionCase[], o: Pick<Options, "lang" | "sample">): ExtractionCase[] {
  const mine = o.lang ? cases.filter((c) => c.lang === o.lang) : [...cases];
  const n = Math.min(o.sample ?? mine.length, mine.length);
  return Array.from({ length: n }, (_, i) => mine[Math.floor((i * mine.length) / n)]!);
}

/* ---- One run --------------------------------------------------------------------------------------- */

/* Asks about every case in turn and saves each reply at once, so a run that breaks off keeps what it has. */
export async function askAll(cases: readonly ExtractionCase[], reply: (c: ExtractionCase) => Promise<Reply>, save: (line: string) => void, mustStop: () => string | null = () => null): Promise<{ done: number; reason: string | null }> {
  let done = 0;
  for (const c of cases) {
    const reason = mustStop();
    if (reason) return { done, reason };
    try {
      save(`${JSON.stringify({ id: c.id, ...(await reply(c)) })}\n`);
    } catch (error) {
      return { done, reason: error instanceof Error ? error.message : "unknown error" };
    }
    done += 1;
  }
  return { done, reason: null };
}

function makeReply(o: Options): (c: ExtractionCase) => Promise<Reply> {
  const env = parseLocalLlmEnv({ LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: MODEL.name, LOCAL_LLM_CAPABILITIES: o.mode === "json_schema" ? "json_schema,json_object,thinking_control" : "json_object,thinking_control" });
  const watched = watchFetch();
  const provider = createLocalProvider(env, watched.fetch);
  const source = fromModel(MODEL.name, (text) => requestExtraction(provider, text, { signal: new AbortController().signal, maxTokens: env.maxTokens, temperature: env.temperature, prompt: PROMPTS[o.prompt]!.text, intentLast: PROMPTS[o.prompt]!.intentLast }));
  return async (c) => {
    watched.take();
    const reply = await source.reply(c);
    const raw = watched.take();
    return {
      attempts: [raw.content ?? reply.attempts[0]!],
      timing: { ...reply.timing!, ...(raw.promptMs === null ? {} : { promptMs: raw.promptMs }), ...(raw.promptTokens === null ? {} : { promptTokens: raw.promptTokens }) },
    };
  };
}

async function main() {
  const o = parseOptions(process.argv.slice(2));
  const modelPath = path.join(AI_DIR, "models", MODEL.file);
  /* The start script compares the file with this before it starts. */
  const modelSha256 = readFileSync(path.join(AI_DIR, "models.sha256"), "utf8").split("\n").find((l) => !l.startsWith("#") && l.trim().endsWith(MODEL.file))?.split(/\s+/)[0] ?? "";
  const settings = settingsOf(o, modelSha256, contractHash());
  if (o.freeze) {
    writeFileSync(FROZEN_FILE, `${JSON.stringify(settings, null, 2)}\n`);
    console.log(`[bench] frozen: prompt ${o.prompt}, ${o.mode}, context ${o.context}`);
    return;
  }
  if (FROZEN_SETS.includes(o.set)) {
    const problems = frozenProblems(settings, existsSync(FROZEN_FILE) ? (JSON.parse(readFileSync(FROZEN_FILE, "utf8")) as Frozen) : null);
    if (alreadyRun(o.set, savedMetas(REPORT_DIR))) problems.push(`the ${o.set} set was already run`);
    if (problems.length) throw new Error(`--set=${o.set} is refused: ${problems.join("; ")}`);
  }
  const problems = preflight(readFacts());
  if (problems.length) throw new Error(problems.join("; "));

  const all = loadSet(o.set);
  if (all.length === 0) throw new Error(`the ${o.set} set has no sentences yet`);
  const cases = choose(all, o);
  const startedAt = new Date().toISOString();
  const scope = cases.length === all.length ? "all" : [o.lang && `lang=${o.lang}`, o.sample && `sample=${o.sample}`].filter(Boolean).join(" ");
  const name = `${startedAt.slice(0, 19).replace(/[:T]/g, "-")}-bench-${o.set}-p${o.prompt}-${o.mode}-${o.context}`;
  const file = path.join(REPORT_DIR, `${name}.jsonl`);
  mkdirSync(REPORT_DIR, { recursive: true });
  console.log(`[bench] ${name}: ${cases.length} cases`);

  const monitor = new Monitor();
  await monitor.start();
  let stop = async () => {};
  /* Ctrl-C ends the run the same way: the server goes, the replies stay. */
  let interrupted = false;
  process.on("SIGINT", () => (interrupted = true));
  const mustStop = () => (interrupted ? "interrupted" : monitor.reason());
  const start = async () => {
    monitor.watch(null);
    const server = await startServer(o.context);
    stop = server.stop;
    monitor.watch(server.pid);
    return server;
  };
  let outcome: { done: number; reason: string | null } = { done: 0, reason: null };
  let loadMs = 0;
  let firstRequestMs: number | null = null;
  const restartSeconds: number[] = [];
  const restartFirstRequestMs: number[] = [];
  const reply = makeReply(o);
  /* The first request also prepares the GPU, so it is timed apart. Not a case of any set. */
  const warmUp = async (): Promise<number> => (await reply({ ...all[0]!, transcript: "Good morning, ek minute rukiye" })).timing!.latencyMs;
  try {
    loadMs = (await start()).readyMs;
    firstRequestMs = await warmUp();
    let done = 0;
    outcome = await askAll(cases, reply, (line) => {
      appendFileSync(file, line);
      done += 1;
      if (done % 50 === 0) console.log(`[bench]   ${done}/${cases.length}`);
    }, mustStop);
    for (let i = 0; i < o.restarts && !outcome.reason && !mustStop(); i++) {
      await stop();
      restartSeconds.push(Math.round((await start()).readyMs / 100) / 10);
      restartFirstRequestMs.push(await warmUp());
    }
  } finally {
    await stop();
  }
  const { samples, ...peak } = await monitor.stop();
  const fileSizeGb = Math.round(statSync(modelPath).size / 1e7) / 100;
  const round = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);
  const meta: RunMeta = {
    benchmark: name, startedAt, set: o.set, scope, complete: outcome.reason === null, stopReason: outcome.reason,
    gitCommit: git("rev-parse", "--short", "HEAD"), gitClean: git("status", "--porcelain") === "",
    promptVersion: o.prompt, promptSha256: settings.promptSha256, mode: o.mode, context: o.context, temperature: 0, maxTokens: 400,
    model: MODEL.name, modelFile: MODEL.file, modelSha256, runtime: RUNTIME, hardware: hardware(),
    performance: {
      modelVersion: MODEL.name, quantization: MODEL.quantization, fileSizeGb, loadSeconds: Math.round(loadMs / 100) / 10,
      /* macOS doesn't count the mapped model file as the process's own memory, so it is added. */
      peakRamGb: peak.peakFootprintGb === null ? null : round(peak.peakFootprintGb + fileSizeGb),
      cpuGpu: peak.peakCpuPercent === null ? null : `CPU peak ${peak.peakCpuPercent}% of one core; GPU not measured`,
    },
    resources: {
      samples, firstRequestMs, restartSeconds, restartFirstRequestMs,
      peakFootprintGb: round(peak.peakFootprintGb), swapStartGb: round(peak.swapStartGb), swapPeakGb: round(peak.swapPeakGb), lowestFreePercent: peak.lowestFreePercent, peakCpuPercent: peak.peakCpuPercent,
    },
  };
  writeFileSync(file.replace(/\.jsonl$/, ".meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  if (outcome.done === 0) throw new Error(`no reply was saved: ${outcome.reason}`);

  const { report } = await evaluate(recorded(name, loadReplies(file)), { set: o.set, run: meta });
  const files = writeReport(REPORT_DIR, report);
  const m = report.overall;
  const of = (r: { hits: number; of: number }) => `${r.hits}/${r.of}`;
  if (outcome.reason) console.log(`[bench] CUT SHORT after ${outcome.done} cases: ${outcome.reason}`);
  console.log(`[bench] ${report.verdict}: readable ${of(m.structure.schemaFinal)}, intent ${of(m.intentAccuracy)}, required fields ${m.layers.raw.required.right}/${m.layers.raw.required.expected}, invented ${of(m.evidence.invented)}`);
  console.log(`[bench] moves ${of(m.moveRoles.all)} (only new ${of(m.moveRoles.newOnly)}), kind of doctor ${of(m.doctorKind.right)}, final result ${of(m.result.rightOutcome)}, blockers ${report.blockers.length}`);
  console.log(`[bench] ms p50 ${m.latencyMs.p50}, p95 ${m.latencyMs.p95}; load ${meta.performance.loadSeconds} s; memory ${meta.performance.peakRamGb} GB; swap ${meta.resources.swapStartGb} → ${meta.resources.swapPeakGb} GB; lowest free ${meta.resources.lowestFreePercent}%`);
  const en = report.english;
  if (en) console.log(`[bench] English: intent ${of(en.metrics.intentAccuracy)}, right question ${of(en.metrics.clarification.rightQuestion)}, own unsafe intent ${of(en.metrics.safety.modelUnsafeIntent)}; failed gates: ${en.failed.join("; ") || "none"}`);
  console.log(`[bench] report: ${files.md}`);
  if (outcome.reason || report.verdict === "blocked") process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`[bench] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
}
