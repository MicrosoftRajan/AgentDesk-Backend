/* Plan 84: finding a model's quote in the transcript. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { normalizeMessage } from "../src/modules/ai/assistant.normalize";
import { checkName, cleanText, findQuote } from "../src/modules/ai/extraction/extraction.evidence";

const name = (transcript: string, quote: string, role: "patient" | "doctor" = "patient") => {
  const r = checkName(cleanText(transcript), quote, role);
  return "problem" in r ? `(${r.problem})` : r.name;
};

describe("evidence (plan 84)", () => {
  it("cleans text exactly as the date and time readers do", () => {
    for (const t of ["Dr. Sharma's  visit, kal १०:३० बजे!", "डॉ. शर्मा के साथ कल।", "  Book   Asha ", "15/12 @5pm"]) {
      assert.equal(cleanText(t), normalizeMessage(t, "2026-11-26").plain, t);
    }
  });

  it("the position points at the quoted words, for every place they appear", () => {
    const plain = cleanText("Rahul ko kal, Rahul ko parso");
    const found = findQuote(plain, "RAHUL ko");
    assert.equal(found.length, 2);
    for (const e of found) assert.equal(plain.slice(e.start, e.end), "rahul ko");
  });

  const accepted: Array<[string, string, "patient" | "doctor", string]> = [
    ["Rahul Verma ki appointment", "Rahul Verma", "patient", "rahul verma"],
    ["Doctor Sharma ke saath", "Dr Sharma", "doctor", "sharma"], // the title may differ
    ["डॉक्टर शर्मा के साथ", "डॉ. शर्मा", "doctor", "शर्मा"],
    ["रा\u200dहुल को book karo", "राहुल", "patient", "राहुल"], // invisible joiner
    ["फ़राह को बुक करो".normalize("NFD"), "फ़राह".normalize("NFC"), "patient", "फ़राह".normalize("NFC")],
    ["Patient Rahul ki appointment", "Patient Rahul", "patient", "rahul"],
    ["Das ko das baje book karo", "Das", "patient", "das"],
    ["Sharma ji ko Dr Sharma ke saath", "Sharma", "doctor", "sharma"],
    ["Rahul ji ki appointment", "Rahul ji", "patient", "rahul"],
    // Plan 87: not a correction, and not a list
    ["Neha ki nahi, Meena ki appointment cancel karo", "Meena", "patient", "meena"],
    ["Book Neha with Dr Rao, sorry, Dr Iyer", "Dr Iyer", "doctor", "iyer"],
    ["Rahul nahi aa raha, uski appointment cancel karo", "Rahul", "patient", "rahul"],
    ["Book Rahul tomorrow or Friday", "Rahul", "patient", "rahul"],
    ["Cancel Rahul, sorry for the trouble", "Rahul", "patient", "rahul"],
    ["Rahul Verma ki appointment aur bill", "Rahul Verma", "patient", "rahul verma"],
  ];
  for (const [transcript, quote, role, expected] of accepted) it(`${JSON.stringify(quote)} in ${JSON.stringify(transcript)} → accepted`, () => assert.equal(name(transcript, quote, role), expected));

  it("a name said twice takes the place that fits the role", () => {
    const plain = cleanText("Sharma ji ko Dr Sharma ke saath book karo");
    const place = (role: "patient" | "doctor") => (checkName(plain, "Sharma", role) as { evidence: { start: number } }).evidence.start;
    assert.equal(place("patient"), 0);
    assert.equal(place("doctor"), plain.lastIndexOf("sharma"));
  });

  const refused: Array<[string, string, "patient" | "doctor", string]> = [
    // Accepted until plan 94: the owner decided that a name without proof is offered, not taken
    ["Rahul   Verma, kal", "rahul verma", "patient", "unconfirmed"],
    ["राहुल को Dr Sharma ke saath", "राहुल", "patient", "unconfirmed"],
    ["Rahul ko nahi aana, appointment cancel karo", "Rahul", "patient", "unconfirmed"],
    ["Doctor Sharma ke saath kal", "Rahul", "patient", "not_in_transcript"],
    ["Ramesh ki appointment", "Ram", "patient", "not_in_transcript"], // part of a word
    ["Rahul ki appointment", "Rahul Verma", "patient", "not_in_transcript"], // more than was said
    ["Meera ki appointment", "Mira", "patient", "not_in_transcript"], // a similar spelling
    ["शर्मा के साथ", "Sharma", "doctor", "not_in_transcript"], // the other script
    ["शर्मा के साथ", "शर्म", "doctor", "not_in_transcript"], // without the vowel sign
    ["Doctor Sharma ke saath", "Sharma", "patient", "wrong_role"],
    ["Dr Anita Sharma ke saath", "Sharma", "patient", "wrong_role"],
    ["Patient Rahul ki appointment", "Rahul", "doctor", "wrong_role"],
    ["kal ki appointment", "kal", "patient", "not_a_name"],
    ["das baje book karo", "das", "patient", "not_a_name"],
    ["meri appointment cancel kar do", "meri", "patient", "not_a_name"],
    ["Rahul ki appointment", "Rahul ki appointment", "patient", "not_a_name"],
    ["Doctor ke saath", "Doctor", "doctor", "not_a_name"],
    ["patient ki appointment", "patient", "patient", "not_a_name"],
    ["Rahul ya Rohan ki appointment", "Rahul", "patient", "ambiguous"],
    ["Rahul ya Rohan ki appointment", "Rohan", "patient", "ambiguous"],
    ["Rahul aur Priya ko book karo", "Rahul", "patient", "ambiguous"],
    ["Dr Sharma ya Dr Verma ke saath", "Dr Verma", "doctor", "ambiguous"],
    ["Dr Sharma or Dr Verma", "Dr Sharma", "doctor", "ambiguous"],
    // Plan 87: one of a list, corrected away, or an ordinary word
    ["राहुल, अमित और नेहा को बुक करो", "राहुल", "patient", "ambiguous"],
    ["Rahul, Amit, Priya aur Neha ko book karo", "Rahul", "patient", "ambiguous"],
    ["Neha ki nahi, Meena ki appointment cancel karo", "Neha", "patient", "ambiguous"],
    ["नेहा की नहीं, मीना की अपॉइंटमेंट रद्द करो", "नेहा", "patient", "ambiguous"],
    ["Neha nahi, Meena ki appointment cancel karo", "Neha", "patient", "ambiguous"],
    ["Cancel the visit of Meena, not Neha", "Neha", "patient", "ambiguous"],
    ["Cancel Neha, sorry, Meena ki appointment", "Neha", "patient", "ambiguous"],
    ["Book Neha with Dr Rao, sorry, Dr Iyer", "Dr Rao", "doctor", "ambiguous"],
    ["Neha ko Dr Rao nahi, Dr Iyer ke saath book karo", "Dr Rao", "doctor", "ambiguous"],
    ["कल सुबह 10 बजे बुक करो", "सुबह", "patient", "not_a_name"],
    ["kal shaam 4 baje book karo", "shaam", "patient", "not_a_name"],
    ["Book either Priya or Preeti", "either", "patient", "not_a_name"],
    ["kisi bhi doctor ke saath book karo", "kisi bhi", "doctor", "not_a_name"],
    ["Us patient ki appointment cancel karo", "Us", "patient", "not_a_name"],
    ["इनको Dr Sharma के साथ book करो", "इनको", "patient", "not_a_name"],
  ];
  for (const [transcript, quote, role, problem] of refused) it(`${JSON.stringify(quote)} as ${role} in ${JSON.stringify(transcript)} → ${problem}`, () => assert.equal(name(transcript, quote, role), `(${problem})`));
});

describe("boundaries (plan 84)", () => {
  const root = join(__dirname, "../src");
  const dir = join(root, "modules/ai/extraction");

  it("the contract imports no database, reader, writer, setting or provider client, and prints nothing", () => {
    /* Plan 88: only the file that asks a model may use the provider layer, and never a named provider. */
    const asksAModel: Record<string, string[]> = {
      "extraction.request.ts": ["../../../services/llm/provider", "../../../services/llm/turn", "./extraction.prompt", "./extraction.schema", "./extraction.validate"],
      /* Plan 98: built from the same contract, for a patient's own visits. */
      "patient.contract.ts": ["./extraction.schema", "./extraction.validate", "./patient.rules"],
      "patient.gate.ts": ["./patient.rules"],
    };
    for (const file of readdirSync(dir)) {
      const code = readFileSync(join(dir, file), "utf8");
      const values = [...code.matchAll(/^import (?!type)[^;]*from "([^"]+)"/gm)].map((m) => m[1]!);
      for (const from of values) assert.ok(["zod", "../assistant.envelope", "../assistant.move", "../assistant.normalize", "../tools/names", "./extraction.caller", "./extraction.correct", "./extraction.evidence", "./extraction.intent", ...(asksAModel[file] ?? [])].includes(from), `${file}: ${from}`);
      assert.ok(!/console\.|process\.|fetch\(|eval\(/.test(code), file);
    }
  });

  /* Plan 93: connected, but only here. */
  it("only the two turns and the service's type import use it", () => {
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.startsWith("modules/ai/extraction/"));
    assert.ok(files.length > 50);
    const users = files.filter((f) => readFileSync(join(root, f), "utf8").includes("/extraction."));
    assert.deepEqual(users.sort(), ["modules/ai/assistant.service.ts", "modules/ai/understanding/answer.ts", "modules/ai/understanding/extraction-turn.ts", "modules/ai/understanding/follow-up.ts", "modules/ai/understanding/patient-turn.ts"]);
    assert.match(readFileSync(join(root, "modules/ai/assistant.service.ts"), "utf8"), /import type \{ ExtractionMeta \} from "\.\/extraction\/extraction\.request"/);
  });
});
