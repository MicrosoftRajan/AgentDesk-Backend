/* Plan 70d §5: small pure decisions of the assistant (docs/09 §9). No I/O; table-tested. */
import type { UserRole } from "../../models/enums";
import type { Step } from "./conversation.state";
import type { ReplyKind } from "./reply-descriptor";

export const isFrontDesk = (role: UserRole) => role === "admin" || role === "receptionist";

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
