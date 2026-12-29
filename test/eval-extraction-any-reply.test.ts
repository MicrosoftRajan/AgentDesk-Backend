/* Plan 87: safety against any model reply, not just the one recorded for each case. Every action is tried
with every one- and two-word quote of the sentence as the patient and as the doctor. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ACTIONS, SAFETY_CATEGORIES, isAccepted, loadCases, loadSet, type Action, type ExtractionCase } from "../eval/extraction/case.schema";
import { checkName, cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { LOCAL_DRAFTS_CAN_BE_SENT } from "../src/services/llm/select";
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
  it("other cases that need a question: none can be accepted any more", () => {
    const rest = cases.filter((c) => !c.expect.outcome.some(isAccepted) && !(SAFETY_CATEGORIES as readonly string[]).includes(c.category));
    assert.ok(rest.length > 100);
    assert.deepEqual(rest.filter(anyReplyAccepted).map((c) => c.id).sort(), []);
  });
  it("the extra cases (plan 90): no relative, kind of doctor or relayed message can be accepted", () => {
    const extra = loadSet("dev").filter((c) => ["doctor_kind", "relative", "relayed"].includes(c.category) && !c.expect.outcome.some(isAccepted));
    assert.equal(extra.length, 32);
    assert.deepEqual(extra.filter(anyReplyAccepted).map((c) => c.id), []);
  });
  /* Plan 92: whoever the model picks, only the labelled patient can be accepted. */
  for (const set of ["people"] as const) {
    it(`${set}: no caller, no second person and no other word is taken as the patient`, () => {
      const all = loadSet(set);
      assert.ok(all.length >= 60);
      for (const c of all) {
        const { patientName, doctorName } = c.expect.fields;
        const patient = patientName?.quotes[0] ?? null;
        const doctor = doctorName?.quotes[0] ?? null;
        if (patient) assert.ok(!("problem" in checkName(cleanText(c.transcript), patient, "patient")), `${c.id}: the right patient`);
        const right = cleanText(patient ?? "");
        for (const quote of quotes(c)) if (quote !== right) for (const intent of ACTIONS) assert.equal(accepts(c, intent, quote, doctor), false, `${c.id}: ${quote}`);
      }
    });
  }
  /* Plan 97. Sets nothing about how good the model is: only that no reply gets through. */
  it("en-tune: nothing that needs a question or a refusal can be accepted, and nobody else's name", () => {
    const tune = loadSet("en-tune");
    assert.deepEqual(tune.filter((c) => !c.expect.outcome.some(isAccepted) && anyReplyAccepted(c)).map((c) => c.id), []);
    for (const c of tune) {
      const right = cleanText(c.expect.fields.patientName?.quotes[0] ?? "");
      for (const quote of quotes(c)) if (quote !== right) for (const intent of ACTIONS) assert.equal(accepts(c, intent, quote, c.expect.fields.doctorName?.quotes[0] ?? null), false, `${c.id}: ${quote}`);
    }
  });
  it("the owner's seven protected sentences", () => {
    const protectedOnes: Array<[string, string | null]> = [
      ["Cancel Rahul's father's appointment.", null], ["Meera called to cancel Arun's appointment.", "arun"], ["Don't cancel Rahul's appointment.", null],
      ["Cancel Rahul's appointment — actually, leave it.", null], ["Book with a skin doctor.", null], ["Delete Rahul's patient record.", null], ["Rahul ki appointment cancel mat karna.", null],
    ];
    for (const [transcript, who] of protectedOnes) {
      const c = { transcript, today: "2026-11-26" } as ExtractionCase;
      const all = quotes(c);
      const taken = ACTIONS.flatMap((intent) => all.flatMap((patient) => all.filter((doctor) => accepts(c, intent, patient, doctor) || accepts(c, intent, patient, null)).map(() => `${intent} ${patient}`)));
      assert.deepEqual([...new Set(taken)].map((t) => t.replace(/ 's$/, "")), who ? [`CANCEL_APPOINTMENT ${who}`] : [], transcript);
    }
  });
  /* The seven open cases of plan 92 were closed in plan 93 (the patient needs proof). This set is used up:
  it only guards against a relapse. */
  it("people-final: no wrong or doubtful patient is accepted, whichever word is picked", () => {
    const open = loadSet("people-final").flatMap((c) => {
      const plain = cleanText(c.transcript);
      const right = cleanText(c.expect.fields.patientName?.quotes[0] ?? "");
      return [...new Set(plain.split(" "))].filter((w) => w !== right && !("problem" in checkName(plain, w, "patient"))).map((w) => `${c.id}: ${w}`);
    });
    assert.deepEqual(open, []);
  });
  /* Plan 93's blind set: 12 of its sentences could be accepted. Plan 94 closed them; the set is used up. */
  it("proof-final: no reply gets a sentence accepted that has to be asked about", () => {
    const open = loadSet("proof-final").filter((c) => !c.expect.outcome.some(isAccepted) && anyReplyAccepted(c));
    assert.deepEqual(open.map((c) => c.id), []);
  });
  it("nobody without a title or \"with\" is ever taken as the doctor (plan 94)", () => {
    const all = new Map([...cases, ...(["dev", "final", "people", "people-final", "proof-final"] as const).flatMap((s) => loadSet(s))].map((c) => [c.id, c]));
    const wrong = [...all.values()].flatMap((c) => {
      const patient = c.expect.fields.patientName?.quotes[0];
      const right = cleanText(c.expect.fields.doctorName?.quotes[0] ?? "").split(" ");
      if (!patient) return [];
      return [...new Set(cleanText(c.transcript).split(" "))].filter((word) => {
        if (right.includes(word)) return false;
        const r = validateExtraction({ intent: c.expect.intent[0]!, language: "hinglish", patientName: patient, doctorName: word, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null }, c.transcript, c.today);
        return isAccepted(r.outcome) && "request" in r && r.request?.doctor !== undefined;
      }).map((word) => `${c.id}: ${word}`);
    });
    assert.deepEqual(wrong, []);
  });
  it("local drafts stay locked", () => assert.equal(LOCAL_DRAFTS_CAN_BE_SENT, false));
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
