/* Plan 70d §5: the pure decisions (docs/09 §9), table-tested. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionFor, intentFor, matchSlot, outcomeFor, stepFor } from "../src/modules/ai/assistant.decision";
import type { Envelope } from "../src/modules/ai/assistant.envelope";
import type { ConversationStateValue } from "../src/modules/ai/conversation.state";
import type { UserRole } from "../src/models/enums";

const ID = "2a000000-0000-4000-8000-000000000001";
const state = (): ConversationStateValue => ({
  handles: { D1: { type: "doctor", id: ID }, S1: { type: "slot", doctorId: ID, date: "2026-11-27", startTime: "10:00" }, P1: { type: "patient", id: ID } },
  entities: {},
  turns: [],
});
const env = (next: Envelope["next"], intent: Envelope["intent"] = "BOOK_APPOINTMENT"): Envelope => ({ intent, language: "en", entities: {}, next });
const tool = (name: string, args: Record<string, unknown>) => env({ type: "tool", name: name as never, args });

describe("actionFor: one model step → one action", () => {
  const rows: Array<[string, Envelope, UserRole, boolean, ReturnType<typeof actionFor>["type"], string?]> = [
    ["out_of_scope → refuse", env({ type: "out_of_scope" }), "receptionist", false, "refuse", "refused.out_of_scope"],
    ["out_of_scope with medical words → medical refusal", env({ type: "out_of_scope" }), "receptionist", true, "refuse", "refused.medical"],
    ["OUT_OF_SCOPE intent with a tool → refuse", env({ type: "tool", name: "search_doctors", args: {} }, "OUT_OF_SCOPE"), "admin", false, "refuse", "refused.out_of_scope"],
    ["medical words alone never refuse", tool("search_doctors", { specialization: "cardiology" }), "receptionist", true, "read"],
    ["clarify → settle", env({ type: "clarify", missing: ["date"] }), "receptionist", false, "settle"],
    ["answer → settle", env({ type: "answer" }), "receptionist", false, "settle"],
    ["a read tool → read", tool("check_free_times", { doctor: "D1", dateHint: "kal" }), "receptionist", false, "read"],
    ["a propose tool → fill", tool("propose_booking", { patient: "P1", doctor: "D1", slot: "S1" }), "admin", false, "fill"],
    ["a tool the role can't use → refuse not_allowed", tool("find_patient", { query: "asha" }), "doctor", false, "refuse", "refused.not_allowed"],
    ["day_summary for a patient → not_allowed", tool("day_summary", {}), "patient", false, "refuse", "refused.not_allowed"],
    ["bad arguments → retry", tool("find_patient", { query: "a" }), "receptionist", false, "retry"],
    ["extra argument (strict) → retry", tool("find_patient", { query: "asha", id: ID }), "receptionist", false, "retry"],
    ["a raw UUID instead of a handle → retry", tool("check_free_times", { doctor: ID }), "receptionist", false, "retry"],
    ["an invented handle → retry", tool("check_free_times", { doctor: "D7" }), "receptionist", false, "retry"],
    ["a handle of the wrong type in a slot → retry", tool("propose_booking", { patient: "P1", doctor: "D1", slot: "S9" }), "admin", false, "retry"],
  ];
  for (const [title, envelope, role, medical, type, template] of rows) {
    it(title, () => {
      const action = actionFor(envelope, { role, state: state(), medical });
      assert.equal(action.type, type);
      if (template) assert.equal((action as { template: string }).template, template);
    });
  }

  it("an invented handle is reported as unknown_handle, bad args as invalid_arguments", () => {
    assert.deepEqual(actionFor(tool("check_free_times", { doctor: "D7" }), { role: "admin", state: state(), medical: false }), { type: "retry", problem: "unknown_handle" });
    assert.deepEqual(actionFor(tool("find_patient", {}), { role: "admin", state: state(), medical: false }), { type: "retry", problem: "invalid_arguments" });
  });
});

describe("intent, slot matching, step and outcome", () => {
  it("a new intent resets the task; the same or a first intent doesn't", () => {
    assert.deepEqual(intentFor(null, "BOOK_APPOINTMENT"), { intent: "BOOK_APPOINTMENT", reset: false });
    assert.deepEqual(intentFor("BOOK_APPOINTMENT", "BOOK_APPOINTMENT"), { intent: "BOOK_APPOINTMENT", reset: false });
    assert.deepEqual(intentFor("BOOK_APPOINTMENT", "CANCEL_APPOINTMENT"), { intent: "CANCEL_APPOINTMENT", reset: true });
  });

  it("matchSlot takes exactly one hit (an ambiguous hour matches the reading that is free)", () => {
    assert.equal(matchSlot(["09:00", "16:00"], ["04:00", "16:00"]), "16:00");
    assert.equal(matchSlot(["04:00", "16:00"], ["04:00", "16:00"]), null);
    assert.equal(matchSlot(["09:00"], ["10:00"]), null);
    assert.equal(matchSlot(["09:00"], []), null);
  });

  it("stepFor and outcomeFor", () => {
    assert.equal(stepFor("draft", 0), "draft_ready");
    assert.equal(stepFor("question", 3), "awaiting_choice");
    assert.equal(stepFor("question", 0), "gathering");
    assert.equal(stepFor("answer", 2), "idle");
    assert.equal(stepFor("refused", 0), "idle");
    assert.equal(outcomeFor("error", "tool_failed"), "error:tool_failed");
    assert.equal(outcomeFor("draft"), "draft");
  });
});
