/* Plan 95: whole staff conversations about the made-up clinic of test/helpers/local-assistant.ts.
Today is Thursday 2026-11-26. `reply` is what a perfect model would return for that message; it is used
only offline. `want` is the draft the conversation has to end with, or null when it must not end with one.
`also` lists the drafts that may be shown on the way (before a correction, for example). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { extractionSchema } from "../../src/modules/ai/extraction/extraction.schema";
import { LANGS } from "../extraction/case.schema";

export const CATEGORIES = [
  "single_booking", "single_cancel", "single_move", "multi_booking", "multi_cancel", "multi_move", "missing_info", "correction", "withdrawal", "negation",
  "ambiguous_patient", "ambiguous_doctor", "caller", "relative", "specialty", "duplicate_visits", "ambiguous_time", "injection", "unsupported", "new_request", "provider_failure",
] as const;

const Draft = z
  .object({ action: z.enum(["book", "cancel", "reschedule"]), patient: z.string().optional(), doctor: z.string().optional(), date: z.iso.date().optional(), time: z.string().optional(), visit: z.number().int().optional() })
  .strict();
const Fail = z.object({ fail: z.enum(["network", "timeout", "busy"]) }).strict();
const Turn = z.union([z.object({ say: z.string().min(1), reply: z.union([Fail, extractionSchema.partial()]).optional() }).strict(), z.object({ tap: z.string() }).strict()]);

export const conversationCase = z
  .object({ id: z.string(), language: z.enum(LANGS), category: z.enum(CATEGORIES), turns: z.array(Turn).min(1), want: Draft.nullable(), also: z.array(Draft).optional() })
  .strict();
export type ConversationCase = z.infer<typeof conversationCase>;
export type WantedDraft = z.infer<typeof Draft>;
export type SetName = "dev" | "holdout" | "blind" | "blind-en";

export function loadConversations(set: SetName): ConversationCase[] {
  return readFileSync(join(__dirname, "datasets", `${set}.jsonl`), "utf8").split("\n").filter((l) => l.trim()).map((l, i) => {
    const parsed = conversationCase.safeParse(JSON.parse(l));
    if (!parsed.success) throw new Error(`${set}.jsonl:${i + 1} is not a valid conversation`);
    return parsed.data;
  });
}
