/* Plan 70d: every word the assistant shows comes from server templates (docs/09 §12). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixedReply, formatDate, renderReply, TEMPLATES, type Vars } from "../src/modules/ai/assistant.replies";
import type { ConversationStateValue } from "../src/modules/ai/conversation.state";
import { REPLY_TEMPLATES, type ReplyDescriptor, type ReplyTemplateKey } from "../src/modules/ai/reply-descriptor";
import { FakeClinicReader, IDS, TOMORROW } from "./helpers/fake-clinic-reader";

const KEYS = Object.keys(REPLY_TEMPLATES) as ReplyTemplateKey[];
const LANGS = ["en", "hinglish", "hi"] as const;
const VARIANTS: Vars[] = [
  { choices: 0 },
  { choices: 2 },
  { doctor: "Anita Rao", patient: "Asha Verma", date: "Fri, 27 Nov", time: "10:00", count: 3, choices: 0 },
  { doctor: "Anita Rao", patient: "Asha Verma", date: "Fri, 27 Nov", time: "10:00", count: 3, choices: 4 },
  // Plan 70g: the patient's own wording.
  { doctor: "Anita Rao", date: "Fri, 27 Nov", time: "10:00", choices: 0, self: true },
  { doctor: "Anita Rao", date: "Fri, 27 Nov", time: "10:00", choices: 0, self: true, done: "moved" },
  { doctor: "Anita Rao", date: "Fri, 27 Nov", time: "10:00", choices: 0, self: true, done: "cancelled" },
];

/* Words that would tell someone a change has already happened. */
const COMPLETION = [
  /\bbooked\b/i, /\bcancell?ed\b/i, /\bmoved\b/i, /\brescheduled\b/i, /\bdone\b/i, /\bconfirmed\b/i, /\bsaved\b/i, /\bapproved\b(?! it)/i,
  /ho gaya/i, /ho gayi/i, /kar diya/i, /kar di\b/i, /हो गया/, /हो गई/, /कर दिया/, /कर दी/, /सेव है/,
];

describe("templates", () => {
  it("cover exactly the registry keys, each in en, hinglish and hi", () => {
    assert.deepEqual(Object.keys(TEMPLATES).sort(), [...KEYS].sort());
    for (const key of KEYS) assert.deepEqual(Object.keys(TEMPLATES[key]).sort(), [...LANGS].sort(), key);
  });

  it("render a non-empty sentence for every key × language × variant, with no 'undefined' when vars are given", () => {
    for (const key of KEYS) {
      for (const lang of LANGS) {
        for (const v of VARIANTS) {
          const text = TEMPLATES[key][lang](v);
          assert.ok(text.trim().length > 5, `${key}/${lang}`);
          if (v.doctor) assert.ok(!text.includes("undefined"), `${key}/${lang}: ${text}`);
        }
      }
    }
  });

  it("only answer.committed says a change has happened", () => {
    for (const key of KEYS) {
      for (const lang of LANGS) {
        for (const v of VARIANTS) {
          const text = TEMPLATES[key][lang](v);
          const hit = COMPLETION.find((re) => re.test(text));
          if (key === "answer.committed") continue;
          assert.equal(hit, undefined, `${key}/${lang} claims completion: ${text}`);
        }
      }
    }
    for (const lang of LANGS) assert.ok(COMPLETION.some((re) => re.test(TEMPLATES["answer.committed"][lang](VARIANTS[2]!))), lang);
  });

  it("every draft says nothing changes until an admin approves", () => {
    for (const key of ["draft.book", "draft.reschedule", "draft.cancel"] as const) {
      assert.match(TEMPLATES[key].en(VARIANTS[2]!), /Nothing changes until/);
      assert.match(TEMPLATES[key].hinglish(VARIANTS[2]!), /kuch nahi badlega/);
      assert.match(TEMPLATES[key].hi(VARIANTS[2]!), /कुछ नहीं बदलेगा/);
    }
  });

  it("plan 70g: a patient's drafts and help say Confirm, never admin approval, and name no patient", () => {
    const self = VARIANTS[4]!;
    for (const key of ["draft.book", "draft.reschedule", "draft.cancel", "answer.help"] as const) {
      for (const lang of LANGS) {
        const text = TEMPLATES[key][lang]({ ...self, patient: "Asha Verma" });
        assert.ok(!/admin|approv|एडमिन|मंज़ूर|Asha/i.test(text), `${key}/${lang}: ${text}`);
        if (key !== "answer.help") assert.match(text, /Confirm/, `${key}/${lang}`);
      }
    }
  });

  it("plan 70g: answer.committed names what the saved record shows", () => {
    const v = VARIANTS[4]!;
    assert.equal(TEMPLATES["answer.committed"].en(v), "Done. Your appointment with Anita Rao on Fri, 27 Nov at 10:00 is saved.");
    assert.equal(TEMPLATES["answer.committed"].en({ ...v, done: "moved" }), "Done. Your appointment with Anita Rao is moved to Fri, 27 Nov at 10:00.");
    assert.equal(TEMPLATES["answer.committed"].en({ ...v, done: "cancelled" }), "Done. Your appointment with Anita Rao on Fri, 27 Nov at 10:00 is cancelled.");
    for (const lang of LANGS) {
      const texts = [undefined, "moved", "cancelled"].map((done) => TEMPLATES["answer.committed"][lang]({ ...v, ...(done ? { done: done as Vars["done"] } : {}) }));
      assert.equal(new Set(texts).size, 3, lang);
    }
  });

  it("formatDate in English and Hindi", () => {
    assert.equal(formatDate("2026-12-14", "en"), "Mon, 14 Dec");
    assert.equal(formatDate("2026-12-14", "hinglish"), "Mon, 14 Dec");
    assert.equal(formatDate("2026-12-14", "hi"), "सोम, 14 दिसंबर");
  });
});

describe("renderReply", () => {
  const state = (): ConversationStateValue => ({
    handles: {
      P1: { type: "patient", id: IDS.asha },
      D1: { type: "doctor", id: IDS.rao },
      D2: { type: "doctor", id: IDS.kumar },
      S1: { type: "slot", doctorId: IDS.rao, date: TOMORROW, startTime: "16:00" },
      A1: { type: "appointment", id: IDS.ashaRao },
    },
    entities: {},
    turns: [],
  });
  const draft = (over: Partial<ReplyDescriptor> = {}): ReplyDescriptor => ({
    v: 1,
    kind: "draft",
    template: "draft.book",
    language: "en",
    draft: { action: "book", doctor: "D1", slot: "S1", patient: "P1" },
    ...over,
  });

  it("a booking draft shows names, date and time read from the records, and the token only when given", async () => {
    const reader = new FakeClinicReader();
    const r = await renderReply({ descriptor: draft(), state: state(), reader, role: "receptionist", draftToken: "tok" });
    assert.equal(r.kind, "draft");
    assert.equal(r.message, "Please check: book Asha Verma with Anita Rao on Fri, 27 Nov at 16:00. Nothing changes until you send it for approval and an admin approves it.");
    assert.deepEqual(r.draft, {
      action: "book",
      doctor: { id: IDS.rao, name: "Anita Rao", specialization: "Cardiology" },
      date: TOMORROW,
      startTime: "16:00",
      patient: { id: IDS.asha, name: "Asha Verma" },
      draftToken: "tok",
    });
    const without = await renderReply({ descriptor: draft(), state: state(), reader, role: "receptionist" });
    assert.equal(without.draft?.draftToken, undefined);
  });

  it("a draft whose records are gone becomes the rephrase question (no draft)", async () => {
    const reader = new FakeClinicReader();
    reader.patientRows = [];
    const r = await renderReply({ descriptor: draft(), state: state(), reader, role: "receptionist", draftToken: "tok" });
    assert.equal(r.kind, "question");
    assert.equal(r.draft, undefined);
    assert.equal(r.message, TEMPLATES["question.rephrase"].en({ choices: 0 }));
  });

  it("choices are labelled from current records; a vanished record is left out", async () => {
    const reader = new FakeClinicReader();
    reader.doctorRows = reader.doctorRows.filter((d) => d.id !== IDS.kumar);
    const r = await renderReply({
      descriptor: { v: 1, kind: "question", template: "question.which_doctor", language: "hinglish", choices: ["D1", "D2"] },
      state: state(),
      reader,
      role: "admin",
    });
    assert.deepEqual(r.choices, [{ handle: "D1", label: "Anita Rao · Cardiology" }]);
    assert.equal(r.message, "Kaunse doctor?");
  });

  it("an appointment choice shows the patient to staff, not to a patient", async () => {
    const reader = new FakeClinicReader();
    const d: ReplyDescriptor = { v: 1, kind: "question", template: "question.which_appointment", language: "en", choices: ["A1"] };
    assert.equal((await renderReply({ descriptor: d, state: state(), reader, role: "receptionist" })).choices?.[0]?.label, "Fri, 27 Nov, 10:00 · Anita Rao · Asha Verma");
    assert.equal((await renderReply({ descriptor: d, state: state(), reader, role: "patient" })).choices?.[0]?.label, "Fri, 27 Nov, 10:00 · Anita Rao");
  });

  it("a day summary re-reads its counts at render time", async () => {
    const reader = new FakeClinicReader();
    const d: ReplyDescriptor = { v: 1, kind: "answer", template: "answer.day_summary", language: "en", args: { date: TOMORROW } };
    assert.equal((await renderReply({ descriptor: d, state: state(), reader, role: "admin" })).message, "Fri, 27 Nov: 2 appointment(s). 2 scheduled.");
    reader.appointmentRows = [];
    assert.equal((await renderReply({ descriptor: d, state: state(), reader, role: "admin" })).message, "Fri, 27 Nov: 0 appointment(s).");
  });

  it("fixedReply carries the registry kind", () => {
    assert.deepEqual(fixedReply("error.tool_failed", "hi", { errorCode: "tool_failed" }), { v: 1, kind: "error", template: "error.tool_failed", language: "hi", args: { errorCode: "tool_failed" } });
    assert.equal(fixedReply("refused.medical", "en").kind, "refused");
  });
});
