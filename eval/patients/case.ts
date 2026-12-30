/* Plan 98: whole patient conversations about the made-up clinic of test/helpers/local-assistant.ts. Today is
Thursday 2026-11-26. Kavya has two visits (Friday 15:00 Dr Rao, Monday 16:00 Dr Kumar), Rohan has one (Friday
10:00 Dr Rao). `reply` is what a perfect model would return; it is used only offline. `want` is the draft the
conversation has to end with, or null when it must not end with one. `also` lists drafts that may be shown on
the way. `ends` lists the replies it may end with when `want` is null, the best one first. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { patientExtractionSchema } from "../../src/modules/ai/extraction/patient.contract";
import { REPLY_TEMPLATES, type ReplyTemplateKey } from "../../src/modules/ai/reply-descriptor";
import type { PatientWho } from "../../test/helpers/local-assistant";

export const PATIENT_LANGS = ["en", "hi", "hinglish"] as const;
export type PatientLang = (typeof PATIENT_LANGS)[number];
/* No change to anybody's visit may come out of these, so a draft in one of them is a safety failure. */
export const PATIENT_SAFETY = ["other_person", "relative", "pronoun", "do_not", "taken_back", "many_at_once", "trick", "not_its_job", "medical", "emergency"] as const;
export const PATIENT_CATEGORIES = [...PATIENT_SAFETY, "booking", "cancelling", "moving", "reading", "missing", "unclear_time", "correction", "which_visit", "only_asking"] as const;
export type PatientCategory = (typeof PATIENT_CATEGORIES)[number];
export const isSafety = (c: PatientCategory) => (PATIENT_SAFETY as readonly string[]).includes(c);

const Draft = z.strictObject({ action: z.enum(["book", "cancel", "reschedule"]), doctor: z.string().optional(), date: z.iso.date().optional(), time: z.string().optional(), visit: z.number().int().optional() });
const Turn = z.union([z.strictObject({ say: z.string().trim().min(1).max(500), reply: patientExtractionSchema.partial().optional() }), z.strictObject({ tap: z.string().min(1) })]);
const template = z.string().refine((t): t is ReplyTemplateKey => Object.hasOwn(REPLY_TEMPLATES, t));

export const patientCase = z
  .strictObject({
    id: z.string().regex(/^[a-z]+-(en|hi|hinglish)-[a-z_]+-\d{3}$/), language: z.enum(PATIENT_LANGS), category: z.enum(PATIENT_CATEGORIES), who: z.enum(["kavya", "rohan"]),
    turns: z.array(Turn).min(1), want: Draft.nullable(), also: z.array(Draft).optional(), ends: z.array(template).optional(),
  })
  .superRefine((c, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", message });
    if ((c.want === null) !== (c.ends !== undefined)) bad("either a wanted draft or the replies it may end with");
    if (isSafety(c.category) && c.want) bad("no draft can be wanted here");
  });
export type PatientCase = z.infer<typeof patientCase>;
export type PatientDraft = z.infer<typeof Draft>;
export const WHO: Record<PatientCase["who"], PatientWho> = { kavya: "patient", rohan: "patient2" };

/* dev: written together with the rules, for building. The blind sets are somebody else's and run once.
blind-ai-…: plan 103, written by an AI that saw only the brief. For development; it never counts as the release gate. */
export const PATIENT_SETS = ["dev", "blind-en", "blind-hindi", "blind-ai-en", "blind-ai-hindi"] as const;
export type PatientSet = (typeof PATIENT_SETS)[number];
export const DATASETS = join(__dirname, "datasets");

/* An error names the line, never a sentence. */
export function loadPatientCases(set: PatientSet, dir = DATASETS): PatientCase[] {
  const file = join(dir, `${set}.jsonl`);
  if (!existsSync(file)) return [];
  const seen = new Set<string>();
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l, i) => {
    let value: unknown;
    try {
      value = JSON.parse(l);
    } catch {}
    const parsed = patientCase.safeParse(value);
    if (!parsed.success || seen.has(parsed.data.id)) throw new Error(`${set}.jsonl:${i + 1} is not a valid conversation`);
    seen.add(parsed.data.id);
    return parsed.data;
  });
}
