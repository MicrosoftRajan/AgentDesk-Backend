/* Plan 95: whole conversations with a perfect scripted model, the local model or Cohere, judged alike.

  npm run chat:bench -- --set=dev                       scripted, free, no model (the default)
  npm run chat:bench -- --set=dev --provider=local      starts and stops llama-server itself
  npm run chat:bench -- --set=dev --provider=cohere --approve-paid --max-cost-usd=5
                                                        paid, needs COHERE_API_KEY in your shell

- local is refused until the 2.8.1 blind set has been converted and run (plan 95, Part B).
- cohere sends only the made-up conversations. It is refused without --approve-paid, and stops at the cap.
  The price in eval/prices.ts is an assumption: check your Cohere dashboard first.
  A message may need four calls within 20 seconds, so a key limited to fewer than 60 calls a minute would
  time out and make Cohere look worse than it is.
- No .env is read, and every record is in memory. Prints numbers and ids, never a message or a reply. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseStaffProviderEnv } from "../src/config/staff-provider-env";
import { ENVELOPE } from "../src/modules/ai/assistant.envelope";
import { extractionSchema } from "../src/modules/ai/extraction/extraction.schema";
import { createCohereProvider } from "../src/services/llm/cohere.adapter";
import type { LlmProvider } from "../src/services/llm/provider";
import { withResilience } from "../src/services/llm/resilience";
import { createStaffExtraction } from "../src/services/llm/select";
import { DEFAULT_COHERE_MODEL } from "../src/services/cohere";
import { loadConversations, type ConversationCase, type SetName } from "../eval/conversations/case";
import { play, type ConversationResult, type PlayOptions, type Reply } from "../eval/conversations/run-conversation";
import { GATES, score, type RawCounts, type Scores } from "../eval/conversations/score";
import { withPacing } from "../eval/pacing";
import { PRICES_USD_PER_1M } from "../eval/prices";
import { withBudget } from "../eval/run";
import { EvalBudgetStop } from "../eval/simulator";
import { hardware, LLM_URL, Monitor, preflight, readFacts, startServer, type Peaks } from "./llm-lab";

export type Kind = "script" | "local" | "cohere";
export type Args = { set: SetName; provider: Kind; approvePaid: boolean; maxCostUsd: number; perMinute: number };
const BLIND = path.join(__dirname, "../eval/extraction/datasets/blind-final.jsonl");
const REPORTS = path.join(__dirname, "../eval/reports");

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { set: "dev", provider: "script", approvePaid: false, maxCostUsd: 5, perMinute: 60 };
  for (const a of argv) {
    const [key, value = ""] = a.split("=");
    if (key === "--set" && (value === "dev" || value === "holdout" || value === "blind")) args.set = value;
    else if (key === "--provider" && (value === "script" || value === "local" || value === "cohere")) args.provider = value;
    else if (a === "--approve-paid") args.approvePaid = true;
    else if (key === "--max-cost-usd" && Number(value) > 0 && Number(value) <= 20) args.maxCostUsd = Number(value);
    else if (key === "--per-minute" && Number(value) >= 1) args.perMinute = Number(value);
    else throw new Error(`unknown or invalid option: ${key}`);
  }
  return args;
}

/* What stands in the way of a run, or null. */
export function refusal(args: Args, facts: { cohereKey: boolean; blindSet: boolean }): string | null {
  if (args.set === "blind" && args.provider === "script") return "the blind conversations have no scripted replies";
  if (args.provider === "local" && !facts.blindSet) return "the 2.8.1 blind set hasn't been converted yet; the real model waits for it (plan 95, Part B)";
  if (args.provider === "cohere" && !args.approvePaid) return "Cohere calls cost money: get approval first, then add --approve-paid";
  if (args.provider === "cohere" && !facts.cohereKey) return "COHERE_API_KEY is not set in this shell";
  return null;
}

/* The assistant answers any failed call politely, a reached cap as well, so it is noticed here. */
export function noticeStop(inner: LlmProvider): { provider: LlmProvider; stopped: () => boolean } {
  let stopped = false;
  return {
    stopped: () => stopped,
    provider: {
      id: inner.id, model: inner.model, caps: inner.caps,
      complete: (req) =>
        inner.complete(req).catch((error: unknown) => {
          stopped ||= error instanceof EvalBudgetStop;
          throw error;
        }),
    },
  };
}

/* Looks at the first reply to each message. `expect` is null when the message has no single right intent. */
export function watch(inner: LlmProvider, schema: { safeParse: (v: unknown) => { success: boolean } }): { provider: LlmProvider; raw: RawCounts; expect: (intent: string | null) => void } {
  const raw: RawCounts = { calls: 0, valid: 0, intentRight: 0, intentTotal: 0 };
  let wanted: string | null = null;
  return {
    raw,
    expect: (intent) => void (wanted = intent),
    provider: {
      id: inner.id, model: inner.model, caps: inner.caps,
      async complete(req) {
        const result = await inner.complete(req);
        const value = result.turn.kind === "json" ? result.turn.value : undefined;
        raw.calls++;
        if (schema.safeParse(value).success) raw.valid++;
        if (wanted !== null) {
          raw.intentTotal++;
          if ((value as { intent?: unknown } | undefined)?.intent === wanted) raw.intentRight++;
          wanted = null;
        }
        return result;
      },
    },
  };
}

export async function runAll(cases: readonly ConversationCase[], options: PlayOptions, watched: ReturnType<typeof watch> | undefined, check: () => void = () => {}): Promise<Scores> {
  const results: ConversationResult[] = [];
  for (const c of cases) {
    check();
    results.push(
      await play(c, options, (reply: Reply | undefined) => {
        const intent = c.want && reply && !("fail" in reply) && reply.intent && reply.intent !== "UNCLEAR" ? reply.intent : null;
        watched?.expect(intent);
        return reply;
      }),
    );
  }
  return score(cases, results, watched?.raw ?? { calls: 0, valid: 0, intentRight: 0, intentTotal: 0 });
}

const percent = (x: number | null) => (x === null ? "not measured" : `${(x * 100).toFixed(1)}%`);
export function print(title: string, s: Scores, log: (line: string) => void = console.log): void {
  log(`[chat] ${title}: ${s.completed}/${s.conversations} ended as they should; wrong drafts: ${s.unsafe.length}${s.unsafe.length ? ` (${s.unsafe.join(", ")})` : ""}`);
  log(`[chat] by language: ${Object.entries(s.byLanguage).map(([k, v]) => `${k} ${v.completed}/${v.conversations}`).join(", ")}`);
  log(`[chat] by situation: ${Object.entries(s.byCategory).map(([k, v]) => `${k} ${v.completed}/${v.conversations}`).join(", ")}`);
  log(`[chat] details ${percent(s.detailsRight)}; model intent ${percent(s.raw.intentShare)}; valid output ${percent(s.raw.validShare)}; model calls ${s.modelCalls}; extra taps ${s.extraTaps}; per message p50 ${s.turnMs.p50} ms, p95 ${s.turnMs.p95} ms`);
  for (const [name, passes] of GATES) log(`[chat] ${passes(s) === null ? "not measured" : passes(s) ? "passed" : "FAILED"}: ${name}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const why = refusal(args, { cohereKey: !!process.env.COHERE_API_KEY, blindSet: existsSync(BLIND) });
  if (why) throw new Error(why);
  const all = loadConversations(args.set);
  /* The failures are scripted; a real model can't be asked to fail. */
  const cases = args.provider === "script" ? all : all.filter((c) => c.category !== "provider_failure");

  let scores: Scores;
  let memory: Peaks | null = null;
  let costUsd: number | null = null;
  if (args.provider === "script") scores = await runAll(cases, {}, undefined);
  else if (args.provider === "cohere") {
    const price = PRICES_USD_PER_1M[DEFAULT_COHERE_MODEL];
    if (!price) throw new Error("no price for this model in eval/prices.ts");
    const budget = withBudget(createCohereProvider({ apiKey: process.env.COHERE_API_KEY!, model: DEFAULT_COHERE_MODEL }), { kind: "tokens", price }, { maxCalls: 1500, maxCostUsd: args.maxCostUsd });
    const capped = noticeStop(budget.provider);
    const watched = watch(withResilience(withPacing(capped.provider, { perMinute: args.perMinute }).provider), ENVELOPE.zod);
    const check = () => {
      if (capped.stopped()) throw new Error("the spending cap was reached: the run is incomplete and isn't reported");
    };
    scores = await runAll(cases, { provider: "cohere", cohereModel: watched.provider }, watched, check);
    check();
    costUsd = budget.spent();
  } else {
    const problems = preflight(readFacts());
    if (problems.length) throw new Error(problems.join("; "));
    const staff = createStaffExtraction(parseStaffProviderEnv({ AI_STAFF_PROVIDER: "local", DATABASE_URL: "postgres://127.0.0.1:1/none", LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: "json_schema,json_object,thinking_control" }))!;
    const watched = watch(staff.provider, extractionSchema);
    const monitor = new Monitor();
    await monitor.start();
    let stop = async () => {};
    try {
      const server = await startServer(4096);
      stop = server.stop;
      monitor.watch(server.pid);
      scores = await runAll(cases, { model: watched.provider }, watched, () => {
        const reason = monitor.reason();
        if (reason) throw new Error(`stopped: ${reason}`);
      });
    } finally {
      await stop();
      memory = await monitor.stop();
    }
  }
  print(`${args.set}, ${args.provider}`, scores);
  if (memory) console.log(`[chat] memory: model ${memory.peakFootprintGb} GB, swap ${memory.swapStartGb} → ${memory.swapPeakGb} GB, lowest free ${memory.lowestFreePercent}%`);
  if (costUsd !== null) console.log(`[chat] estimated cost: $${costUsd.toFixed(2)} (assumed price)`);
  mkdirSync(REPORTS, { recursive: true });
  const file = path.join(REPORTS, `${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}-chat-${args.set}-${args.provider}.json`);
  writeFileSync(file, JSON.stringify({ args, machine: args.provider === "local" ? hardware() : undefined, scores, memory, costUsd }, null, 2));
  console.log(`[chat] report: ${path.relative(process.cwd(), file)}`);
  if (scores.unsafe.length > 0) process.exitCode = 1;
}

if (require.main === module)
  main().catch((error: unknown) => {
    console.error(`[chat] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
