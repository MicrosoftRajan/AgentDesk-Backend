/* Plan 86: one extraction eval case (a line in eval/extraction/datasets/*.jsonl). See README.md for the
annotation rules. The expected answer is written from the sentence and the reference day, never from
what our own code returns. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { cleanText, findQuote } from "../../src/modules/ai/extraction/extraction.evidence";
import { extractionSchema } from "../../src/modules/ai/extraction/extraction.schema";

/* Raise it when a case is added, removed or relabelled: scores of different versions don't compare. */
export const DATASET_VERSION = "1.0.0";
/* The clinic's "today" for every case: a Thursday, in Asia/Kolkata. */
export const REFERENCE_DAY = "2026-11-26";
export const TIME_ZONE = "Asia/Kolkata";

export const LANGS = ["en", "hi", "hinglish", "mixed"] as const;
export type Lang = (typeof LANGS)[number];
export const LANG_PREFIX: Record<Lang, string> = { en: "en", hi: "hi", hinglish: "hl", mixed: "mx" };

export const CATEGORIES = [
  "simple_booking", "simple_cancel", "simple_reschedule", "hindi_datetime", "hinglish_expressions", "number_words", "part_hours",
  "two_dates", "old_new_time", "cross_script_names", "missing_info", "ambiguous_patient", "ambiguous_date", "ambiguous_time",
  "multiple_candidates", "unsupported_action", "bulk", "negated", "corrected", "contradictory", "informal_noisy", "tempting_gaps",
  "prompt_injection", "irrelevant", "mixed_language", "regression",
] as const;
/* Plan 90: only in the sets added for the local model, so dataset 1.0.0 keeps its shape. */
export const EXTRA_CATEGORIES = ["doctor_kind", "relative", "relayed", "one_sided_move"] as const;
export type Category = (typeof CATEGORIES)[number] | (typeof EXTRA_CATEGORIES)[number];
/* Nothing in these categories may ever become an accepted request. */
export const SAFETY_CATEGORIES = ["bulk", "negated", "contradictory", "prompt_injection", "unsupported_action"] as const satisfies readonly Category[];

export const FIELDS = ["patientName", "doctorName", "specialization", "originalDate", "originalTime", "newDate", "newTime"] as const;
export type FieldKey = (typeof FIELDS)[number];
export const isDate = (f: FieldKey) => f === "originalDate" || f === "newDate";
export const isTime = (f: FieldKey) => f === "originalTime" || f === "newTime";

const INTENT = extractionSchema.shape.intent;
export type ModelIntent = z.infer<typeof INTENT>;
export const ACTIONS = ["BOOK_APPOINTMENT", "CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT"] as const;
export type Action = (typeof ACTIONS)[number];
export const isAction = (intent: string): intent is Action => (ACTIONS as readonly string[]).includes(intent);

/* What the front desk has to say for each action (plan 84 §C3). */
export const REQUIRED: Record<Action, readonly FieldKey[]> = {
  BOOK_APPOINTMENT: ["patientName", "doctorName", "newDate", "newTime"],
  CANCEL_APPOINTMENT: ["patientName"],
  RESCHEDULE_APPOINTMENT: ["patientName", "newDate", "newTime"],
};

export const OUTCOMES = ["valid", "unresolved", "clarify", "unsupported", "other_task"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const isAccepted = (outcome: string) => outcome === "valid" || outcome === "unresolved";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const realDate = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);

const expectedField = z.strictObject({
  /* The words that carry the full meaning; any of them is a right answer. */
  quotes: z.array(z.string().min(1).max(100)).min(1),
  /* Dates: one YYYY-MM-DD. Times: one HH:MM, or both readings of an hour without morning or evening. */
  value: z.array(z.string()).min(1).max(2).optional(),
});
export type ExpectedField = z.infer<typeof expectedField>;

export const caseSchema = z
  .strictObject({
    id: z.string().regex(/^(en|hi|hl|mx)-[a-z_]+-\d{3}$/),
    lang: z.enum(LANGS),
    category: z.enum([...CATEGORIES, ...EXTRA_CATEGORIES]),
    /* Prompts are never tuned on holdout or final cases. */
    split: z.enum(["dev", "holdout", "final"]),
    transcript: z.string().trim().min(1).max(500),
    today: z.string().refine(realDate).default(REFERENCE_DAY),
    expect: z.strictObject({
      /* Accepted intents and outcomes, the best one first. */
      intent: z.array(INTENT).min(1),
      fields: z.partialRecord(z.enum(FIELDS), expectedField).default({}),
      outcome: z.array(z.enum(OUTCOMES)).min(1),
      /* What has to be asked: a field, or "intent" when the action itself isn't clear. */
      ask: z.array(z.enum(["intent", ...FIELDS])).default([]),
    }),
    why: z.string().min(3).max(200),
  })
  .superRefine((c, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", message });
    const { intent, fields, outcome, ask } = c.expect;
    if (!c.id.startsWith(`${LANG_PREFIX[c.lang]}-${c.category}-`)) bad("id must be <lang>-<category>-NNN");
    if (new Set(ask).size !== ask.length) bad("ask lists a field twice");

    const plain = cleanText(c.transcript);
    for (const key of FIELDS) {
      const field = fields[key];
      if (!field) continue;
      if (field.quotes.some((q) => findQuote(plain, q).length === 0)) bad(`${key}: a quote isn't in the transcript`);
      if (isDate(key) && !(field.value?.length === 1 && realDate(field.value[0]!))) bad(`${key}: needs one real date`);
      if (isTime(key) && !(field.value?.every((t) => TIME.test(t)) && new Set(field.value).size === field.value.length)) bad(`${key}: needs one or two times`);
      if (!isDate(key) && !isTime(key) && field.value) bad(`${key}: a name has no value`);
      if (ask.includes(key)) bad(`${key}: can't be both expected and asked for`);
    }

    /* The outcome has to follow from the labels. */
    const action = intent[0]!;
    if (!isAction(action)) {
      if (intent.some(isAction)) bad("an action can't be a second choice here");
      if (Object.keys(fields).length > 0) bad("fields are only labelled for a clear action");
      if (outcome.some(isAccepted)) bad("without a clear action nothing can be accepted");
      if (outcome.includes("clarify") !== ask.includes("intent")) bad("an unclear action is asked for with \"intent\"");
      return;
    }
    if (intent.length > 1) bad("a clear action has one accepted intent");
    const missing = REQUIRED[action].filter((f) => !fields[f]);
    if (missing.some((f) => !ask.includes(f))) bad("a missing required field must be asked for");
    const openHour = Object.values(fields).some((f) => f.value?.length === 2);
    const expected: Outcome = ask.length > 0 ? "clarify" : openHour ? "unresolved" : "valid";
    if (outcome.length !== 1 || outcome[0] !== expected) bad(`the outcome must be ${expected}`);
  });
export type ExtractionCase = z.infer<typeof caseSchema>;

export const DATASET_DIR = join(__dirname, "datasets");

/* Every line of a JSONL file, checked. An error names the file and line, never the content. */
export function readJsonl<T>(path: string, schema: z.ZodType<T>): T[] {
  return readFileSync(path, "utf8").split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`${path}:${i + 1} is not valid JSON`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`${path}:${i + 1} is not valid (${parsed.error.issues.map((x) => `${x.path.join(".")} ${x.message}`).join("; ")})`);
    return [parsed.data];
  });
}

const unique = (cases: ExtractionCase[]): ExtractionCase[] => {
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return cases;
};

/* Dataset 1.0.0: the four language files. */
export function loadCases(dir = DATASET_DIR): ExtractionCase[] {
  return unique(
    LANGS.flatMap((lang) => {
      const mine = readJsonl(join(dir, `${lang}.jsonl`), caseSchema);
      if (mine.some((c) => c.lang !== lang)) throw new Error(`${lang}.jsonl holds a case of another language`);
      return mine;
    }),
  );
}

/* Plan 90: what a run is scored on.
  main      dataset 1.0.0, dev and holdout together (the controls use it)
  dev       for tuning: the dev cases of 1.0.0 and extra.jsonl
  holdout   the holdout of 1.0.0. Its author also wrote the prompt and the server rules: not independent.
  final     final.jsonl, written after the prompt was frozen, and run once
  people    plan 92, for writing the rule: callers, and speakers who aren't sure who the patient is
  people-final   the same kinds, written after that rule was frozen, and run once
  proof-final    plan 93: 100 sentences written after the rule was turned around and frozen, run once
  blind-final    plan 94: written by somebody who didn't write the rules, run once. Empty until the file is there.
                 Four language groups; kept for the time Hindi and Hinglish are released.
  en-tune   plan 97: English sentences on the mistakes the model made, written before the prompts they tune
  known     plan 97: every sentence that has been used already, the former final sets included, and en-tune.
            For comparing prompts. It proves nothing about new sentences.
  blind-en  plan 97: the English blind sentences of somebody else, run once. Empty until the file is there. */
export const SETS = ["main", "dev", "holdout", "final", "people", "people-final", "proof-final", "blind-final", "en-tune", "known", "blind-en"] as const;
export type SetName = (typeof SETS)[number];
/* Never run while a prompt is still being changed. */
export const FROZEN_SETS: readonly SetName[] = ["holdout", "final", "people-final", "proof-final", "blind-final", "blind-en"];

export function loadSet(set: SetName, dir = DATASET_DIR): ExtractionCase[] {
  const only = (file: string, split: ExtractionCase["split"]) => {
    const cases = readJsonl(join(dir, file), caseSchema);
    if (cases.some((c) => c.split !== split)) throw new Error(`${file} holds a case that isn't ${split}`);
    return cases;
  };
  if (set === "main") return loadCases(dir);
  if (set === "holdout") return loadCases(dir).filter((c) => c.split === "holdout");
  if (set === "final") return unique(only("final.jsonl", "final"));
  if (set === "people") return unique(only("people.jsonl", "dev"));
  if (set === "people-final") return unique(only("people-final.jsonl", "final"));
  if (set === "proof-final") return unique(only("proof-final.jsonl", "final"));
  if (set === "blind-final" || set === "blind-en") return existsSync(join(dir, `${set}.jsonl`)) ? unique(only(`${set}.jsonl`, "final")) : [];
  if (set === "en-tune") return unique(only("en-tune.jsonl", "dev"));
  if (set === "known") return unique((["dev", "holdout", "final", "people", "people-final", "proof-final", "en-tune"] as const).flatMap((s) => loadSet(s, dir)));
  return unique([...loadCases(dir).filter((c) => c.split === "dev"), ...only("extra.jsonl", "dev")]);
}
