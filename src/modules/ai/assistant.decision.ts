/* Plan 70d §5: the pure decisions of the assistant (docs/09 §9). No I/O; table-tested.

The model proposes; these functions decide. A model step is turned into exactly one action:
- refuse: out of scope (medical wording picks the medical refusal), or a tool this role may not use;
- read: an allowed read tool with valid arguments and only handles the server handed out;
- fill: an allowed propose_* tool; its handles fill the entities, and the flow verifies the draft;
- retry: invalid arguments or an unknown handle (the model is told, as data, and may try again);
- settle: clarify or answer; the flow decides what to ask or show from the state.
Execution is never an action here: a draft only becomes a change through an approval card. */
import type { UserRole } from "../../models/enums";
import type { Envelope, Intent } from "./assistant.envelope";
import type { Step } from "./conversation.state";
import type { ConversationStateValue } from "./conversation.state";
import type { ReplyKind, ReplyTemplateKey } from "./reply-descriptor";
import { resolveHandle, typeOfHandle } from "./tools/handles";
import { TOOL_ARGS, TOOLS, handlesIn, isAllowed, type ToolName } from "./tools/specs";

export const MAX_ROUNDS = 4;

export type Action =
  | { type: "refuse"; template: Extract<ReplyTemplateKey, `refused.${string}`> }
  | { type: "read"; name: ToolName; args: Record<string, unknown> }
  | { type: "fill"; name: ToolName; args: Record<string, unknown> }
  | { type: "retry"; problem: "invalid_arguments" | "unknown_handle" }
  | { type: "settle" };

export const isFrontDesk = (role: UserRole) => role === "admin" || role === "receptionist";

/* Every handle in the arguments must be one the server handed out, of the type its prefix says. */
export function handlesKnown(state: ConversationStateValue, args: unknown): boolean {
  return handlesIn(args).every((h) => {
    const type = typeOfHandle(h);
    return type !== undefined && resolveHandle(state, h, type) !== null;
  });
}

export function actionFor(envelope: Envelope, ctx: { role: UserRole; state: ConversationStateValue; medical: boolean }): Action {
  const next = envelope.next;
  if (next.type === "out_of_scope" || envelope.intent === "OUT_OF_SCOPE") {
    return { type: "refuse", template: ctx.medical ? "refused.medical" : "refused.out_of_scope" };
  }
  if (next.type === "clarify" || next.type === "answer") return { type: "settle" };
  if (!isAllowed(ctx.role, next.name)) return { type: "refuse", template: "refused.not_allowed" };
  const parsed = TOOL_ARGS[next.name].safeParse(next.args);
  if (!parsed.success) return { type: "retry", problem: "invalid_arguments" };
  if (!handlesKnown(ctx.state, parsed.data)) return { type: "retry", problem: "unknown_handle" };
  const args = parsed.data as Record<string, unknown>;
  return TOOLS[next.name].class === "read" ? { type: "read", name: next.name, args } : { type: "fill", name: next.name, args };
}

/* The intent a turn works on. A typed message with a different intent starts a new task: the
remembered entities and draft are cleared (handles stay, so earlier records can still be named). */
export function intentFor(previous: Intent | null, fromModel: Intent): { intent: Intent; reset: boolean } {
  return { intent: fromModel, reset: previous !== null && previous !== fromModel };
}

/* A free slot that matches the time(s) the user asked for, if exactly one does. */
export function matchSlot(freeTimes: readonly string[], wanted: readonly string[]): string | null {
  const hits = freeTimes.filter((t) => wanted.includes(t));
  return hits.length === 1 ? hits[0]! : null;
}

/* The free times to offer: the ones nearest to what was asked, in order of the clock. Nothing asked: the first. */
export function nearestTimes(freeTimes: readonly string[], wanted: readonly string[], max: number): string[] {
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const away = (t: string) => Math.min(...wanted.map((w) => Math.abs(minutes(t) - minutes(w))));
  if (wanted.length === 0) return freeTimes.slice(0, max);
  const near = new Set([...freeTimes].sort((a, b) => away(a) - away(b)).slice(0, max));
  return freeTimes.filter((t) => near.has(t));
}

/* Where the conversation stands after a reply. */
export function stepFor(kind: ReplyKind, choices: number): Step {
  if (kind === "draft") return "draft_ready";
  if (kind === "question") return choices > 0 ? "awaiting_choice" : "gathering";
  return "idle";
}

/* What a finished request records as its outcome. */
export const outcomeFor = (kind: ReplyKind, errorCode?: string) => (kind === "error" ? `error:${errorCode ?? "unknown"}` : kind);
