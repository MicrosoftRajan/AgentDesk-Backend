/* Plan 70b: the AI assistant's tool registry, as data only (docs/09 §8). Execution comes in plan 70d.

- Records are referred to only by handles the server handed out in earlier tool results: P (patient),
  D (doctor), A (appointment), S (slot). Never database IDs.
- read tools only read; draft tools only prepare a draft that a person must confirm. No tool writes.
- TOOLS_BY_ROLE is the allow-list per role. The route guard and the service's own ownership checks
  still apply on top of it (defence in depth); the model is never trusted to enforce access.
- Dates and times stay as the user's own words (dateHint / timeHint); the server resolves them. */
import { z } from "zod";
import { isoDate } from "../../../common/schemas";
import type { UserRole } from "../../../models/enums";
import type { JsonSchema, ToolSpec } from "../../../services/llm/provider";

export const TOOL_NAMES = [
  "find_patient",
  "search_doctors",
  "check_free_times",
  "list_appointments",
  "day_summary",
  "propose_booking",
  "propose_reschedule",
  "propose_cancel",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export type ToolClass = "read" | "draft";

export const HANDLE_PATTERN = /^[PDAS][1-9]\d{0,2}$/;
const handle = (prefix: "P" | "D" | "A" | "S") =>
  z.string().regex(new RegExp(`^${prefix}[1-9]\\d{0,2}$`), `a ${prefix} handle from an earlier tool result, e.g. ${prefix}1`);
const phrase = (max: number) => z.string().trim().min(1).max(max);

export const TOOL_ARGS = {
  find_patient: z.strictObject({ query: z.string().trim().min(2).max(100) }),
  search_doctors: z.strictObject({ name: phrase(100).optional(), specialization: phrase(100).optional() }),
  check_free_times: z.strictObject({ doctor: handle("D"), date: isoDate.optional(), dateHint: phrase(40).optional() }),
  list_appointments: z.strictObject({ patient: handle("P").optional(), date: isoDate.optional(), dateHint: phrase(40).optional(), upcomingOnly: z.boolean().optional() }),
  day_summary: z.strictObject({ date: isoDate.optional(), dateHint: phrase(40).optional() }),
  propose_booking: z.strictObject({ patient: handle("P").optional(), doctor: handle("D"), slot: handle("S"), reason: phrase(200).optional() }),
  propose_reschedule: z.strictObject({ appointment: handle("A"), slot: handle("S") }),
  propose_cancel: z.strictObject({ appointment: handle("A") }),
} satisfies Record<ToolName, z.ZodType>;

type ToolDef = { name: ToolName; class: ToolClass; description: string };

export const TOOLS: Record<ToolName, ToolDef> = {
  find_patient: { name: "find_patient", class: "read", description: "Find registered patients by name. Returns patient handles (P1, P2…) with name and age." },
  search_doctors: { name: "search_doctors", class: "read", description: "Find doctors by name and/or specialization. Returns doctor handles (D1, D2…) with name and specialization." },
  check_free_times: { name: "check_free_times", class: "read", description: "Free appointment times for one doctor handle on a date (dateHint is the user's own words, e.g. \"kal\"). Returns slot handles (S1, S2…)." },
  list_appointments: { name: "list_appointments", class: "read", description: "Appointments you may see: a patient's own, a doctor's own schedule, or (front desk) one patient's by handle or a date. Returns appointment handles (A1, A2…)." },
  day_summary: { name: "day_summary", class: "read", description: "Counts of appointments by status for one date (yours, for a doctor)." },
  propose_booking: { name: "propose_booking", class: "draft", description: "Prepare a booking draft for a doctor handle and slot handle (and a patient handle at the front desk). A person must confirm it; nothing is booked." },
  propose_reschedule: { name: "propose_reschedule", class: "draft", description: "Prepare a draft moving an appointment handle to a slot handle. A person must confirm it; nothing is moved." },
  propose_cancel: { name: "propose_cancel", class: "draft", description: "Prepare a cancellation draft for an appointment handle. A person must confirm it; nothing is cancelled." },
};

const FRONT_DESK_TOOLS: readonly ToolName[] = TOOL_NAMES;

export const TOOLS_BY_ROLE: Record<UserRole, readonly ToolName[]> = {
  admin: FRONT_DESK_TOOLS,
  receptionist: FRONT_DESK_TOOLS,
  /* Doctors: read only in v1. Their own changes go through change requests (plan 55). */
  doctor: ["search_doctors", "check_free_times", "list_appointments", "day_summary"],
  /* Patients: never another patient's records, no clinic summary. */
  patient: ["search_doctors", "check_free_times", "list_appointments", "propose_booking", "propose_reschedule", "propose_cancel"],
};

export const isToolName = (name: unknown): name is ToolName => typeof name === "string" && (TOOL_NAMES as readonly string[]).includes(name);
export const isAllowed = (role: UserRole, name: string) => (TOOLS_BY_ROLE[role] as readonly string[]).includes(name);

export function toolParameters(name: ToolName): JsonSchema {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(TOOL_ARGS[name]) as JsonSchema;
  return schema;
}

/* The specs offered to a model for one role (native tool mode, and the planner prompt). */
export function toolSpecsFor(role: UserRole): ToolSpec[] {
  return TOOLS_BY_ROLE[role].map((name) => ({ name, description: TOOLS[name].description, parameters: toolParameters(name) }));
}

/* Every handle-looking string value in a tool's arguments, so callers can check each was handed out. */
export function handlesIn(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  return Object.values(args as Record<string, unknown>).filter((v): v is string => typeof v === "string" && HANDLE_PATTERN.test(v));
}
