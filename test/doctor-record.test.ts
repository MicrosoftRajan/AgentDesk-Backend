/* Plan 99 steps 1 to 4: masking, the record as lines, what the server says itself, the number check for Cohere,
and the local summary whatever the model replies. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { noteLines, roughTokens, splitNotes, withinBudget, allLines } from "../src/modules/ai/doctor/lines";
import { maskPersonal } from "../src/modules/ai/doctor/mask";
import { SUMMARY_PROMPT, QUESTION_PROMPT } from "../src/modules/ai/doctor/prompts";
import { gapItems, prescriptionItems, reportItems, type DoctorRecord } from "../src/modules/ai/doctor/record";
import { localSections, sortNotes } from "../src/modules/ai/doctor/summary.contract";
import { buildSummaryInput, parseSummaryOutput, summaryUserMessage, SUMMARY_SECTIONS, SUMMARY_SYSTEM_PROMPT, withRecordItems } from "../src/modules/ai/patient-summary";
import { isLlmError } from "../src/services/llm/provider";
import { FakeLlmProvider } from "./helpers/fake-llm-provider";

const who = { fullName: "Asha Verma", phone: "+919800000001", email: "asha@example.com" };
export const record = (over: Partial<DoctorRecord> = {}): DoctorRecord => ({
  patientId: "p", personal: who, dateOfBirth: "1990-04-12", gender: "female", today: "2026-11-26",
  medicalNotes: "Allergic to penicillin. Type 2 diabetes since 2019. BP 150/90 today.",
  visits: [
    { date: "2026-12-01", startTime: "09:00", status: "scheduled", reason: "BP check" },
    { date: "2026-06-10", startTime: "15:00", status: "completed", reason: "Chest pain review" },
  ],
  prescriptions: { rows: [{ date: "2026-06-10", medicines: [{ medicine: "Metformin", dose: "500 mg", frequency: "twice a day", duration: "30 days", instructions: "after food" }] }], total: 1 },
  reports: { rows: [{ title: "HbA1c", type: "blood_test", date: "2026-06-08" }], total: 1 },
  ...over,
});
const texts = (items: Array<{ text: string }>) => items.map((i) => i.text);

describe("taking personal details out of free text", () => {
  for (const [text, expected] of [
    ["Asha Verma came with fever", "[removed] came with fever"],
    ["ASHA  VERMA, call 98000 00001", "[removed], call [removed]"],
    ["Asha's mother has diabetes", "[removed]'s mother has diabetes"],
    ["write to asha.v@mail.co.in or +91 98765-43210", "write to [removed] or [removed]"],
    ["husband 9876543210", "husband [removed]"],
  ] as const) it(text, () => assert.equal(maskPersonal(text, who), expected));
  it("keeps dates, readings, doses and ordinary words", () => {
    for (const text of ["2026-06-10 10:00 BP 150/90", "platelets 150000, WBC 11000", "insulin 10 units, 2.5 mg", "asha worker visited", "Ashaben"]) assert.equal(maskPersonal(text, who), text);
  });
  it("Hindi names too", () => assert.equal(maskPersonal("आशा वर्मा को बुखार है", { ...who, fullName: "आशा वर्मा" }), "[removed] को बुखार है"));
});

describe("notes as lines", () => {
  const cases: Array<[string, string, string[]]> = [
    ["sentences", "Allergic to penicillin. Type 2 diabetes since 2019.", ["Allergic to penicillin.", "Type 2 diabetes since 2019."]],
    ["decimals and abbreviations", "Takes 2.5 mg. Seen by Dr. Rao. Tab. Ecosprin daily.", ["Takes 2.5 mg. Seen by Dr. Rao.", "Tab. Ecosprin daily."]],
    ["Hindi", "पेनिसिलिन से एलर्जी है। शुगर 2019 से है।", ["पेनिसिलिन से एलर्जी है।", "शुगर 2019 से है।"]],
    ["a heading keeps its lines", "Family history:\nDiabetes\nAsthma\n\nSmoker", ["Family history: Diabetes Asthma", "Smoker"]],
    ["a colon keeps the line whole", "Mother: diabetes. Also asthma.", ["Mother: diabetes. Also asthma."]],
    ["a sentence that leans on the one before", "Mother has diabetes. Also asthma. Smoker.", ["Mother has diabetes. Also asthma.", "Smoker."]],
    ["a negative stays whole", "No history of asthma.", ["No history of asthma."]],
    ["a numbered list", "1. Penicillin allergy\n2. Asthma", ["1. Penicillin allergy", "2. Asthma"]],
  ];
  for (const [name, notes, lines] of cases) it(name, () => assert.deepEqual(splitNotes(notes), lines));
  it("loses no word, whatever the notes", () => {
    const words = (s: string) => s.split(/\s+/).filter(Boolean).join(" ");
    for (const [, notes] of cases) assert.equal(words(splitNotes(notes).join(" ")), words(notes));
    const odd = "...\n:\n a.b. ? !! \n\n।। x";
    assert.equal(words(splitNotes(odd).join(" ")), words(odd));
  });
  it("sends only what fits, from the front, and Hindi counts for more", () => {
    assert.ok(roughTokens("शुगर है") > roughTokens("sugar hai"));
    const lines = noteLines(record({ medicalNotes: Array.from({ length: 100 }, (_, i) => `Line ${i}`).join("\n") }));
    const { sent, rest } = withinBudget(lines, { tokens: 10_000, lines: 80 });
    assert.deepEqual([sent.length, rest.length, sent[0]!.label], [80, 20, "N1"]);
    assert.equal(withinBudget(noteLines(record({ medicalNotes: "x".repeat(5000) }))).sent.length, 0);
  });
  it("the model's copy has no name, contact detail or id", () => {
    const lines = allLines(record({ medicalNotes: "Asha Verma, 9800000001, is asthmatic." }));
    const sent = lines.map((l) => l.masked).join("\n");
    assert.doesNotMatch(sent, /Asha|Verma|98000|1990-04-12/);
    assert.match(lines.find((l) => l.kind === "note")!.text, /Asha Verma/);
  });
});

describe("what the server says about the record", () => {
  it("lists saved prescriptions and uploaded files, and never says they aren't recorded", () => {
    assert.deepEqual(texts(prescriptionItems(record())), ["10 Jun 2026: Metformin, 500 mg, twice a day, 30 days, after food"]);
    assert.deepEqual(texts(reportItems(record())), ["Uploaded blood test: HbA1c (8 Jun 2026). The file wasn't read."]);
    assert.doesNotMatch(JSON.stringify([gapItems(record()), SUMMARY_SYSTEM_PROMPT, buildSummaryInput(record()).input]), /aren't recorded in AgentDesk|notRecorded/);
  });
  it("says how many are not listed", () => {
    const more = record({ prescriptions: { ...record().prescriptions, total: 12 }, reports: { ...record().reports, total: 2 } });
    assert.equal(texts(prescriptionItems(more)).at(-1), "11 older prescriptions aren't listed here.");
    assert.equal(texts(reportItems(more)).at(-1), "1 older uploaded document isn't listed here.");
  });
  it("finds open visits from dates and statuses", () => {
    const visit = (date: string, status: DoctorRecord["visits"][number]["status"]) => ({ date, startTime: "10:00", status, reason: null });
    const said = (visits: DoctorRecord["visits"]) => texts(gapItems(record({ visits }))).join(" ");
    assert.match(said([visit("2026-11-20", "scheduled")]), /20 Nov 2026 is over but still marked as scheduled/);
    assert.match(said([visit("2026-11-20", "no_show")]), /didn't come on 20 Nov 2026/);
    assert.match(said([visit("2026-11-22", "cancelled"), visit("2026-11-20", "no_show")]), /didn't come/);
    assert.doesNotMatch(said([visit("2026-12-01", "scheduled"), visit("2026-11-20", "no_show")]), /didn't come|over but/);
  });
});

describe("the Cohere summary", () => {
  it("gets no prescription, report title, name or contact detail", () => {
    const sent = SUMMARY_SYSTEM_PROMPT + summaryUserMessage(buildSummaryInput(record({ medicalNotes: "Asha Verma (9800000001) has asthma", visits: [{ date: "2026-06-10", startTime: "10:00", status: "completed", reason: "Asha: cough, asha@example.com" }] })).input);
    assert.doesNotMatch(sent, /Metformin|HbA1c|Asha|Verma|98000|example\.com/);
  });
  const check = (text: string, sources: string[]) => {
    const { labels } = buildSummaryInput(record());
    const r = parseSummaryOutput(JSON.stringify({ medicalHistory: [{ text, sources }] }), labels, 36);
    return r.dropped === 0 && r.sections.medicalHistory.length === 1;
  };
  it("drops a number that isn't in the cited source", () => {
    for (const [text, sources] of [["Diabetes since 2015.", ["NOTES"]], ["BP was 180/90.", ["NOTES"]], ["Takes 500 mg.", ["NOTES"]], ["Diabetes since 2019.", ["V1"]], ["शुगर २०१५ से", ["NOTES"]]] as const) assert.equal(check(text, [...sources]), false, text);
  });
  it("keeps correct ones, however a date or time is written", () => {
    for (const [text, sources] of [["Diabetes since 2019.", ["NOTES"]], ["BP was 150/90.", ["NOTES"]], ["Reviewed on 10 June 2026 at 3 PM.", ["V1"]], ["The 36-year-old has diabetes.", ["NOTES"]], ["2 visits with this doctor.", ["V1", "V2"]], ["शुगर २०१९ से", ["NOTES"]]] as const) assert.equal(check(text, [...sources]), true, text);
  });
  it("an empty section never looks like nothing is recorded, and left-out statements are counted", () => {
    const empty = parseSummaryOutput(JSON.stringify({ medicalHistory: [{ text: "Asthma since 1999.", sources: ["NOTES"] }] }), buildSummaryInput(record()).labels, 36);
    const s = withRecordItems(record(), empty);
    for (const section of SUMMARY_SECTIONS) assert.ok(s[section].length > 0, section);
    assert.match(texts(s.missingOrConflicting).join(" "), /1 AI statement was left out/);
    assert.deepEqual(withRecordItems(record({ medicalNotes: null }), empty).medicalHistory, []);
  });
});

describe("the local summary", () => {
  const ask = async (reply: unknown, r = record()) => {
    const provider = new FakeLlmProvider([{ kind: "json", value: reply }]);
    const lines = noteLines(r);
    return { provider, sections: localSections(r, lines, await sortNotes({ provider, maxTokens: 400, temperature: 0 }, lines)) };
  };
  it("sorts the notes; the rest is the server's", async () => {
    const { sections, provider } = await ask({ observations: ["N3"] });
    assert.deepEqual(texts(sections.medicalHistory), ["Allergic to penicillin.", "Type 2 diabetes since 2019."]);
    assert.deepEqual(texts(sections.reportsAndObservations), ["Uploaded blood test: HbA1c (8 Jun 2026). The file wasn't read.", "BP 150/90 today."]);
    assert.deepEqual(texts(sections.consultations), ["Upcoming, 1 Dec 2026 09:00: BP check (scheduled)", "10 Jun 2026: Chest pain review (completed)"]);
    const sent = JSON.stringify(provider.requests[0]!.messages);
    assert.doesNotMatch(sent, /Metformin|HbA1c|Chest pain|1990|female/, "only the notes are sent");
    assert.equal(provider.requests[0]!.system, SUMMARY_PROMPT);
  });
  it("shows every note exactly once and nothing else, whatever the model replies", async () => {
    const notes = splitNotes(record().medicalNotes!);
    const allowed = new Set([...notes, ...Object.values((await ask({ observations: [] })).sections).flat().map((i) => i.text)]);
    for (const observations of [[], ["N1", "N2", "N3"], ["N1", "N1"], ["N9", "V1", "", "has asthma"], ["n2 "]]) {
      const { sections } = await ask({ observations });
      const shown = [...sections.medicalHistory, ...sections.reportsAndObservations].filter((i) => i.origin === "ai").map((i) => i.text);
      assert.deepEqual([...shown].sort(), [...notes].sort(), JSON.stringify(observations));
      for (const i of Object.values(sections).flat()) assert.ok(allowed.has(i.text), i.text);
    }
  });
  it("refuses any other shape", async () => {
    for (const bad of [null, "N1", {}, { observations: "N1" }, { observations: [1] }, { observations: [], diagnosis: "asthma" }, { observations: ["has asthma since birth"] }])
      await assert.rejects(ask(bad), (e) => isLlmError(e) && e.code === "bad_output", JSON.stringify(bad));
  });
  it("without notes the model isn't asked", async () => {
    const { provider, sections } = await ask(null, record({ medicalNotes: null }));
    assert.equal(provider.calls, 0);
    assert.match(texts(sections.missingOrConflicting).join(" "), /No medical notes are recorded/);
  });
  it("long notes are all shown, and it says which weren't sorted", async () => {
    const { sections } = await ask({ observations: [] }, record({ medicalNotes: Array.from({ length: 90 }, (_, i) => `Remark ${i}`).join("\n") }));
    assert.equal(sections.medicalHistory.length, 90);
    assert.match(texts(sections.missingOrConflicting).join(" "), /last 30 lines are listed under Medical history without being sorted/);
  });
  it("the prompts leave room for the lines and the reply in 4,096 tokens", () => {
    for (const p of [SUMMARY_PROMPT, QUESTION_PROMPT]) assert.ok(roughTokens(p) + 1_500 + 500 + 400 < 4_096, String(roughTokens(p)));
  });
});
