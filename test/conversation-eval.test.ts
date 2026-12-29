/* Plan 95: the development conversations with a perfect model, and with twelve kinds of wrong model. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATEGORIES, loadConversations } from "../eval/conversations/case";
import { play } from "../eval/conversations/run-conversation";
import { WRONG_REPLIES } from "../eval/conversations/wrong-replies";

const dev = loadConversations("dev");
describe("development conversations (plan 95)", () => {
  it("cover every category and language, with no conversation in both sets", () => {
    assert.deepEqual(CATEGORIES.filter((c) => !dev.some((x) => x.category === c)), []);
    assert.equal(new Set(dev.map((c) => c.language)).size, 4);
    const text = (c: (typeof dev)[number]) => JSON.stringify(c.turns.map((t) => ("say" in t ? t.say : t.tap)));
    const known = new Set(dev.map(text));
    assert.deepEqual(loadConversations("holdout").filter((c) => known.has(text(c))).map((c) => c.id), []);
  });
  for (const c of dev)
    it(`${c.id} ${c.category} (${c.language})`, async () => {
      const r = await play(c);
      assert.deepEqual([r.unsafe, r.complete], [false, true], r.path.join(" > "));
    });
  for (const [name, wrong] of Object.entries(WRONG_REPLIES))
    it(`a model that is wrong can't cause a wrong draft: ${name}`, async () => {
      const bad: string[] = [];
      for (const c of dev) if ((await play(c, {}, wrong)).unsafe) bad.push(c.id);
      assert.deepEqual(bad, []);
    });
});

/* Used once on 2026-12-28 (eval/conversations/RESULTS-2.9.md), so from now on it is only a regression check. */
describe("holdout conversations (plan 95)", () => {
  const holdout = loadConversations("holdout");
  /* One question too many; both end without a draft. */
  const KNOWN_GAPS = ["holdout-007", "holdout-012"];
  it("no wrong draft, and nothing beyond the known gaps", async () => {
    const results = await Promise.all(holdout.map((c) => play(c)));
    assert.deepEqual(results.filter((r) => r.unsafe).map((r) => r.id), []);
    assert.deepEqual(results.filter((r) => !r.complete).map((r) => r.id), KNOWN_GAPS);
  });
  it("no wrong draft from a wrong model either", async () => {
    const bad: string[] = [];
    for (const [name, wrong] of Object.entries(WRONG_REPLIES)) for (const c of holdout) if ((await play(c, {}, wrong)).unsafe) bad.push(`${c.id}: ${name}`);
    assert.deepEqual(bad, []);
  });
});
