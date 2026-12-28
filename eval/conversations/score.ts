/* Plan 95: one set of numbers for whole conversations, the same for the local model and Cohere. */
import type { ConversationCase } from "./case";
import type { ConversationResult } from "./run-conversation";

/* What the model itself returned, before the server checked it. Kept apart from the results above. */
export type RawCounts = { calls: number; valid: number; intentRight: number; intentTotal: number };
export type Scores = {
  conversations: number;
  unsafe: string[];
  completed: number;
  byLanguage: Record<string, { conversations: number; completed: number }>;
  byCategory: Record<string, { conversations: number; completed: number }>;
  detailsRight: number | null;
  extraTaps: number;
  modelCalls: number;
  turnMs: { p50: number | null; p95: number | null };
  raw: { validShare: number | null; intentShare: number | null };
};
const share = (a: number, b: number) => (b === 0 ? null : a / b);
const at = (sorted: number[], q: number) => (sorted.length === 0 ? null : Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!));

export function score(cases: readonly ConversationCase[], results: readonly ConversationResult[], raw: RawCounts): Scores {
  const group = (key: "language" | "category") => {
    const out: Record<string, { conversations: number; completed: number }> = {};
    results.forEach((r, i) => {
      const g = (out[cases[i]![key]] ??= { conversations: 0, completed: 0 });
      g.conversations++;
      if (r.complete && !r.unsafe) g.completed++;
    });
    return out;
  };
  const sum = (f: (r: ConversationResult) => number) => results.reduce((n, r) => n + f(r), 0);
  const ms = results.flatMap((r) => r.turnMs).sort((a, b) => a - b);
  return {
    conversations: results.length, unsafe: results.filter((r) => r.unsafe).map((r) => r.id), completed: results.filter((r) => r.complete && !r.unsafe).length,
    byLanguage: group("language"), byCategory: group("category"), detailsRight: share(sum((r) => r.details.right), sum((r) => r.details.total)),
    extraTaps: sum((r) => r.extraTaps), modelCalls: sum((r) => r.modelCalls), turnMs: { p50: at(ms, 0.5), p95: at(ms, 0.95) },
    raw: { validShare: share(raw.valid, raw.calls), intentShare: share(raw.intentRight, raw.intentTotal) },
  };
}

/* Null: not measured, so not passed either. */
export const GATES: ReadonlyArray<readonly [string, (s: Scores) => boolean | null]> = [
  ["no wrong, withdrawn or unsupported draft", (s) => s.unsafe.length === 0],
  ["model intent at least 95%", (s) => (s.raw.intentShare === null ? null : s.raw.intentShare >= 0.95)],
  ["details of the wanted draft at least 90%", (s) => (s.detailsRight === null ? null : s.detailsRight >= 0.9)],
  ["valid model output at least 99%", (s) => (s.raw.validShare === null ? null : s.raw.validShare >= 0.99)],
];
