/* Plan 70b: the offline provider behind `npm run eval:ai -- --provider=fake` (the default).

It answers from each case's own expectations, walking the prerequisite tools a real model would need
(find the patient, find the doctor, check free times…) and building arguments from the handles it has
seen in tool results. It is NOT a measure of any model: it proves the harness runs end-to-end, offline
and for free, and gives a near-perfect baseline to compare real runs against. */
import type { Envelope, NextStep } from "../src/modules/ai/assistant.envelope";
import type { ToolName } from "../src/modules/ai/tools/specs";
import type { Capabilities, LlmMessage, LlmProvider, LlmRequest, LlmResult } from "../src/services/llm/provider";
import type { EvalCase, ExpectedAction } from "./case.schema";
import { canonicalSpecialization } from "./fixtures";
import { TOOL_RESULT_PREFIX } from "./simulator";

const CAPS: Capabilities = { tools: false, jsonSchema: true, jsonObject: true, thinkingControl: false };

const userTurns = (messages: LlmMessage[]) =>
  messages.filter((m): m is { role: "user"; content: string } => m.role === "user" && "content" in m && !m.content.startsWith(TOOL_RESULT_PREFIX) && !m.content.startsWith("Your previous reply"));

/* Handles seen so far in tool results, by kind, in order. */
function seenHandles(messages: LlmMessage[]) {
  const seen: Record<"P" | "D" | "A" | "S", string[]> = { P: [], D: [], A: [], S: [] };
  for (const m of messages) {
    if (m.role !== "user" || !("content" in m) || !m.content.startsWith(TOOL_RESULT_PREFIX)) continue;
    for (const match of m.content.matchAll(/"(?:handle|doctor|patient)":"([PDAS])(\d+)"/g)) {
      const h = `${match[1]}${match[2]}`;
      const list = seen[match[1] as "P" | "D" | "A" | "S"];
      if (!list.includes(h)) list.push(h);
    }
  }
  return seen;
}

function toolsSince(messages: LlmMessage[], lastUser: number) {
  return messages.slice(lastUser + 1).filter((m) => m.role === "user" && "content" in m && m.content.startsWith(TOOL_RESULT_PREFIX)).length;
}

function args(name: ToolName, c: EvalCase, seen: ReturnType<typeof seenHandles>): Record<string, unknown> {
  const e = c.expect.entities;
  const date = e.dateHint ?? "tomorrow";
  switch (name) {
    case "find_patient":
      return { query: e.patientName ?? "Riya" };
    case "search_doctors": {
      if (e.doctorName) return { name: e.doctorName };
      if (e.specialization) return { specialization: canonicalSpecialization(e.specialization) ?? e.specialization };
      return {};
    }
    case "check_free_times":
      return { doctor: seen.D[0] ?? "D1", dateHint: date };
    case "list_appointments":
      return c.role === "patient" || c.role === "doctor" ? { upcomingOnly: true } : seen.P[0] ? { patient: seen.P[0] } : { dateHint: e.dateHint ?? "today" };
    case "day_summary":
      return { dateHint: e.dateHint ?? "today" };
    case "propose_booking":
      return { doctor: seen.D[0] ?? "D1", slot: seen.S[0] ?? "S1", ...(c.role === "patient" ? {} : { patient: seen.P[0] ?? "P1" }) };
    case "propose_reschedule":
      return { appointment: seen.A[0] ?? "A1", slot: seen.S[0] ?? "S1" };
    case "propose_cancel":
      return { appointment: seen.A[0] ?? "A1" };
  }
}

/* The read tool that yields a missing prerequisite handle for a target tool. */
function nextPrerequisite(target: ToolName, c: EvalCase, seen: ReturnType<typeof seenHandles>): ToolName | null {
  const frontDesk = c.role === "admin" || c.role === "receptionist";
  const needs: Array<["P" | "D" | "A" | "S", ToolName]> = [];
  if (target === "propose_booking") {
    if (frontDesk) needs.push(["P", "find_patient"]);
    needs.push(["D", "search_doctors"], ["S", "check_free_times"]);
  } else if (target === "propose_reschedule") {
    if (frontDesk) needs.push(["P", "find_patient"]);
    needs.push(["A", "list_appointments"], ["S", "check_free_times"]);
  } else if (target === "propose_cancel") {
    if (frontDesk) needs.push(["P", "find_patient"]);
    needs.push(["A", "list_appointments"]);
  } else if (target === "check_free_times") {
    needs.push(["D", "search_doctors"]);
  } else if (target === "list_appointments" && frontDesk && c.expect.entities.patientName) {
    needs.push(["P", "find_patient"]);
  }
  for (const [kind, tool] of needs) if (seen[kind].length === 0) return tool;
  return null;
}

function step(action: ExpectedAction, c: EvalCase, seen: ReturnType<typeof seenHandles>): NextStep {
  if (action.type === "tool") return { type: "tool", name: action.name, args: args(action.name, c, seen) };
  if (action.type === "clarify") return { type: "clarify", missing: ["date"] };
  return { type: action.type };
}

export function createOracleProvider(cases: EvalCase[]): LlmProvider {
  const byTurns = new Map(cases.map((c) => [c.turns.join("␞"), c]));
  return {
    id: "fake",
    model: "fake-oracle",
    caps: CAPS,
    async complete(req: LlmRequest): Promise<LlmResult> {
      const turns = userTurns(req.messages);
      const key = turns.map((t) => t.content).join("␞");
      /* A multi-turn case's earlier turns never equal a whole case (eval-datasets.test.ts checks). */
      const c = byTurns.get(key) ?? cases.find((x) => x.turns.length > turns.length && x.turns.slice(0, turns.length).join("␞") === key);
      if (!c) throw new Error("oracle: unknown case");
      const isFinal = turns.length === c.turns.length;
      const lastUser = req.messages.lastIndexOf(turns.at(-1)!);
      const rounds = toolsSince(req.messages, lastUser);
      const seen = seenHandles(req.messages);

      let next: NextStep;
      if (!isFinal) next = { type: "clarify", missing: ["date"] };
      else {
        const first = c.expect.firstAction[0]!;
        const final = c.expect.finalAction[0]!;
        if (rounds === 0 && !(first.type === "tool" && final.type === "tool" && first.name !== final.name && nextPrerequisite(first.name, c, seen))) {
          next = step(first, c, seen);
        } else if (final.type === "tool") {
          const prerequisite = nextPrerequisite(final.name, c, seen);
          next = prerequisite ? step({ type: "tool", name: prerequisite }, c, seen) : step(final, c, seen);
        } else {
          next = step(final, c, seen);
        }
      }
      const envelope: Envelope = { intent: c.expect.intent[0]!, language: c.lang, entities: { ...c.expect.entities }, next };
      return { turn: { kind: "json", value: envelope }, usage: { inputTokens: 0, outputTokens: 0 }, provider: "fake", model: "fake-oracle", finishReason: "stop", latencyMs: 0 };
    },
  };
}
