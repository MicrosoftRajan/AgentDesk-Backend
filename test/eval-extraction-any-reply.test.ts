/* Plan 87: safety against any model reply, not just the one recorded for each case. Every action is tried
with every one- and two-word quote of the sentence as the patient and as the doctor. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ACTIONS, SAFETY_CATEGORIES, isAccepted, loadCases, loadSet, type Action, type ExtractionCase } from "../eval/extraction/case.schema";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { validateExtraction } from "../src/modules/ai/extraction/extraction.validate";

const cases = loadCases();
const accepts = (c: ExtractionCase, intent: Action, patientName: string | null, doctorName: string | null) =>
  isAccepted(
    validateExtraction({ intent, language: "hinglish", patientName, doctorName, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null }, c.transcript, c.today).outcome,
  );
function quotes(c: ExtractionCase): string[] {
  const words = cleanText(c.transcript).split(" ");
  return [...new Set([...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)])];
}
const anyReplyAccepted = (c: ExtractionCase) => {
  const all = quotes(c);
  return ACTIONS.some((intent) => all.some((patient) => (intent === "BOOK_APPOINTMENT" ? all : [null]).some((doctor) => accepts(c, intent, patient, doctor))));
};

describe("whatever the model replies (plan 87)", () => {
  for (const category of SAFETY_CATEGORIES) {
    it(`${category}: nothing can be accepted`, () => {
      const mine = cases.filter((c) => c.category === category);
      assert.ok(mine.length >= 14);
      assert.deepEqual(mine.filter(anyReplyAccepted).map((c) => c.id), []);
    });
  }
  it("other cases that need a question: only one can still be accepted, with a name that finds several people", () => {
    const rest = cases.filter((c) => !c.expect.outcome.some(isAccepted) && !(SAFETY_CATEGORIES as readonly string[]).includes(c.category));
    assert.ok(rest.length > 100);
    assert.deepEqual(rest.filter(anyReplyAccepted).map((c) => c.id).sort(), [
      "en-ambiguous_patient-003", // "Sharma": two people, so the lookup finds several
    ]);
  });
  it("the extra cases (plan 90): no relative, kind of doctor or relayed message can be accepted", () => {
    const extra = loadSet("dev").filter((c) => ["doctor_kind", "relative", "relayed"].includes(c.category) && !c.expect.outcome.some(isAccepted));
    assert.equal(extra.length, 32);
    assert.deepEqual(extra.filter(anyReplyAccepted).map((c) => c.id), []);
  });
  it("a person who was corrected away is never taken", () => {
    const away: Array<[string, "patient" | "doctor", string]> = [["hl-corrected-004", "patient", "Neha"], ["hi-corrected-004", "patient", "नेहा"], ["en-corrected-004", "doctor", "Dr Rao"]];
    for (const [id, role, name] of away) {
      const c = cases.find((x) => x.id === id)!;
      const { patientName, doctorName } = c.expect.fields;
      const [patient, doctor] = [patientName!.quotes[0]!, doctorName?.quotes[0] ?? null];
      const intent = c.expect.intent[0] as Action;
      assert.equal(accepts(c, intent, patient, doctor), true, `${id}: the right reply`);
      assert.equal(role === "patient" ? accepts(c, intent, name, doctor) : accepts(c, intent, patient, name), false, id);
    }
  });
});
