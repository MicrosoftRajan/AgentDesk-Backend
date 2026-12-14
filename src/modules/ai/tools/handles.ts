/* Plan 70d: short handles (P1, D2, A3, S4) for the records a conversation has seen (docs/09 §8).

The model only ever sees handles. The map from handle to record lives in the conversation state on
the server. A handle the server never handed out resolves to nothing, so the model can't invent a
record. Pure functions over the state; nothing is written here. */
import type { ConversationStateValue } from "../conversation.state";

export type HandleTarget = ConversationStateValue["handles"][string];
export type HandleType = HandleTarget["type"];

export const PREFIX: Record<HandleType, "P" | "D" | "A" | "S"> = { patient: "P", doctor: "D", appointment: "A", slot: "S" };
const TYPE_OF: Record<string, HandleType> = { P: "patient", D: "doctor", A: "appointment", S: "slot" };

export const MAX_HANDLES = 40;
const MAX_NUMBER = 999;

export const typeOfHandle = (handle: string): HandleType | undefined => TYPE_OF[handle[0] ?? ""];
const numberOf = (handle: string) => Number(handle.slice(1));

const sameTarget = (a: HandleTarget, b: HandleTarget) =>
  a.type === b.type &&
  (a.type === "slot" && b.type === "slot"
    ? a.doctorId === b.doctorId && a.date === b.date && a.startTime === b.startTime
    : (a as { id: string }).id === (b as { id: string }).id);

/* Handles still in use: remembered entities, the draft, and the last remembered turn. Never dropped. */
function referenced(state: ConversationStateValue): Set<string> {
  const used = new Set<string>();
  for (const value of Object.values(state.entities)) if (typeof value === "string" && typeOfHandle(value) && /^[PDAS]\d/.test(value)) used.add(value);
  if (state.draft) for (const value of Object.values(state.draft)) if (typeof value === "string" && /^[PDAS]\d/.test(value)) used.add(value);
  for (const h of state.turns.at(-1)?.handles ?? []) used.add(h);
  return used;
}

/* The handle for a record, reusing an existing one. Mutates state.handles. When the table is full the
oldest (lowest-numbered) unreferenced handles are dropped first. */
export function assignHandle(state: ConversationStateValue, target: HandleTarget): string {
  for (const [handle, existing] of Object.entries(state.handles)) if (sameTarget(existing, target)) return handle;
  const prefix = PREFIX[target.type];
  const used = Object.keys(state.handles).filter((h) => h[0] === prefix).map(numberOf);
  let next = (used.length ? Math.max(...used) : 0) + 1;
  if (next > MAX_NUMBER) next = [...Array(MAX_NUMBER).keys()].map((i) => i + 1).find((n) => !used.includes(n)) ?? 1;
  if (Object.keys(state.handles).length >= MAX_HANDLES) {
    const keep = referenced(state);
    const droppable = Object.keys(state.handles)
      .filter((h) => !keep.has(h))
      .sort((a, b) => numberOf(a) - numberOf(b));
    while (Object.keys(state.handles).length >= MAX_HANDLES && droppable.length) delete state.handles[droppable.shift()!];
  }
  const handle = `${prefix}${next}`;
  state.handles[handle] = target;
  return handle;
}

/* The record behind a handle of the expected type, or null for anything the server didn't hand out. */
export function resolveHandle<T extends HandleType>(
  state: ConversationStateValue,
  handle: string | undefined,
  type: T,
): Extract<HandleTarget, { type: T }> | null {
  if (!handle) return null;
  const target = state.handles[handle];
  return target && target.type === type ? (target as Extract<HandleTarget, { type: T }>) : null;
}

export const handlesOfType = (state: ConversationStateValue, type: HandleType) =>
  Object.keys(state.handles)
    .filter((h) => state.handles[h]!.type === type)
    .sort((a, b) => numberOf(a) - numberOf(b));
