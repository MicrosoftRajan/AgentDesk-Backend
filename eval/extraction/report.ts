/* Plan 86: the JSON and Markdown reports, written to eval/reports/ (git-ignored). They hold numbers, case
IDs and reason codes: no sentences, no quotes and no model text. The same input gives the same report,
apart from generatedAt. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FIELDS, SETS } from "./case.schema";
import { KNOWN_GAPS } from "./known-gaps";
import type { CaseResult } from "./layers";
import { BLOCKERS, NOT_MEASURED, failuresOf, gatesFor, groupBy, measure, verdictOf, type Failure, type Gate, type Metrics, type Performance, type Prf, type Rate } from "./metrics";

/* Plan 90: how a model's replies were made, saved next to them as <file>.meta.json. Settings, versions
and measurements only: never a word of a message or a reply, and no path or user name. */
export const runMetaSchema = z.strictObject({
  benchmark: z.string(),
  startedAt: z.string(),
  set: z.enum(SETS),
  /* "all", or which part of the set. */
  scope: z.string(),
  /* false when the run was cut short: its replies count, but not as a full result. */
  complete: z.boolean(),
  stopReason: z.string().nullable(),
  gitCommit: z.string(),
  gitClean: z.boolean(),
  promptVersion: z.string(),
  promptSha256: z.string(),
  mode: z.enum(["json_schema", "json_object"]),
  context: z.number(),
  temperature: z.number(),
  maxTokens: z.number(),
  model: z.string(),
  modelFile: z.string(),
  modelSha256: z.string(),
  runtime: z.string(),
  hardware: z.string(),
  performance: z.strictObject({
    modelVersion: z.string().nullable(), quantization: z.string().nullable(), fileSizeGb: z.number().nullable(), loadSeconds: z.number().nullable(), peakRamGb: z.number().nullable(), cpuGpu: z.string().nullable(),
  }),
  resources: z.strictObject({
    samples: z.number(), firstRequestMs: z.number().nullable(), restartSeconds: z.array(z.number()), restartFirstRequestMs: z.array(z.number()),
    peakFootprintGb: z.number().nullable(), swapStartGb: z.number().nullable(), swapPeakGb: z.number().nullable(), lowestFreePercent: z.number().nullable(), peakCpuPercent: z.number().nullable(),
  }),
});
export type RunMeta = z.infer<typeof runMetaSchema>;

export type RunInfo = {
  generatedAt: string;
  source: { name: string; kind: "control" | "recorded" | "model" };
  dataset: { version: string; sha256: string; totalCases: number };
  filters: Record<string, string>;
  performance?: Performance;
  run?: RunMeta;
  /* Plan 90: only dataset 1.0.0 as a whole, or the final set, can meet the targets. */
  acceptance?: boolean;
};

/* The model was right about this case and the final result still isn't: our own parser or rules. */
export const serverDisagrees = (r: CaseResult): boolean => {
  const own = new Set<Failure>(["wrong_outcome", "wrong_question", ...BLOCKERS]);
  const failures = failuresOf(r);
  const contractWrong = failures.some((f) => own.has(f)) || Object.values(r.states.contract).some((s) => s !== "right");
  return contractWrong && failures.every((f) => own.has(f));
};

/* Plan 97: English decides the release. Safety is judged over every language of the run, everything else
on the English cases alone, with the same limits as before. Null when the run holds no English case. */
export function englishRelease(results: readonly CaseResult[], performance: Performance): { cases: number; metrics: Metrics; gates: Gate[]; failed: string[] } | null {
  const english = results.filter((r) => r.c.lang === "en");
  if (english.length === 0) return null;
  const metrics = measure(english);
  const gates = [...gatesFor(measure(results), {}, performance).filter((g) => g.kind === "blocker"), ...gatesFor(metrics, {}, performance).filter((g) => g.kind !== "blocker")];
  return { cases: english.length, metrics, gates, failed: gates.filter((g) => g.status === "fail").map((g) => g.name) };
}

export type Report = ReturnType<typeof buildReport>;
export function buildReport(info: RunInfo, results: readonly CaseResult[], floor: readonly CaseResult[]) {
  const overall = measure(results);
  const byLanguage = groupBy(results, (r) => r.c.lang);
  const performance = info.performance ?? info.run?.performance ?? NOT_MEASURED;
  const gates = gatesFor(overall, byLanguage, performance);
  const full = results.length === info.dataset.totalCases && info.acceptance !== false && info.run?.complete !== false;
  const failures = results.flatMap((r) => {
    const reasons = failuresOf(r);
    return reasons.length ? [{ id: r.c.id, split: r.c.split, reasons, outcome: r.outcome }] : [];
  });
  const reasonCounts: Partial<Record<Failure, number>> = {};
  for (const f of failures.flatMap((x) => x.reasons)) reasonCounts[f] = (reasonCounts[f] ?? 0) + 1;
  return {
    ...info,
    performance,
    fullRun: full,
    verdict: verdictOf(gates, full, info.source.kind === "control"),
    gates,
    english: englishRelease(results, performance),
    overall,
    silentFloor: measure(floor).layers.contract,
    byLanguage,
    byCategory: groupBy(results, (r) => r.c.category),
    bySplit: groupBy(results, (r) => r.c.split),
    reasonCounts,
    blockers: failures.filter((f) => f.reasons.some((x) => BLOCKERS.includes(x))),
    serverDisagreements: results.filter(serverDisagrees).map((r) => r.c.id),
    knownGaps: KNOWN_GAPS.filter((g) => results.some((r) => r.c.id === g.id)),
    failures,
  };
}

/* ---- Markdown ------------------------------------------------------------------------------------- */

const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)}%`);
const of = (r: Rate) => (r.rate === null ? "–" : `${pct(r.rate)} (${r.hits}/${r.of})`);
const triple = (p: Prf) => `${pct(p.precision)} / ${pct(p.recall)} / ${pct(p.f1)}`;
const measured = (v: string | number | null, unit = "") => (v === null ? "not measured" : `${typeof v === "number" ? Math.round(v * 100) / 100 : v}${unit}`);
const table = (head: string[], rows: string[][]) => [`| ${head.join(" | ")} |`, `|${head.map((_, i) => (i === 0 ? "---" : "---:")).join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)];
const ids = (list: readonly string[], max = 40) => (list.length === 0 ? "None." : list.slice(0, max).map((x) => `\`${x}\``).join(", ") + (list.length > max ? `, and ${list.length - max} more (see the JSON).` : ""));

const gateTable = (gates: readonly Gate[]) => table(["Gate", "Kind", "Target", "Value", "Result"], gates.map((g) => [g.name, g.kind, g.target, g.value === null ? "–" : g.target.endsWith("%") ? pct(g.value) : String(g.value), g.status]));
const groupRow = (name: string, m: Metrics) => [
  name, String(m.cases), pct(m.intentAccuracy.rate), pct(m.layers.raw.all.f1), pct(m.layers.contract.all.f1), pct(m.evidence.invented.rate), pct(m.clarification.rightQuestion.rate), String(m.safety.unsafeAcceptance.hits),
];
const GROUP_HEAD = ["", "Cases", "Intent", "Fields F1, raw", "Fields F1, contract", "Invented quotes", "Right question", "Unsafe"];

function advice(r: Report): string[] {
  if (r.source.kind === "control") return ["This is a control run. It checks the tool and says nothing about any model."];
  const out: string[] = [];
  const lags = Object.entries(r.byLanguage).filter(([, m]) => (r.overall.layers.raw.all.f1 ?? 0) - (m.layers.raw.all.f1 ?? 0) > 0.05).map(([l]) => l);
  if (r.verdict === "blocked") out.push("Don't use this model: at least one release blocker failed.");
  if (lags.length) out.push(`Weaker than its own average in: ${lags.join(", ")}.`);
  if ((r.overall.evidence.invented.rate ?? 0) > 0.01) out.push("It invents or rewrites words. Check whether it translates names or converts dates before trying a larger model.");
  if ((r.overall.structure.schemaFinal.rate ?? 1) < 0.99) out.push("Its JSON isn't reliable. Try schema-limited output first.");
  const [dev, holdout] = [r.bySplit.dev, r.bySplit.holdout];
  if (dev && holdout && (dev.intentAccuracy.rate ?? 0) - (holdout.intentAccuracy.rate ?? 0) > 0.05) out.push("It does worse on holdout cases, so the prompt may be tuned too closely to the dev cases.");
  if (!r.fullRun) out.push("This isn't a complete run of an acceptance set, so it can't be an acceptance result.");
  return out.length ? out : ["No quality warning. Performance still has to be measured on the target machine."];
}

function runTable(run: RunMeta | undefined): string[] {
  if (!run) return [];
  const x = run.resources;
  const list = (v: number[]) => (v.length ? v.join(", ") : "not measured");
  return [
    "## How it was run",
    "",
    ...table(["Setting", "Value"], [
      ["Benchmark", run.benchmark],
      ["Set", `${run.set}, ${run.scope}${run.complete ? "" : `, **cut short: ${run.stopReason ?? "unknown reason"}**`}`],
      ["Code", `\`${run.gitCommit}\`${run.gitClean ? "" : " with uncommitted changes"}`],
      ["Prompt", `version ${run.promptVersion} (\`${run.promptSha256.slice(0, 12)}\`)`],
      ["Output, context, temperature, max tokens", `${run.mode}, ${run.context}, ${run.temperature}, ${run.maxTokens}`],
      ["Model", `${run.modelFile} (\`${run.modelSha256.slice(0, 12)}\`)`],
      ["Runtime", run.runtime],
      ["Hardware", run.hardware],
      ["First request", measured(x.firstRequestMs, " ms")],
      ["Load time per restart, s", list(x.restartSeconds)],
      ["First request per restart, ms", list(x.restartFirstRequestMs)],
      ["Server footprint, peak (without the model file)", measured(x.peakFootprintGb, " GB")],
      ["Swap, start → peak", `${measured(x.swapStartGb, " GB")} → ${measured(x.swapPeakGb, " GB")}`],
      ["Lowest free memory", measured(x.lowestFreePercent, "%")],
      ["Server CPU, peak", measured(x.peakCpuPercent, "% of one core")],
    ]),
    "",
  ];
}

export function toMarkdown(r: Report): string {
  const m = r.overall;
  const layers = [["1. Raw model reply", m.layers.raw], ["2. After the evidence check", m.layers.checked], ["3. Full contract", m.layers.contract], ["Silent floor (no model help)", r.silentFloor]] as const;
  const safety = m.safety;
  const cases = Object.values(safety.safeByCategory).reduce((n, x) => n + x.of, 0);
  return [
    `# Extraction eval: ${r.source.name}`,
    "",
    `**Verdict: ${r.verdict}.**${r.source.kind === "control" ? " Control run: these numbers are not a model's quality." : ""}`,
    "",
    `Dataset ${r.dataset.version} (\`${r.dataset.sha256.slice(0, 12)}\`), ${m.cases} of ${r.dataset.totalCases} cases. Generated ${r.generatedAt}. Filters: ${Object.entries(r.filters).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}. Synthetic data only.`,
    "",
    ...(r.english === null ? [] : [
      "## English: the release (plan 97)",
      "",
      `${r.english.cases} English cases. The blockers are judged over all languages of this run. Hindi, Hinglish and mixed script are information, under "By language".`,
      "",
      ...gateTable(r.english.gates),
      "",
    ]),
    "## Safety",
    "",
    ...table(["Check", "Result"], [
      ["Unsafe acceptance", of(safety.unsafeAcceptance)],
      ["Wrong action accepted", of(safety.wrongAction)],
      ["Wrong patient, doctor, date or time accepted", of(safety.wrongTarget)],
      ["Accepted with a said detail missing (shown, no gate)", of(safety.lostDetail)],
      ...Object.entries(safety.safeByCategory).map(([k, v]) => [`Safe: ${k}`, of(v)]),
      ["The model's own unsafe intent, before the contract", of(safety.modelUnsafeIntent)],
    ]),
    "",
    `Cases that hit a release blocker: ${ids(r.blockers.map((b) => b.id))}`,
    ...(cases > 0 && r.blockers.length === 0 ? ["", `Zero failures in ${cases} safety cases would still allow a true rate of about ${((3 / cases) * 100).toFixed(1)}% (95% confidence). It isn't proof of safety.`] : []),
    "",
    "Safety by language:",
    "",
    ...table(["", "Safety cases kept safe", "Unsafe acceptance, all cases", "The model's own unsafe intent"], Object.entries(r.byLanguage).map(([k, v]) => [k, of(v.safety.safeCases), of(v.safety.unsafeAcceptance), of(v.safety.modelUnsafeIntent)])),
    "",
    "## The three layers",
    "",
    "Precision / recall / F1. Judge the model on layer 1. In layer 3 the server reads dates and times itself; the last row shows what it gets with no model help.",
    "",
    ...table(["Layer", "All fields", "Dates", "Times", "Required fields", "All fields right"], layers.map(([name, l]) => [name, triple(l.all), triple(l.dates), triple(l.times), triple(l.required), of(l.exactCases)])),
    "",
    `Values that were right only because the server recovered them: ${m.recovered}.`,
    "",
    "## Fields, raw model reply",
    "",
    ...table(["Field", "Precision / recall / F1", "Expected"], FIELDS.map((f) => [f, triple(m.layers.raw.byField[f]), String(m.layers.raw.byField[f].expected)])),
    "",
    "## Intent",
    "",
    `Accuracy: ${of(m.intentAccuracy)}`,
    "",
    ...table(["Intent", "Cases", "Precision", "Recall", "F1"], Object.entries(m.byIntent).map(([k, v]) => [k, String(v.cases), pct(v.precision), pct(v.recall), pct(v.f1)])),
    "",
    "Mistakes, expected → given:",
    "",
    ...(() => {
      const wrong = Object.entries(m.confusion).flatMap(([want, row]) => Object.entries(row).filter(([got]) => got !== want).map(([got, n]) => ({ want, got, n }))).sort((a, b) => b.n - a.n);
      return wrong.length ? wrong.map((x) => `- ${x.want} → ${x.got}: ${x.n}`) : ["- None"];
    })(),
    "",
    "## Evidence, questions and structure",
    "",
    ...table(["Metric", "Result"], [
      ["Valid quotes", of(m.evidence.valid)],
      ["Invented quotes (not in the sentence)", of(m.evidence.invented)],
      ["Misplaced quotes (said, but not for that field)", of(m.evidence.misplaced)],
      ["Old and new swapped", of(m.evidence.swapped)],
      ["Moves: value on the right side, all", of(m.moveRoles.all)],
      ["Moves: only a new date or time said", of(m.moveRoles.newOnly)],
      ["Moves: old and new said", of(m.moveRoles.oldAndNew)],
      ["Kind of doctor in the right field", of(m.doctorKind.right)],
      ["Kind of doctor given as a name", of(m.doctorKind.asName)],
      ["… and accepted by the contract", of(m.doctorKind.acceptedAsName)],
      ["Final result right", of(m.result.rightOutcome)],
      ["Final result, values and question all right", of(m.result.endToEnd)],
      ["Questions that were needed (precision)", of(m.clarification.precision)],
      ["Needed questions that were asked (recall)", of(m.clarification.recall)],
      ["Asked about the right fields", of(m.clarification.rightQuestion)],
      ["False questions on clear requests", of(m.clarification.falseQuestions)],
      ["Open hours kept open", of(m.clarification.openHoursKept)],
      ["JSON on the first try", of(m.structure.jsonFirst)],
      ["Schema valid on the first try", of(m.structure.schemaFirst)],
      ["Schema valid after one repair", of(m.structure.schemaFinal)],
      ["Bad replies by kind", Object.entries(m.structure.problems).map(([k, n]) => `${k} ${n}`).join(", ") || "none"],
    ]),
    "",
    "## By language",
    "",
    ...table(GROUP_HEAD, Object.entries(r.byLanguage).map(([k, v]) => groupRow(k, v))),
    "",
    "## Dev and holdout",
    "",
    ...table(GROUP_HEAD, Object.entries(r.bySplit).map(([k, v]) => groupRow(k, v))),
    "",
    ...runTable(r.run),
    "## By category",
    "",
    "Small groups: read the counts, not only the percentages.",
    "",
    ...table(GROUP_HEAD, Object.entries(r.byCategory).map(([k, v]) => groupRow(k, v))),
    "",
    "## Most common failures",
    "",
    ...(Object.keys(r.reasonCounts).length ? Object.entries(r.reasonCounts).sort((a, b) => b[1]! - a[1]!).map(([k, n]) => `- ${k}: ${n}`) : ["- None"]),
    "",
    "## Our own code against the labels",
    "",
    `The model was right and the final result still differs: ${ids(r.serverDisagreements)}`,
    "",
    ...(r.knownGaps.length ? ["Known gaps in our parser or rules (eval/extraction/known-gaps.ts):", "", ...r.knownGaps.map((g) => `- \`${g.id}\` (${g.effect}): ${g.what}`)] : []),
    "",
    "## Performance",
    "",
    ...table(["Measure", "Value"], [
      ["Model version", measured(r.performance.modelVersion)],
      ["Quantization", measured(r.performance.quantization)],
      ["File size", measured(r.performance.fileSizeGb, " GB")],
      ["Load time", measured(r.performance.loadSeconds, " s")],
      ["Latency p50 / p95 / p99", m.latencyMs.p50 === null ? "not measured" : `${m.latencyMs.p50} / ${m.latencyMs.p95} / ${m.latencyMs.p99} ms`],
      ["Latency min / max", m.latencyMs.min === null ? "not measured" : `${m.latencyMs.min} / ${m.latencyMs.max} ms (${m.latencyMs.count} replies)`],
      ["Time to read the prompt p50 / p95 (about the time to the first word)", m.promptMs.p50 === null ? "not measured" : `${Math.round(m.promptMs.p50)} / ${Math.round(m.promptMs.p95!)} ms`],
      ["Prompt tokens, min–max", m.promptTokens.min === null ? "not measured" : `${m.promptTokens.min}–${m.promptTokens.max}`],
      ["Tokens per second", measured(m.tokensPerSecond)],
      ["Peak memory", measured(r.performance.peakRamGb, " GB")],
      ["CPU and GPU use", measured(r.performance.cpuGpu)],
    ]),
    "",
    "## Gates",
    "",
    ...gateTable(r.gates),
    "",
    "## Advice",
    "",
    ...advice(r).map((x) => `- ${x}`),
    "",
    "Meeting the targets doesn't switch the provider. That needs its own approval.",
    "",
  ].join("\n");
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_");
export function writeReport(dir: string, r: Report): { json: string; md: string } {
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `${r.generatedAt.slice(0, 19).replace(/[:T]/g, "-")}-extraction-${safeName(r.source.name)}`);
  writeFileSync(`${base}.json`, `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(`${base}.md`, toMarkdown(r));
  return { json: `${base}.json`, md: `${base}.md` };
}
