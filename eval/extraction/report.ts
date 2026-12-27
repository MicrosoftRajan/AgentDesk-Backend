/* Plan 86: the JSON and Markdown reports, written to eval/reports/ (git-ignored). They hold numbers, case
IDs and reason codes: no sentences, no quotes and no model text. The same input gives the same report,
apart from generatedAt. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIELDS } from "./case.schema";
import { KNOWN_GAPS } from "./known-gaps";
import type { CaseResult } from "./layers";
import { BLOCKERS, NOT_MEASURED, failuresOf, gatesFor, groupBy, measure, verdictOf, type Failure, type Metrics, type Performance, type Prf, type Rate } from "./metrics";

export type RunInfo = {
  generatedAt: string;
  source: { name: string; kind: "control" | "recorded" | "model" };
  dataset: { version: string; sha256: string; totalCases: number };
  filters: Record<string, string>;
  performance?: Performance;
};

/* The model was right about this case and the final result still isn't: our own parser or rules. */
export const serverDisagrees = (r: CaseResult): boolean => {
  const own = new Set<Failure>(["wrong_outcome", "wrong_question", ...BLOCKERS]);
  const failures = failuresOf(r);
  const contractWrong = failures.some((f) => own.has(f)) || Object.values(r.states.contract).some((s) => s !== "right");
  return contractWrong && failures.every((f) => own.has(f));
};

export type Report = ReturnType<typeof buildReport>;
export function buildReport(info: RunInfo, results: readonly CaseResult[], floor: readonly CaseResult[]) {
  const overall = measure(results);
  const byLanguage = groupBy(results, (r) => r.c.lang);
  const performance = info.performance ?? NOT_MEASURED;
  const gates = gatesFor(overall, byLanguage, performance);
  const full = results.length === info.dataset.totalCases;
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
  if (!r.fullRun) out.push("Not all cases were run, so this can't be an acceptance result.");
  return out.length ? out : ["No quality warning. Performance still has to be measured on the target machine."];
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
      ["Tokens per second", measured(m.tokensPerSecond)],
      ["Peak memory", measured(r.performance.peakRamGb, " GB")],
      ["CPU and GPU use", measured(r.performance.cpuGpu)],
    ]),
    "",
    "## Gates",
    "",
    ...table(["Gate", "Kind", "Target", "Value", "Result"], r.gates.map((g) => [g.name, g.kind, g.target, g.value === null ? "–" : g.target.endsWith("%") ? pct(g.value) : String(g.value), g.status])),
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
