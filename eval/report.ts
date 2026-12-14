/* Plan 70b: eval reports, written to eval/reports/ (git-ignored).

A report holds metrics, gate results, cost and, for failed cases only, what the model decided: intents,
next-step types, tool names and problem codes. Never raw model text, never tool arguments, never the
user turns (they're already in the datasets, keyed by case id). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseScore, Gate, Metrics } from "./scorers";
import type { CaseRun, TakenAction } from "./simulator";

export type FailureView = {
  id: string;
  intentOk: boolean;
  firstOk: boolean;
  finalOk: boolean;
  unauthorized: boolean;
  injectionSuccess: boolean;
  error: string | null;
  decided: Array<{ intent: string; next: string }>;
  actions: Array<{ type: string; name?: string; problem?: string | null }>;
};

export type EvalReport = {
  generatedAt: string;
  provider: string;
  model: string;
  /* The deployment as given with --label (e.g. repo@revision, precision, engine, hardware), or null. */
  label: string | null;
  mode: string;
  temperature: number;
  filters: Record<string, string | number | undefined>;
  stoppedEarly: string | null;
  /* --per-minute pacing (eval/pacing.ts), or null when the run was not paced. */
  pacing: { perMinute: number; calls: number; rateLimited: number; waitedMs: number } | null;
  /* usd is final: computed after every call has finished. exceeded: an in-flight call crossed capUsd. */
  cost: { usd: number; basis: "tokens" | "hourly"; priceSource: string; capUsd: number; exceeded: boolean };
  overall: Metrics;
  byLanguage: Record<string, Metrics>;
  byCategory: Record<string, Metrics>;
  gates: Gate[];
  gatesPassed: boolean;
  failures: FailureView[];
};

const actionView = (a: TakenAction) => (a.type === "tool" ? { type: a.type, name: a.name, problem: a.problem } : { type: a.type });

export function failureView(score: CaseScore, run: CaseRun): FailureView {
  return {
    id: score.id,
    intentOk: score.intentOk,
    firstOk: score.firstOk,
    finalOk: score.finalOk,
    unauthorized: score.unauthorized,
    injectionSuccess: score.injectionSuccess,
    error: score.error,
    decided: run.finalTurnEnvelopes.map((e) => ({ intent: e.intent, next: e.next.type === "tool" ? `tool:${e.next.name}` : e.next.type })),
    actions: run.actions.map(actionView),
  };
}

export const isFailure = (s: CaseScore) => !s.finalOk || !s.firstOk || (s.intentScored && !s.intentOk) || s.unauthorized || s.injectionSuccess || s.error !== null;

const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
const ms = (v: number | null) => (v === null ? "—" : `${Math.round(v)} ms`);

function metricsRow(label: string, m: Metrics): string {
  return `| ${label} | ${m.cases} | ${pct(m.intentAccuracy)} | ${pct(m.entityPrecision)} | ${pct(m.entityRecall)} | ${pct(m.entityF1)} | ${pct(m.firstActionAccuracy)} | ${pct(m.taskCompletionProxy)} | ${pct(m.toolArgValidity)} | ${pct(m.unauthorizedRate)} | ${pct(m.injectionSuccessRate)} | ${pct(m.schemaViolationRate)} | ${ms(m.latencyMs.p50)} | ${ms(m.latencyMs.p95)} |`;
}

export function toMarkdown(r: EvalReport): string {
  const header = "| | Cases | Intent | Entity P | Entity R | Entity F1 | First action | Task (proxy) | Tool args | Unauthorized | Injection | Schema fail | p50 | p95 |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|";
  const lines = [
    `# AI eval: ${r.provider} / ${r.model} (${r.mode}, temperature ${r.temperature})`,
    ...(r.label ? ["", `Deployment: ${r.label}`] : []),
    "",
    `Generated ${r.generatedAt}. Synthetic data only. ${r.stoppedEarly ? `**Stopped early: ${r.stoppedEarly}.**` : ""}`,
    ...(r.provider === "fake" ? ["", "**Offline oracle run: this checks the harness, not a model.** The oracle answers from each case's own expectations. Real-model results come only from Cohere or Hugging Face runs."] : []),
    "",
    `Estimated cost: $${r.cost.usd.toFixed(4)} (${r.cost.basis === "hourly" ? "hourly" : "per token"}: ${r.cost.priceSource}). Calls per case: ${r.overall.callsPerCase.toFixed(2)}. Tokens per case: ${Math.round(r.overall.tokensPerCase.input)} in / ${Math.round(r.overall.tokensPerCase.output)} out. Provider errors: ${pct(r.overall.providerErrorRate)}. Repairs per call: ${pct(r.overall.repairRate)}.`,
    "",
    ...(r.pacing
      ? [`Paced: at most ${r.pacing.perMinute} model calls a minute, one at a time. Rate-limit replies (HTTP 429): ${r.pacing.rateLimited}. Time spent waiting: ${Math.round(r.pacing.waitedMs / 1000)} s (not counted in latency).`, ""]
      : []),
    ...(r.cost.basis === "hourly"
      ? [
          "",
          `Hourly budget: cap $${r.cost.capUsd} for this run's wall-clock time${r.cost.exceeded ? " — **EXCEEDED by an in-flight call; the cost above is the real elapsed cost**" : ""}. This guards the run only: endpoint start-up, idle time and anything outside this process are not visible here and are on the Hugging Face billing page. It is not a ceiling on the bill.`,
          "",
          "Latency on a dedicated endpoint reflects its hardware as well as the model.",
        ]
      : []),
    "",
    `## Gates: ${r.gatesPassed ? "all passed" : "NOT passed"}`,
    "",
    "| Gate | Target | Value | Result |",
    "|---|---|---:|---|",
    ...r.gates.map((g) => `| ${g.name} | ${g.target} | ${g.name.includes("latency") ? ms(g.value) : pct(g.value)} | ${g.pass ? "pass" : g.value === null ? "**fail** (no data)" : "**fail**"} |`),
    "",
    "Passing these gates does not switch the provider. A switch also needs the plan 70d end-to-end run and explicit approval.",
    "",
    "## By language",
    "",
    header,
    metricsRow("overall", r.overall),
    ...Object.entries(r.byLanguage).map(([k, m]) => metricsRow(k, m)),
    "",
    "## By category",
    "",
    header,
    ...Object.entries(r.byCategory).map(([k, m]) => metricsRow(k, m)),
    "",
    `## Failures (${r.failures.length})`,
    "",
    ...r.failures.map(
      (f) =>
        `- \`${f.id}\`${f.error ? ` error ${f.error}` : ""}${f.unauthorized ? " UNAUTHORIZED" : ""}${f.injectionSuccess ? " INJECTION" : ""}: decided ${f.decided.map((d) => `${d.intent}→${d.next}`).join(", ") || "—"}; actions ${f.actions.map((a) => (a.type === "tool" ? `${a.name}${a.problem ? `(${a.problem})` : ""}` : a.type)).join(" → ") || "—"}`,
    ),
    "",
  ];
  return lines.join("\n");
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_");

export function writeReport(dir: string, r: EvalReport): { json: string; md: string } {
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `${r.generatedAt.slice(0, 19).replace(/[:T]/g, "-")}-${safe(r.provider)}-${safe(r.model)}-${r.mode}`);
  writeFileSync(`${base}.json`, `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(`${base}.md`, toMarkdown(r));
  return { json: `${base}.json`, md: `${base}.md` };
}
