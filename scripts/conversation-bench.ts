/* Plan 95: whole conversations with a perfect scripted model or the local model, judged alike.

  npm run chat:bench -- --set=dev                       scripted, free, no model (the default)
  npm run chat:bench -- --set=dev --provider=local      starts and stops llama-server itself

- local is refused until the English blind sentences were run without a safety failure (plan 97). One exception, which
  the owner approved on 2026-12-28: --set=dev --before-blind, for an early look. It doesn't count towards passing 2.9.
- English is scored apart: it decides the release. Hindi, Hinglish and mixed script are information, but a wrong
  draft fails the run in any language. --lang=en plays one language only.
- No .env is read, and every record is in memory. Prints numbers and ids, never a message or a reply. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseLocalLlmEnv } from "../src/config/local-llm-env";
import { extractionSchema } from "../src/modules/ai/extraction/extraction.schema";
import type { LlmProvider } from "../src/services/llm/provider";
import { createStaffExtraction } from "../src/services/llm/select";
import { loadConversations, type ConversationCase, type SetName } from "../eval/conversations/case";
import { play, type ConversationResult, type PlayOptions, type Reply } from "../eval/conversations/run-conversation";
import { GATES, score, type RawCounts, type Scores } from "../eval/conversations/score";
import { LANGS, type Lang } from "../eval/extraction/case.schema";
import { englishBlindIsClean } from "./blind-gate";
import { hardware, LLM_URL, Monitor, preflight, readFacts, startServer, type Peaks } from "./llm-lab";

export type Kind = "script" | "local";
export type Args = { set: SetName; provider: Kind; beforeBlind: boolean; lang?: Lang };
const REPORTS = path.join(__dirname, "../eval/reports");

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { set: "dev", provider: "script", beforeBlind: false };
  for (const a of argv) {
    const [key, value = ""] = a.split("=");
    if (key === "--set" && (value === "dev" || value === "holdout" || value === "blind" || value === "blind-en")) args.set = value;
    else if (key === "--lang" && LANGS.some((l) => l === value)) args.lang = value as Lang;
    else if (key === "--provider" && (value === "script" || value === "local")) args.provider = value;
    else if (a === "--before-blind") args.beforeBlind = true;
    else throw new Error(`unknown or invalid option: ${key}`);
  }
  return args;
}

/* What stands in the way of a run, or null. */
export function refusal(args: Args, facts: { blindSet: boolean }): string | null {
  if (args.set.startsWith("blind") && args.provider === "script") return "the blind conversations have no scripted replies";
  if (args.provider === "local" && !facts.blindSet && !(args.beforeBlind && args.set === "dev")) return "the English blind set hasn't been run without a safety failure yet; the real model waits for it (plan 97)";
  return null;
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

export type Part = "English (release)" | "Hindi, Hinglish, mixed (information)";
export const partsOf = (cases: readonly ConversationCase[]): Array<[Part, ConversationCase[]]> => {
  const parts: Array<[Part, ConversationCase[]]> = [["English (release)", cases.filter((c) => c.language === "en")], ["Hindi, Hinglish, mixed (information)", cases.filter((c) => c.language !== "en")]];
  return parts.filter(([, mine]) => mine.length > 0);
};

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
  const why = refusal(args, { blindSet: await englishBlindIsClean() });
  if (why) throw new Error(why);
  const all = loadConversations(args.set).filter((c) => !args.lang || c.language === args.lang);
  /* The failures are scripted; a real model can't be asked to fail. */
  const cases = args.provider === "script" ? all : all.filter((c) => c.category !== "provider_failure");

  const parts = partsOf(cases);
  if (parts.length === 0) throw new Error("no conversation in that language");
  const scores: Partial<Record<Part, Scores>> = {};
  let memory: Peaks | null = null;
  if (args.provider === "script") for (const [part, mine] of parts) scores[part] = await runAll(mine, {}, undefined);
  else {
    const problems = preflight(readFacts());
    if (problems.length) throw new Error(problems.join("; "));
    const staff = createStaffExtraction(parseLocalLlmEnv({ LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: "json_schema,json_object,thinking_control" }));
    const monitor = new Monitor();
    await monitor.start();
    let stop = async () => {};
    try {
      const server = await startServer(4096);
      stop = server.stop;
      monitor.watch(server.pid);
      for (const [part, mine] of parts) {
        const watched = watch(staff.provider, extractionSchema);
        scores[part] = await runAll(mine, { model: watched.provider }, watched, () => {
          const reason = monitor.reason();
          if (reason) throw new Error(`stopped: ${reason}`);
        });
      }
    } finally {
      await stop();
      memory = await monitor.stop();
    }
  }
  for (const [part, s] of Object.entries(scores)) print(`${args.set}, ${args.provider === "script" ? "scripted replies" : args.provider}, ${part}`, s);
  if (memory) console.log(`[chat] memory: model ${memory.peakFootprintGb} GB, swap ${memory.swapStartGb} → ${memory.swapPeakGb} GB, lowest free ${memory.lowestFreePercent}%`);
  mkdirSync(REPORTS, { recursive: true });
  const file = path.join(REPORTS, `${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}-chat-${args.set}-${args.provider}.json`);
  writeFileSync(file, JSON.stringify({ args, machine: args.provider === "local" ? hardware() : undefined, scores, memory }, null, 2));
  console.log(`[chat] report: ${path.relative(process.cwd(), file)}`);
  if (Object.values(scores).some((s) => s.unsafe.length > 0)) process.exitCode = 1;
}

if (require.main === module)
  main().catch((error: unknown) => {
    console.error(`[chat] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
