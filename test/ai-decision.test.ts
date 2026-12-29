/* Plan 70d §5: the pure decisions (docs/09 §9), table-tested. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchSlot, outcomeFor, stepFor } from "../src/modules/ai/assistant.decision";

describe("slot matching, step and outcome", () => {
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
