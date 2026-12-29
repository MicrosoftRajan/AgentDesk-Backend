/* Plan 86: the offline extraction eval. No model, key, network or database.

  npm run eval:extraction                               # the perfect and silent controls
  npm run eval:extraction -- --source=faulty            # hand-written bad replies
  npm run eval:extraction -- --replies=<file.jsonl>     # recorded replies of a model
  --set=main|dev|holdout|final                          # plan 90; main (dataset 1.0.0) is the default
  filters: --lang=en|hi|hinglish|mixed --category=<name> --split=dev|holdout|final

When <file>.meta.json is next to the replies, as npm run llm:bench writes it, it goes into the report. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CATEGORIES, DATASET_VERSION, EXTRA_CATEGORIES, LANGS, SETS, loadCases, loadSet, type ExtractionCase, type SetName } from "./case.schema";
import { scoreReply, type CaseResult } from "./layers";
import { buildReport, runMetaSchema, writeReport, type Report, type RunMeta } from "./report";
import { faulty, loadReplies, perfect, recorded, silent, type ReplySource } from "./sources";

export const REPORT_DIR = join(__dirname, "..", "reports");

export async function scoreAll(source: ReplySource, cases: readonly ExtractionCase[]): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (const c of cases) out.push(scoreReply(c, await source.reply(c)));
  return out;
}

export type Options = { filters?: Record<string, string>; now?: () => Date; dataset?: readonly ExtractionCase[]; set?: SetName; run?: RunMeta };
export async function evaluate(source: ReplySource, options: Options = {}): Promise<{ report: Report; results: CaseResult[] }> {
  const dataset = options.dataset ?? (options.set ? loadSet(options.set) : loadCases());
  const filters = options.filters ?? {};
  /* A run of part of a set, or one that was cut short, is scored on the cases it reached. */
  if (options.run && (options.run.scope !== "all" || !options.run.complete) && source.replies) source = { ...source, only: source.replies };
  const cases = dataset.filter(
    (c) => (!filters.lang || c.lang === filters.lang) && (!filters.category || c.category === filters.category) && (!filters.split || c.split === filters.split) && (!source.only || source.only.has(c.id)),
  );
  if (cases.length === 0) throw new Error("no cases match the filters");
  const results = await scoreAll(source, cases);
  const report = buildReport(
    {
      generatedAt: (options.now ?? (() => new Date()))().toISOString(),
      source: { name: source.name, kind: source.kind },
      dataset: { version: DATASET_VERSION, sha256: createHash("sha256").update(JSON.stringify(dataset)).digest("hex"), totalCases: dataset.length },
      filters,
      ...(options.set ? { acceptance: options.set === "main" || options.set === "final" } : {}),
      ...(options.run ? { run: options.run } : {}),
    },
    results,
    await scoreAll(silent, cases),
  );
  return { report, results };
}

const FILTERS: Record<string, readonly string[]> = { lang: LANGS, category: [...CATEGORIES, ...EXTRA_CATEGORIES], split: ["dev", "holdout", "final"] };
const CONTROLS: Record<string, () => ReplySource> = { perfect: () => perfect, silent: () => silent, faulty: () => faulty() };

/* The settings a reply file was made with, if they were saved beside it. */
export function readMeta(repliesPath: string): RunMeta | undefined {
  const path = repliesPath.replace(/\.jsonl$/, ".meta.json");
  if (path === repliesPath || !existsSync(path)) return undefined;
  const parsed = runMetaSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path} isn't a benchmark's settings`);
  return parsed.data;
}

export function parseArgs(argv: readonly string[]): { sources: ReplySource[]; filters: Record<string, string>; set?: SetName; run?: RunMeta } {
  let set: SetName | undefined;
  let run: RunMeta | undefined;
  const filters: Record<string, string> = {};
  let sources: ReplySource[] | null = null;
  for (const arg of argv) {
    const [, name, value] = /^--([a-z]+)=(.+)$/.exec(arg) ?? [];
    if (!name || !value) throw new Error("expected --name=value");
    if (name === "source" || name === "replies") {
      if (sources) throw new Error("use one --source or one --replies");
      if (name === "replies") [sources, run] = [[recorded(basename(value, ".jsonl"), loadReplies(value))], readMeta(value)];
      else if (Object.hasOwn(CONTROLS, value)) sources = [CONTROLS[value]!()];
      else throw new Error(`--source must be one of ${Object.keys(CONTROLS).join(", ")}`);
    } else if (name === "set") {
      set = SETS.find((x) => x === value);
      if (!set) throw new Error(`--set must be one of ${SETS.join(", ")}`);
    } else if (!Object.hasOwn(FILTERS, name)) throw new Error(`unknown option --${name}`);
    else if (!FILTERS[name]!.includes(value)) throw new Error(`--${name} must be one of ${FILTERS[name]!.join(", ")}`);
    else filters[name] = value;
  }
  /* Replies are scored on the set they were made for: any other case would count as no reply. */
  if (run && set && run.set !== set) throw new Error(`these replies were made for --set=${run.set}`);
  set ??= run?.set;
  return { sources: sources ?? [perfect, silent], filters, ...(set ? { set } : {}), ...(run ? { run } : {}) };
}

async function main() {
  const { sources, filters, set, run } = parseArgs(process.argv.slice(2));
  const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)}%`);
  for (const source of sources) {
    const { report } = await evaluate(source, { filters, set, run });
    const { raw, checked, contract } = report.overall.layers;
    const files = writeReport(REPORT_DIR, report);
    console.log(`[extraction] ${source.name}: ${report.verdict}, ${report.overall.cases} cases, intent ${pct(report.overall.intentAccuracy.rate)}`);
    console.log(`[extraction]   fields found (recall): raw ${pct(raw.all.recall)}, checked ${pct(checked.all.recall)}, contract ${pct(contract.all.recall)}`);
    console.log(`[extraction]   release-blocking cases: ${report.blockers.length}`);
    console.log(`[extraction]   report: ${files.md}`);
    if (report.verdict === "blocked") process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`[extraction] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
}
