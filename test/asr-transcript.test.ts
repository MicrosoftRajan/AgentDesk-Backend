/* Plan 79, Stage 5: the transcript's last step. Never changes words; only normalises and flags. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { finalizeTranscript, hasRepeatedRun } from "../src/modules/asr/asr.transcript";

describe("finalizeTranscript", () => {
  it("trims, collapses whitespace and applies NFC, without changing a word", () => {
    const decomposed = "cafe\u0301"; // "café" with a combining accent
    const out = finalizeTranscript(`  Book   ${decomposed}\n\tfor  tomorrow  `);
    assert.equal(out.text, "Book café for tomorrow");
    assert.equal(out.text.includes("\u0301"), false);
    assert.equal(out.possibleRepetition, false);
  });

  it("keeps Devanagari and Hinglish byte for byte", () => {
    const hindi = "कल सुबह दस बजे डॉक्टर मेहता के साथ अपॉइंटमेंट बुक करो";
    const hinglish = "Kal subah 10 baje Dr Mehta ke saath appointment book karo";
    assert.equal(Buffer.from(finalizeTranscript(hindi).text).equals(Buffer.from(hindi.normalize("NFC"))), true);
    assert.equal(finalizeTranscript(hinglish).text, hinglish);
  });

  it("returns an empty string for nothing heard (no error)", () => {
    assert.deepEqual(finalizeTranscript("   \n "), { text: "", possibleRepetition: false });
  });

  it("never truncates a long transcript", () => {
    const long = Array.from({ length: 2000 }, (_, i) => `word${i}`).join(" ");
    assert.equal(finalizeTranscript(long).text, long);
  });
});

describe("possibleRepetition", () => {
  it("flags 6 or more words repeated straight after themselves, and keeps the text", () => {
    const run = "please move my appointment to friday";
    const text = `Hello ${run} ${run} thanks`;
    const out = finalizeTranscript(text);
    assert.equal(out.possibleRepetition, true);
    assert.equal(out.text, text);
  });

  it("does not flag a 5-word repeat", () => {
    assert.equal(hasRepeatedRun("one two three four five one two three four five", 6), false);
  });

  it("ignores case and trailing punctuation, including the danda", () => {
    assert.equal(hasRepeatedRun("मुझे कल सुबह दस बजे आना। मुझे कल सुबह दस बजे आना।", 6), true);
    assert.equal(hasRepeatedRun("Book a slot for me today, book a slot for me today.", 6), true);
  });

  it("does not flag repeats that are not adjacent", () => {
    assert.equal(hasRepeatedRun("a b c d e f x a b c d e f", 6), false);
  });
});
