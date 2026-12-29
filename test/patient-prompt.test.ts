/* Plan 98 step 3: the prompt for patients' messages. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadCases, loadSet } from "../eval/extraction/case.schema";
import { cleanText, findQuote } from "../src/modules/ai/extraction/extraction.evidence";
import { patientExtractionSchema } from "../src/modules/ai/extraction/patient.contract";
import { PATIENT_EXAMPLES, PATIENT_PROMPT } from "../src/modules/ai/extraction/patient.prompt";

describe("the patient prompt", () => {
  it("names every key of the reply, and its examples follow its own rules", () => {
    for (const key of Object.keys(patientExtractionSchema.shape)) assert.ok(PATIENT_PROMPT.includes(key), key);
    for (const { message, reply } of PATIENT_EXAMPLES) {
      assert.ok(patientExtractionSchema.safeParse(reply).success, message);
      for (const [key, quote] of Object.entries(reply)) if (key !== "intent" && key !== "language" && quote !== null) assert.ok(findQuote(cleanText(message), quote).length > 0, `${message}: ${quote}`);
    }
    assert.doesNotMatch(PATIENT_PROMPT, /patient ?id|appointment ?id|SQL/i);
  });
  it("repeats no test sentence", () => {
    const told = cleanText(PATIENT_PROMPT);
    for (const c of [...loadCases(), ...loadSet("known")]) assert.ok(!told.includes(cleanText(c.transcript)), c.id);
  });
});
