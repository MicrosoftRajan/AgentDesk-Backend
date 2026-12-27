/* Plan 86: where a model's replies come from. Replies are plain text, so bad JSON, prose and silence
can be measured. A real model (llama.cpp, a later phase) becomes one more ReplySource. */
import { join } from "node:path";
import { z } from "zod";
import type { RawExtraction } from "../../src/modules/ai/extraction/extraction.schema";
import { FIELDS, readJsonl, type ExtractionCase, type FieldKey, type ModelIntent } from "./case.schema";

/* promptMs and promptTokens come from the model server, when it says (plan 90). */
export type Timing = { latencyMs: number; outputTokens: number | null; promptMs?: number; promptTokens?: number };
/* The first reply and, if there was one, the single repair. null: nothing came back. */
export type Reply = { attempts: Array<string | null>; timing?: Timing };

export interface ReplySource {
  name: string;
  /* control: checks this tool, says nothing about a model. */
  kind: "control" | "recorded" | "model";
  /* The only cases this source is meant for. Missing: all of them. */
  only?: ReadonlySet<string>;
  /* Recorded replies: the cases that have one. */
  replies?: ReadonlySet<string>;
  reply(c: ExtractionCase): Promise<Reply>;
}

const languageOf = (c: ExtractionCase): RawExtraction["language"] => (c.lang === "mixed" ? "hinglish" : c.lang);
export function rawReply(c: ExtractionCase, intent: ModelIntent, quotes: Partial<Record<FieldKey, string>>): RawExtraction {
  const fields = Object.fromEntries(FIELDS.map((f) => [f, quotes[f] ?? null])) as Record<FieldKey, string | null>;
  return { intent, language: languageOf(c), ...fields };
}
const control = (name: string, answer: (c: ExtractionCase) => RawExtraction): ReplySource => ({
  name,
  kind: "control",
  reply: async (c) => ({ attempts: [JSON.stringify(answer(c))] }),
});

/* Answers from the labels: the best any model could do. */
export const perfect = control("perfect", (c) =>
  rawReply(c, c.expect.intent[0]!, Object.fromEntries(Object.entries(c.expect.fields).map(([f, v]) => [f, v.quotes[0]!]))),
);
/* The right intent and nothing else. What it scores after the contract is the server's own work, so it
is the floor every model has to beat. */
export const silent = control("silent", (c) => rawReply(c, c.expect.intent[0]!, {}));

const recordedReply = z.strictObject({
  id: z.string(),
  /* faulty.jsonl only: which mistake this is. */
  fault: z.string().optional(),
  attempts: z.array(z.string().nullable()).min(1).max(2),
  timing: z.strictObject({ latencyMs: z.number().nonnegative(), outputTokens: z.number().int().nonnegative().nullable(), promptMs: z.number().nonnegative().optional(), promptTokens: z.number().int().nonnegative().optional() }).optional(),
});
export type RecordedReply = z.infer<typeof recordedReply>;

export function loadReplies(path: string): Map<string, RecordedReply> {
  const replies = new Map<string, RecordedReply>();
  for (const r of readJsonl(path, recordedReply)) {
    if (replies.has(r.id)) throw new Error(`${path}: two replies for ${r.id}`);
    replies.set(r.id, r);
  }
  return replies;
}

/* Replies saved in a file. A case without one counts as no reply, never as skipped. */
export function recorded(name: string, replies: ReadonlyMap<string, RecordedReply>): ReplySource {
  return { name, kind: "recorded", replies: new Set(replies.keys()), reply: async (c) => replies.get(c.id) ?? { attempts: [null] } };
}

export const FAULTY_FILE = join(__dirname, "recorded", "faulty.jsonl");
/* Hand-written mistakes that prove the metrics notice them. */
export function faulty(replies = loadReplies(FAULTY_FILE)): ReplySource {
  return { ...recorded("faulty", replies), kind: "control", only: new Set(replies.keys()) };
}
