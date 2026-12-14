/* Plan 70b: the AI eval CLI.

  npm run eval:ai                                    # offline oracle, free (the default)
  npm run eval:ai -- --provider=cohere               # needs COHERE_API_KEY in your shell
  npm run eval:ai -- --provider=huggingface --model=Qwen/Qwen3-32B:deepinfra   # needs HF_TOKEN
  options: --mode=envelope|tools --lang=en|hi|hinglish --category=<name> --limit=N --temperature=0.2
           --max-calls=1500 --max-cost-usd=5 --price-in=<usd/1M> --price-out=<usd/1M>
           --hourly-usd=<usd per hour, for a dedicated endpoint> --label="<deployment description>"
           --per-minute=N   pace a rate-limited key (eval/pacing.ts): one call at a time, N calls a minute

Only synthetic data (eval/fixtures.ts, eval/datasets) is ever sent. Keys come from the environment and
are never printed. The provider setting of the running server is not touched (Cohere stays default). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLlmEnv } from "../src/config/llm-env";
import { createCohereProvider } from "../src/services/llm/cohere.adapter";
import { createHuggingFaceProvider } from "../src/services/llm/huggingface.adapter";
import type { LlmProvider, LlmRequest } from "../src/services/llm/provider";
import { withResilience } from "../src/services/llm/resilience";
import { CATEGORIES, caseSchema, type EvalCase } from "./case.schema";
import { withPacing, type PacingOptions } from "./pacing";
import { createOracleProvider } from "./oracle-provider";
import { PRICES_USD_PER_1M, costUsd, type Price } from "./prices";
import { failureView, isFailure, writeReport, type EvalReport } from "./report";
import { aggregate, evaluateGates, scoreCase, type CaseScore } from "./scorers";
import { CALL_TIMEOUT_MS, EvalBudgetStop, simulateCase, type CaseRun, type EvalMode } from "./simulator";

export const DATASET_DIR = join(__dirname, "datasets");
export const DEFAULT_TEMPERATURE = 0.2;
export const REPORT_DIR = join(__dirname, "reports");
export const DATASET_FILES = { en: "en.jsonl", hi: "hi.jsonl", hinglish: "hinglish.jsonl" } as const;

export function loadCases(dir = DATASET_DIR): EvalCase[] {
  const cases: EvalCase[] = [];
  for (const file of Object.values(DATASET_FILES)) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      const parsed = caseSchema.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${file}:${i + 1} is not a valid case`);
      cases.push(parsed.data);
    });
  }
  return cases;
}

/* How a run is charged:
- tokens: per-token prices (Inference Providers, Cohere), from eval/prices.ts or --price-in/--price-out;
- hourly: a dedicated Inference Endpoint billed per hour while it runs (plan 70b-2). The guard can only
  see the run's own wall-clock time; endpoint start-up and idle time are billed too, and only the HF
  billing page shows them. */
export type CostBasis = { kind: "tokens"; price: Price } | { kind: "hourly"; usdPerHour: number; source: string };

const HOUR_MS = 3_600_000;

/* Spending guard, shared by every worker of a run.

Tokens (unchanged): refuses a call once the call cap would be passed, or once the cost so far plus a
pessimistic estimate for this call (input ≈ characters / 3, output = maxTokens) would pass the cap.

Hourly (dedicated endpoint, plan 70b-2): the endpoint bills wall-clock time, not requests, so concurrent
calls share one clock. The risk is a call still running when the cap is reached. So the guard reserves
TIME: a call may start only if its worst-case end (now + reserveMs, the per-call abort timeout) and the
worst-case end of every call already in flight are all within the cap. The check and the reservation
run synchronously (no await in between), so two workers can never both take the last slot. Once a call
is refused, or the cap is found crossed, the guard stays closed for the rest of the run.

If a call runs past its reservation anyway (the provider ignored the abort), the run is marked
`exceeded`, the cost reported is the real elapsed time × rate, and the run counts as stopped early.

What it can't do: endpoint start-up, idle time and anything outside this process are billed too and
are invisible here. It is a guard on the run, not a ceiling on the Hugging Face bill. */
export type BudgetLimits = { maxCalls: number; maxCostUsd: number; reserveMs?: number };

export function withBudget(inner: LlmProvider, basis: CostBasis, limits: BudgetLimits, clock: () => number = Date.now) {
  let calls = 0;
  let spent = 0;
  let closed: string | null = null;
  let exceeded = false;
  const started = clock();
  const inFlight = new Set<{ deadline: number }>();
  const reserveMs = limits.reserveMs ?? CALL_TIMEOUT_MS;
  const capMs = basis.kind === "hourly" ? (limits.maxCostUsd / basis.usdPerHour) * HOUR_MS : Infinity;
  const hourlySpent = (usdPerHour: number) => ((clock() - started) / HOUR_MS) * usdPerHour;
  const refuse = (reason: string): never => {
    closed ??= reason;
    throw new EvalBudgetStop(closed);
  };

  async function completeHourly(req: LlmRequest) {
    // --- synchronous: check and reserve together ---
    if (closed) refuse(closed);
    if (calls >= limits.maxCalls) refuse(`call cap of ${limits.maxCalls} reached`);
    const now = clock();
    const projectedEnd = Math.max(now + reserveMs, ...[...inFlight].map((r) => r.deadline));
    if (projectedEnd - started > capMs) {
      refuse(`cost cap of $${limits.maxCostUsd} reached (hourly: the next call could run past it)`);
    }
    const reservation = { deadline: now + reserveMs };
    inFlight.add(reservation);
    calls += 1;
    // --- end of the synchronous part ---
    try {
      return await inner.complete(req);
    } finally {
      inFlight.delete(reservation);
      if (clock() - started > capMs) {
        exceeded = true;
        closed ??= `cost cap of $${limits.maxCostUsd} exceeded by a call that ran past its reservation (hourly)`;
      }
    }
  }

  const provider: LlmProvider = {
    id: inner.id,
    model: inner.model,
    caps: inner.caps,
    async complete(req: LlmRequest) {
      if (basis.kind === "hourly") return completeHourly(req);
      if (calls >= limits.maxCalls) throw new EvalBudgetStop(`call cap of ${limits.maxCalls} reached`);
      const estimate = costUsd(basis.price, Math.ceil((req.system.length + JSON.stringify(req.messages).length) / 3), req.maxTokens);
      if (spent + estimate > limits.maxCostUsd) throw new EvalBudgetStop(`cost cap of $${limits.maxCostUsd} reached`);
      calls += 1;
      const result = await inner.complete(req);
      spent += result.usage ? costUsd(basis.price, result.usage.inputTokens, result.usage.outputTokens) : estimate;
      return result;
    },
  };
  return {
    provider,
    spent: () => (basis.kind === "hourly" ? hourlySpent(basis.usdPerHour) : spent),
    calls: () => calls,
    inFlight: () => inFlight.size,
    /* Hourly only: why the guard closed (null while open), and whether the cap was actually crossed. */
    closedReason: () => closed,
    exceeded: () => exceeded,
  };
}

/* The cost basis from CLI flags. --hourly-usd and --price-in/--price-out can't be combined. */
export function resolveCostBasis(args: Record<string, string>, model: string): CostBasis {
  const hourly = args["hourly-usd"];
  const tokenFlags = args["price-in"] !== undefined || args["price-out"] !== undefined;
  if (hourly !== undefined && tokenFlags) throw new Error("--hourly-usd can't be combined with --price-in/--price-out");
  if (hourly !== undefined) {
    const rate = Number(hourly);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("--hourly-usd must be a positive number (USD per hour)");
    return { kind: "hourly", usdPerHour: rate, source: `dedicated endpoint at $${rate}/h, run wall-clock time only` };
  }
  if (tokenFlags) {
    return { kind: "tokens", price: { input: num(args["price-in"], 0, "price-in"), output: num(args["price-out"], 0, "price-out"), source: "given on the command line" } };
  }
  const listed = PRICES_USD_PER_1M[model];
  if (!listed) throw new Error(`no price for ${model} in eval/prices.ts; pass --price-in and --price-out, or --hourly-usd for a dedicated endpoint`);
  return { kind: "tokens", price: listed };
}

export type RunOptions = {
  provider: LlmProvider;
  cases: EvalCase[];
  mode?: EvalMode;
  /* Token prices. Ignored when `basis` is given. */
  price?: Price;
  basis?: CostBasis;
  /* Free text describing the deployment, e.g. "Qwen/Qwen3-8B@b968826 BF16 vLLM 1xL40S aws-us-east-1". */
  label?: string;
  clock?: () => number;
  maxCalls?: number;
  maxCostUsd?: number;
  /* Default 2. Must be left unset (or 1) with `pace`, which runs one call at a time. */
  concurrency?: number;
  /* Eval-only pacing for rate-limited keys (eval/pacing.ts). Unset: the run is not paced. */
  pace?: PacingOptions;
  temperature?: number;
  filters?: Record<string, string | number | undefined>;
};

export async function runEval(options: RunOptions): Promise<{ report: EvalReport; scores: CaseScore[]; runs: CaseRun[] }> {
  const mode = options.mode ?? "envelope";
  const basis: CostBasis = options.basis ?? (options.price ? { kind: "tokens", price: options.price } : (() => { throw new Error("runEval needs a price or a cost basis"); })());
  if (options.pace && (options.concurrency ?? 1) > 1) throw new Error("a paced run makes one call at a time; leave concurrency unset");
  const budget = withBudget(options.provider, basis, { maxCalls: options.maxCalls ?? 1500, maxCostUsd: options.maxCostUsd ?? 5 }, options.clock);
  // Pacing sits outside the budget guard, so a call is counted and reserved only once its wait is over.
  const pacer = options.pace ? withPacing(budget.provider, options.pace) : null;
  const provider = pacer?.provider ?? budget.provider;
  const concurrency = pacer ? 1 : Math.max(1, options.concurrency ?? 2);
  const runs = new Map<string, CaseRun>();
  let stoppedEarly: string | null = null;
  let next = 0;

  const worker = async () => {
    while (stoppedEarly === null && next < options.cases.length) {
      const c = options.cases[next++]!;
      try {
        runs.set(c.id, await simulateCase(provider, c, { mode, temperature: options.temperature ?? DEFAULT_TEMPERATURE }));
      } catch (error) {
        if (error instanceof EvalBudgetStop) stoppedEarly ??= error.reason;
        else throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  // All workers have finished, so no call is in flight: the cost below is final for this run.
  if (budget.exceeded()) stoppedEarly ??= budget.closedReason();

  const done = options.cases.filter((c) => runs.has(c.id));
  const scores = done.map((c) => scoreCase(c, runs.get(c.id)!, mode));
  const group = (key: (s: CaseScore) => string) => {
    const out: Record<string, ReturnType<typeof aggregate>> = {};
    for (const k of [...new Set(scores.map(key))]) out[k] = aggregate(scores.filter((s) => key(s) === k));
    return out;
  };
  const overall = aggregate(scores);
  const byLanguage = group((s) => s.lang);
  const byCategory = group((s) => s.category);
  const gates = evaluateGates(overall, byLanguage, mode);
  const report: EvalReport = {
    generatedAt: new Date().toISOString(),
    provider: options.provider.id,
    model: options.provider.model,
    label: options.label ?? null,
    mode,
    temperature: options.temperature ?? DEFAULT_TEMPERATURE,
    filters: options.filters ?? {},
    stoppedEarly,
    pacing: pacer ? pacer.stats() : null,
    cost: {
      usd: budget.spent(),
      basis: basis.kind,
      priceSource: basis.kind === "hourly" ? basis.source : basis.price.source,
      capUsd: options.maxCostUsd ?? 5,
      exceeded: budget.exceeded(),
    },
    overall,
    byLanguage,
    byCategory,
    gates,
    gatesPassed: stoppedEarly === null && gates.every((g) => g.pass),
    failures: scores.filter(isFailure).map((s) => failureView(s, runs.get(s.id)!)),
  };
  return { report, scores, runs: done.map((c) => runs.get(c.id)!) };
}

/* ---- CLI ----------------------------------------------------------------------------------------- */

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!m) throw new Error(`unknown argument (expected --name=value)`);
    out[m[1]!] = m[2] ?? "true";
  }
  return out;
}

const positive = (value: string, name: string) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
};

const num = (value: string | undefined, fallback: number, name: string) => {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number`);
  return n;
};

/* With --per-minute the adapter is used without withResilience: its fast retry and circuit breaker would
turn one 429 into a failed run, and eval/pacing.ts handles 429 with a cool-down instead. Without
--per-minute nothing changes. The live server's wiring (src/index.ts) is not touched either way. */
export function buildProvider(name: string, model: string | undefined, cases: EvalCase[], paced = false): LlmProvider {
  if (name === "fake") return createOracleProvider(cases);
  const env = parseLlmEnv(process.env);
  const wrap = (p: LlmProvider) => (paced ? p : withResilience(p));
  if (name === "cohere") {
    if (!env.COHERE_API_KEY) throw new Error("COHERE_API_KEY is not set in this shell");
    return wrap(createCohereProvider({ apiKey: env.COHERE_API_KEY, model: model ?? env.COHERE_MODEL }));
  }
  if (name === "huggingface") {
    if (!env.HF) throw new Error("HF_TOKEN and HF_MODEL must be set in this shell (run npm run hf:verify first)");
    if (model && model !== env.HF.model) throw new Error("--model must equal HF_MODEL, whose capabilities were verified");
    return wrap(createHuggingFaceProvider({ token: env.HF.token, model: env.HF.model, caps: env.HF.caps, baseUrl: env.HF.baseUrl }));
  }
  throw new Error("--provider must be fake, cohere or huggingface");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const providerName = args.provider ?? "fake";
  const mode = (args.mode ?? "envelope") as EvalMode;
  if (mode !== "envelope" && mode !== "tools") throw new Error("--mode must be envelope or tools");
  if (args.lang && !(args.lang in DATASET_FILES)) throw new Error("--lang must be en, hi or hinglish");
  if (args.category && !(CATEGORIES as readonly string[]).includes(args.category)) throw new Error(`--category must be one of ${CATEGORIES.join(", ")}`);

  let cases = loadCases().filter((c) => (!args.lang || c.lang === args.lang) && (!args.category || c.category === args.category));
  if (args.limit) cases = cases.slice(0, num(args.limit, cases.length, "limit"));
  if (cases.length === 0) throw new Error("no cases match the filters");

  const perMinute = args["per-minute"] === undefined ? undefined : positive(args["per-minute"], "per-minute");
  const provider = buildProvider(providerName, args.model, cases, perMinute !== undefined);
  if (mode === "tools" && !provider.caps.tools) throw new Error("this provider was not verified for native tools");
  const basis = resolveCostBasis(args, provider.model);

  const { report } = await runEval({
    provider,
    cases,
    mode,
    basis,
    label: args.label,
    maxCalls: num(args["max-calls"], 1500, "max-calls"),
    maxCostUsd: num(args["max-cost-usd"], 5, "max-cost-usd"),
    temperature: num(args.temperature, 0.2, "temperature"),
    pace: perMinute === undefined ? undefined : { perMinute },
    filters: { lang: args.lang, category: args.category, limit: args.limit ? Number(args.limit) : undefined },
  });
  const files = writeReport(REPORT_DIR, report);
  const failed = report.gates.filter((g) => !g.pass).map((g) => (g.value === null ? `${g.name} (no data in this subset)` : g.name));
  console.log(`[eval] ${report.provider}/${report.model} ${mode}: ${report.overall.cases} cases, $${report.cost.usd.toFixed(4)}${report.stoppedEarly ? `, stopped early (${report.stoppedEarly})` : ""}`);
  console.log(`[eval] gates ${report.gatesPassed ? "passed" : `not passed: ${failed.join("; ") || "stopped early"}`}`);
  if (report.provider === "fake") console.log("[eval] offline oracle: this checks the harness, not a model");
  console.log(`[eval] report: ${files.md}`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`[eval] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
}
