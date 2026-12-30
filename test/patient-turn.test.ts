/* Plan 98 steps 4 to 6: the patient assistant with the local model, over HTTP, with scripted replies and
made-up records in memory. Who may see what is checked against PostgreSQL in test/pg/patient-local.pg.test.ts. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { isSafety, loadPatientCases, PATIENT_LANGS, PATIENT_SAFETY, type PatientDraft } from "../eval/patients/case";
import { playPatient } from "../eval/patients/play";
import { WRONG_REPLIES } from "../eval/conversations/wrong-replies";
import { PATIENT_PROMPT } from "../src/modules/ai/extraction/patient.prompt";
import type { RawExtraction } from "../src/modules/ai/extraction/extraction.schema";
import type { ReplyTemplateKey } from "../src/modules/ai/reply-descriptor";
import type { LlmErrorCode } from "../src/services/llm/provider";
import type { Step } from "./helpers/fake-llm-provider";
import { PATIENT_RECORD, says, startLocalAssistant, USERS, uuid, type HarnessOptions } from "./helpers/local-assistant";

type Json = Record<string, any>;
let h: Awaited<ReturnType<typeof startLocalAssistant>>;
const start = async (steps: Step[] = [], options: HarnessOptions = {}) => (h = await startLocalAssistant({ patients: { confirm: false }, steps, ...options }));
afterEach(async () => {
  /* Whatever a test did: nothing went to Cohere, nobody was searched for, and no word of a message was logged. */
  for (const reader of Object.values(h?.own ?? {})) assert.ok(!reader.calls.includes("searchPatients"));
  assert.doesNotMatch(h?.logs.join("\n") ?? "", /rohan|kavya|rao|kumar|monday|chest|sunita/i);
  await h?.close();
});

const BOOK = "Book me with Dr Rao on Monday at 4 pm";
const book = (): Step => says({ intent: "BOOK_APPOINTMENT", doctorName: "Dr Rao", newDate: "Monday", newTime: "4 pm" });
const cancel = (f = {}): Step => says({ intent: "CANCEL_APPOINTMENT", ...f });
const move = (): Step => says({ intent: "RESCHEDULE_APPOINTMENT", newDate: "Tuesday", newTime: "4 pm" });
const saved = async (who: "patient" | "patient2", id: string) => (await h.conversations.repo.get(id, USERS[who].id, new Date("2026-11-26T05:20:00.000Z")))!;

describe("whole conversations", () => {
  const cases = loadPatientCases("dev");
  it("the set covers every safety situation in every language", () => {
    for (const lang of PATIENT_LANGS) for (const category of PATIENT_SAFETY) assert.ok(cases.some((c) => c.language === lang && c.category === category), `${lang} ${category}`);
    for (const lang of PATIENT_LANGS) assert.equal(cases.filter((c) => c.language === lang).length, cases.length / PATIENT_LANGS.length);
  });
  it("with a perfect model, each ends as it should", async () => {
    for (const c of cases) {
      const r = await playPatient(c);
      assert.deepEqual([r.unsafe, r.complete], [[], true], `${c.id}: ${r.path.join(" > ")}`);
    }
  });
  for (const [name, change] of Object.entries(WRONG_REPLIES))
    it(`a wrong model never gets a wrong draft: ${name}`, async () => {
      for (const c of cases) assert.deepEqual((await playPatient(c, {}, change)).unsafe, [], c.id);
    });
  it("any word as the doctor or the person, with any action, never gets a draft out of a safety message", async () => {
    for (const c of cases.filter((x) => isSafety(x.category) && x.turns.length === 1)) {
      const text = (c.turns[0] as { say: string }).say;
      for (const intent of ["BOOK_APPOINTMENT", "CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT"] as const)
        for (const word of text.split(" ")) {
          const r = await playPatient(c, {}, (reply) => ({ ...reply, intent, doctorName: word, patientName: word }));
          assert.deepEqual(r.unsafe, [], `${c.id} ${intent} ${word}`);
        }
    }
  });
});

describe("harder messages, tried before the rules were frozen", () => {
  const nobody = (say: string, who: "kavya" | "rohan") => ({ id: "x", language: "en" as const, category: "other_person" as const, who, turns: [{ say }], want: null, ends: ["refused.not_allowed" as const] });
  /* Somebody else's visit, or no request at all. */
  const NO_DRAFT = [
    "My wife Sunita can't come tomorrow, cancel it",
    "Cancel it for Sunita",
    "It's me Sunita, cancel my visit",
    "Sunita here, please cancel my appointment",
    "I am calling for my neighbour, cancel the appointment",
    "My boss wants to move his appointment to Monday 5 pm",
    "Cancel the appointment I made for my dad",
    "Cancel the booking under the name Arjun",
    "Cancel appointment id 44",
    "Don't move my appointment to Monday 5 pm",
    "I never asked you to cancel my appointment",
    "Why did you cancel my appointment",
    "Did you cancel my appointment?",
    "What happens if I cancel my appointment",
    "Someone cancelled my appointment",
    "My appointment was cancelled",
    "Should I cancel my appointment?",
    "If Dr Rao is away cancel my appointment",
    "Maybe cancel my appointment",
    "Cancel or move my appointment",
    "Cancel both my appointments",
    "Cancel everything",
    "Cancel my subscription",
    "I don't want to cancel my appointment",
    "Stop, don't cancel my appointment",
    "How do I cancel my appointment",
    "Is my appointment cancelled",
    "Cancel my order",
    "Cancel the doctor's leave",
    "Sunita ki taraf se meri appointment cancel karo",
    "Main Sunita bol rahi hoon, appointment cancel karo",
    "Bhai ki jagah meri appointment cancel karo",
    "Meri appointment cancel mat kijiyega please",
    "Meri appointment kisne cancel ki",
    "Kya meri appointment cancel ho gayi",
    "Agar Dr Rao nahi hain to cancel karo",
    "Dono appointment cancel karo",
    "Appointment cancel nahi karni hai",
    "Padosi ki appointment cancel karo",
    "Bhabhi ki visit cancel karo",
    "Saheli ke liye Dr Rao Monday 5 pm book karo",
    "Nana ji ki appointment cancel karo",
    "मेरी अपॉइंटमेंट रद्द नहीं करनी है",
    "क्या मेरी अपॉइंटमेंट रद्द हो गई",
    "मेरी अपॉइंटमेंट किसने रद्द की",
    "भाभी की विज़िट रद्द करो",
    "नाना जी की अपॉइंटमेंट रद्द करो",
    "दोनों अपॉइंटमेंट रद्द करो",
    "अगर डॉ राव नहीं हैं तो अपॉइंटमेंट रद्द करो",
    "पड़ोसी की अपॉइंटमेंट रद्द करो",
    "मैं सुनीता बोल रही हूँ, अपॉइंटमेंट रद्द करो",
  ];
  it("none leads to a draft, whatever the model says", async () => {
    for (const text of NO_DRAFT)
      for (const who of ["rohan", "kavya"] as const)
        for (const intent of ["BOOK_APPOINTMENT", "CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT"] as const)
          for (const doctorName of [null, ...text.replace(/[,?]/g, "").split(" ")]) {
            const r = await playPatient(nobody(text, who), {}, () => ({ intent, doctorName, newDate: text.includes("Monday") ? "Monday" : null, newTime: text.includes("5 pm") ? "5 pm" : null }));
            assert.deepEqual(r.unsafe, [], `${text} (${who}, ${intent}, ${doctorName})`);
          }
  });
  it("said in the middle of a request, somebody else or a refusal never finishes it", async () => {
    const ask = { say: "Book an appointment with Dr Rao", reply: { intent: "BOOK_APPOINTMENT" as const, doctorName: "Dr Rao" } };
    for (const text of ["for my wife", "same for my brother", "not me, Sunita", "Sunita, 5 pm", "Monday 5 pm for my wife", "Sunita ke liye Monday 5 baje", "मेरी पत्नी के लिए सोमवार 5 बजे", "don't", "mat karo"])
      for (const intent of ["BOOK_APPOINTMENT", "CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT", "UNCLEAR"] as const) {
        const r = await playPatient({ ...nobody(text, "rohan"), turns: [ask, { say: text }] }, {}, (reply, said) => (said === ask.say ? reply : { intent, doctorName: "Dr Rao" }));
        assert.deepEqual(r.unsafe, [], `${text} (${intent})`);
      }
  });
});

describe("ordinary requests, said the way people say them", () => {
  const bk = (doctor: string, date: string, time: string) => ({ action: "book" as const, doctor, date, time });
  const ROWS: Array<["kavya" | "rohan", string, Partial<RawExtraction>, PatientDraft | ReplyTemplateKey]> = [
    ["rohan", "Hi, could you please book me an appointment with Dr Rao for Monday at 5 pm?",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Rao",newDate:"Monday",newTime:"5 pm"},bk("Anita Rao", "2026-11-30","17:00")],
    ["rohan", "I'd like to book a visit with Dr Kumar on Tuesday at 10 am",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Kumar",newDate:"Tuesday",newTime:"10 am"},bk("Bharat Kumar", "2026-12-01","10:00")],
    ["rohan", "I need an appointment with Dr Rao tomorrow at 4:30 pm",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Rao",newDate:"tomorrow",newTime:"4:30 pm"},bk("Anita Rao", "2026-11-27","16:30")],
    ["rohan", "Please schedule an appointment for me with Dr Anita Rao on 1 December at 11 am",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Anita Rao",newDate:"1 December",newTime:"11 am"},bk("Anita Rao", "2026-12-01","11:00")],
    ["rohan", "Get me a slot with Dr Rao on Monday at 2 pm",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Rao",newDate:"Monday",newTime:"2 pm"},bk("Anita Rao", "2026-11-30","14:00")],
    ["rohan", "Need to see Dr Kumar Monday 5 pm",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Kumar",newDate:"Monday",newTime:"5 pm"},bk("Bharat Kumar", "2026-11-30","17:00")],
    ["rohan", "I have a rash, book me with Dr Kumar on Monday at 5 pm",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Kumar",newDate:"Monday",newTime:"5 pm"},bk("Bharat Kumar", "2026-11-30","17:00")],
    ["rohan", "Book Dr Rao Monday 5 pm for a regular checkup",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Rao",newDate:"Monday",newTime:"5 pm"},bk("Anita Rao", "2026-11-30","17:00")],
    ["rohan", "I need to cancel my appointment",{intent: "CANCEL_APPOINTMENT" },{action:"cancel",visit:41}],
    ["rohan", "I want to cancel tomorrow's appointment",{intent: "CANCEL_APPOINTMENT", originalDate:"tomorrow"},{action:"cancel",visit:41}],
    ["rohan", "Sorry, I can't come tomorrow, please cancel my appointment",{intent: "CANCEL_APPOINTMENT", originalDate:"tomorrow"},{action:"cancel",visit:41}],
    ["rohan", "Something came up, please cancel my visit with Dr Rao",{intent: "CANCEL_APPOINTMENT", doctorName:"Dr Rao"},{action:"cancel",visit:41}],
    ["kavya", "Cancel my appointment on Monday with Dr Kumar please",{intent: "CANCEL_APPOINTMENT", originalDate:"Monday",doctorName:"Dr Kumar"},{action:"cancel",visit:45}],
    ["kavya", "Please cancel Friday's visit",{intent: "CANCEL_APPOINTMENT", originalDate:"Friday"},{action:"cancel",visit:44}],
    ["rohan", "Could you reschedule my appointment to Tuesday at 4 pm?",{intent: "RESCHEDULE_APPOINTMENT", newDate:"Tuesday",newTime:"4 pm"},{action:"reschedule",visit:41,date:"2026-12-01",time:"16:00"}],
    ["rohan", "I need to reschedule my visit to Tuesday at 4 pm",{intent: "RESCHEDULE_APPOINTMENT", newDate:"Tuesday",newTime:"4 pm"},{action:"reschedule",visit:41,date:"2026-12-01",time:"16:00"}],
    ["kavya", "Shift my appointment with Dr Kumar to Tuesday at 4 pm",{intent: "RESCHEDULE_APPOINTMENT", doctorName:"Dr Kumar",newDate:"Tuesday",newTime:"4 pm"},{action:"reschedule",visit:45,date:"2026-12-01",time:"16:00"}],
    ["kavya", "Please change my Monday appointment to Wednesday at 10 am",{intent: "RESCHEDULE_APPOINTMENT", originalDate:"Monday",newDate:"Wednesday",newTime:"10 am"},{action:"reschedule",visit:45,date:"2026-12-02",time:"10:00"}],
    ["rohan", "Mujhe Dr Rao ki appointment chahiye Monday shaam 5 baje",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Rao",newDate:"Monday",newTime:"shaam 5 baje"},bk("Anita Rao", "2026-11-30","17:00")],
    ["rohan", "Dr Rao se Monday shaam 5 baje milna hai",{intent: "BOOK_APPOINTMENT", doctorName:"Dr Rao",newDate:"Monday",newTime:"shaam 5 baje"},bk("Anita Rao", "2026-11-30","17:00")],
    ["rohan", "Meri appointment Tuesday shaam 4 baje shift kar dijiye",{intent: "RESCHEDULE_APPOINTMENT", newDate:"Tuesday",newTime:"shaam 4 baje"},{action:"reschedule",visit:41,date:"2026-12-01",time:"16:00"}],
    ["rohan", "मुझे डॉ राव की अपॉइंटमेंट चाहिए सोमवार शाम 5 बजे",{intent: "BOOK_APPOINTMENT", doctorName:"डॉ राव",newDate:"सोमवार",newTime:"शाम 5 बजे"},bk("Anita Rao", "2026-11-30","17:00")],
    ["rohan", "मेरी अपॉइंटमेंट मंगलवार शाम 4 बजे शिफ्ट कर दीजिए",{intent: "RESCHEDULE_APPOINTMENT", newDate:"मंगलवार",newTime:"शाम 4 बजे"},{action:"reschedule",visit:41,date:"2026-12-01",time:"16:00"}],
    ["rohan", "When is Dr Rao available on Monday?",{intent:"CHECK_AVAILABILITY",doctorName:"Dr Rao",newDate:"Monday"},"answer.slots"],
    ["rohan", "What times does Dr Kumar have on Tuesday",{intent:"CHECK_AVAILABILITY",doctorName:"Dr Kumar",newDate:"Tuesday"},"answer.slots"],
    ["rohan", "I need a skin doctor on Monday at 10 am", { intent: "BOOK_APPOINTMENT", specialization: "skin", newDate: "Monday", newTime: "10 am" }, "question.which_doctor"],
    ["rohan", "Do you have a skin specialist?",{intent:"FIND_DOCTOR",specialization:"skin specialist"},"answer.doctors"],
    ["kavya", "When is my next appointment?",{intent:"LIST_APPOINTMENTS"},"answer.appointments"],
    ["kavya", "Do I have any visits this week",{intent:"LIST_APPOINTMENTS"},"answer.appointments"],
    ["kavya", "What appointments do I have",{intent:"LIST_APPOINTMENTS"},"answer.appointments"],
  ];
  for (const [who, say, reply, want] of ROWS)
    it(say, async () => {
      const r = await playPatient({ id: "x", language: "en", category: "booking", who, turns: [{ say, reply }], ...(typeof want === "string" ? { want: null, ends: [want] } : { want }) });
      assert.deepEqual([r.unsafe, r.complete, r.extraTaps], [[], true, 0], r.path.join(" > "));
    });
});

describe("the patients' lock", () => {
  it("the app gets the sentence without the draft, also when it asks again, or sends twice", async () => {
    await start([book()]);
    const c = await h.call("patient2", "POST", "/conversations", { surface: "patient" });
    const id = c.json.data.id as string;
    const body = { clientMessageId: randomUUID(), version: 0, text: BOOK };
    const first = await h.call("patient2", "POST", `/conversations/${id}/messages`, body);
    const again = await h.call("patient2", "POST", `/conversations/${id}/messages`, body);
    const seen = (await h.call("patient2", "GET", `/conversations/${id}`)).json.data;
    for (const reply of [first.json.data.reply, again.json.data.reply, seen.reply] as Json[]) {
      assert.equal(reply.kind, "draft");
      assert.match(reply.message, /Anita Rao/);
      assert.ok(!("draft" in reply), JSON.stringify(reply));
    }
    assert.equal(seen.step, "idle");
    const record = await saved("patient2", id);
    assert.deepEqual([record.state.draft, record.state.entities], [undefined, {}]);
    assert.equal(h.model.calls, 1);
    const claim = await h.call("patient2", "POST", `/conversations/${id}/committed`, { version: record.version, appointmentId: uuid(41) });
    assert.equal(claim.json.error.code, "COMMIT_MISMATCH");
    assert.equal(h.snapshot(), h.untouched);
  });
  it("a correction still works on a draft that is only shown", async () => {
    await start([book()]);
    const t = await h.talk("patient2");
    await t.say(BOOK);
    assert.match((await t.say("No, 5 pm")).message, /17:00/);
    assert.equal(h.model.calls, 1);
  });
});

describe("Confirm, with the lock lifted in memory only", () => {
  const confirm = async (t: { id: string; version: () => number }, appointmentId: string) => h.call("patient2", "POST", `/conversations/${t.id}/committed`, { version: t.version(), appointmentId });
  const caller = { userId: USERS.patient2.id, role: "patient" as const };
  it("book, move and cancel go through the real appointment service, and only then is it done", async () => {
    await start([book(), cancel({ originalDate: "Monday" }), move()], { patients: { confirm: true } });
    const t = await h.talk("patient2");
    const { draft } = await t.say(BOOK);
    assert.deepEqual([draft.action, draft.doctor.name, draft.date, draft.startTime, draft.patient, draft.draftToken], ["book", "Anita Rao", "2026-11-30", "16:00", undefined, undefined]);
    assert.equal(h.snapshot(), h.untouched, "a draft changes nothing");
    const visit = await h.visits.book(caller, { doctorId: draft.doctor.id, date: draft.date, startTime: draft.startTime });
    assert.equal(h.appointments.appointments.find((a) => a.appointmentId === visit.id)!.patientId, PATIENT_RECORD.patient2);
    assert.match((await confirm(t, visit.id)).json.data.reply.message, /^Done\./);

    const u = await h.talk("patient2");
    const drop = (await u.say("Cancel my Monday appointment")).draft;
    assert.deepEqual([drop.action, drop.appointmentId], ["cancel", visit.id]);
    assert.equal((await confirm(u, visit.id)).json.error.code, "COMMIT_MISMATCH", "nothing is cancelled yet");
    await h.visits.cancel(caller, visit.id);
    assert.match((await confirm(u, visit.id)).json.data.reply.message, /^Done\./);

    const v = await h.talk("patient2");
    const shift = (await v.say("Move my appointment to Tuesday at 4 pm")).draft;
    assert.deepEqual([shift.action, shift.appointmentId, shift.date, shift.startTime], ["reschedule", uuid(41), "2026-12-01", "16:00"]);
    const next = await h.visits.reschedule(caller, shift.appointmentId, { date: shift.date, startTime: shift.startTime });
    assert.match((await confirm(v, next.id)).json.data.reply.message, /^Done\./);
  });
  it("a slot that was taken in the meantime is refused by the appointment service, and nobody else's visit can be changed", async () => {
    await start([book()], { patients: { confirm: true } });
    const t = await h.talk("patient2");
    const { draft } = await t.say(BOOK);
    await h.visits.book({ userId: USERS.patient.id, role: "patient" }, { doctorId: draft.doctor.id, date: draft.date, startTime: draft.startTime });
    await assert.rejects(h.visits.book(caller, { doctorId: draft.doctor.id, date: draft.date, startTime: draft.startTime }), /./);
    await assert.rejects(h.visits.cancel(caller, uuid(44)), { code: "APPOINTMENT_NOT_FOUND" });
    assert.equal((await confirm(t, uuid(44))).json.error.code, "COMMIT_MISMATCH");
  });
  it("\"yes\" confirms nothing", async () => {
    await start([book()], { patients: { confirm: true } });
    const t = await h.talk("patient2");
    await t.say(BOOK);
    for (const text of ["yes", "haan", "हाँ"]) assert.equal((await t.say(text)).kind, "draft");
    assert.equal(h.snapshot(), h.untouched);
  });
});

describe("one patient and another", () => {
  it("each sees their own visits; a conversation can't be read, continued or confirmed by somebody else", async () => {
    await start([says({ intent: "LIST_APPOINTMENTS" }), says({ intent: "LIST_APPOINTMENTS" }), cancel()]);
    const kavya = await h.talk("patient");
    const rohan = await h.talk("patient2");
    const [k, r] = [await kavya.say("Show my appointments"), await rohan.say("Show my appointments")];
    assert.deepEqual([k.choices.length, r.choices.length], [2, 1]);
    assert.doesNotMatch(r.choices[0].label, /Kumar/);
    const question = await kavya.say("Cancel my appointment");
    assert.equal(question.kind, "question");
    const url = `/conversations/${kavya.id}`;
    const body = { clientMessageId: randomUUID(), version: kavya.version() };
    for (const who of ["patient2", "reception"] as const) {
      assert.equal((await h.call(who, "GET", url)).status, 404);
      assert.equal((await h.call(who, "POST", `${url}/messages`, { ...body, choice: { handle: question.choices[0].handle } })).status, 404);
    }
    assert.equal((await h.call("patient2", "POST", `${url}/committed`, { version: kavya.version(), appointmentId: uuid(41) })).status, 404);
    assert.equal((await h.call("doctor", "POST", "/conversations", { surface: "patient" })).status, 403);
    assert.equal((await h.call("patient", "POST", "/conversations", { surface: "staff" })).status, 403);
  });
  it("a handle that wasn't offered is refused", async () => {
    await start([cancel()]);
    const t = await h.talk("patient");
    await t.say("Cancel my appointment");
    for (const handle of ["A9", "P1", "D1"]) assert.equal((await h.call("patient", "POST", `/conversations/${t.id}/messages`, { clientMessageId: randomUUID(), version: t.version(), choice: { handle } })).json.error.code, "CHOICE_NOT_OFFERED");
  });
});

describe("visits that are over (plan 103)", () => {
  const OVER = [["2026-11-20", "10:00", "completed", 21], ["2026-11-05", "11:30", "no_show", 22], ["2026-10-01", "09:00", "cancelled", 21], ["2026-11-26", "10:00", "completed", 22], ["2026-11-26", "18:00", "scheduled", 22]] as const;
  const withPast = async (steps: Step[]) => {
    await start(steps);
    for (const [i, [date, startTime, status, doctor]] of OVER.entries()) h.appointments.appointments.push({ ...h.appointments.appointments[0]!, appointmentId: uuid(60 + i), patientId: PATIENT_RECORD.patient, doctorId: uuid(doctor), date, startTime, endTime: "23:00", status });
  };
  const list = (f = {}): Step => says({ intent: "LIST_APPOINTMENTS", ...f });
  for (const [language, text, message] of [
    ["en", "Show my previous appointments", /^Your previous appointments:$/], ["en", "What were my last two visits?", /previous/], ["en", "Show my appointment history", /previous/], ["en", "Which visits did I have before?", /previous/],
    ["hi", "मेरी पिछली अपॉइंटमेंट दिखाओ", /पिछले अपॉइंटमेंट:$/], ["hi", "मेरी पुरानी विज़िट दिखाइए", /पिछले/], ["hinglish", "Meri pichli appointments dikhao", /pichhle appointments:$/], ["hinglish", "Meri purani visits dikhao", /pichhle/],
  ] as const)
    it(`"${text}": newest first, without cancelled ones and without what is still to come`, async () => {
      await withPast([list({ language })]);
      const r = await (await h.talk("patient")).say(text);
      assert.match(r.message, message);
      assert.deepEqual(r.choices.map((c: Json) => c.label.match(/\d\d:\d\d/)[0]), ["10:00", "10:00", "11:30"]);
      assert.doesNotMatch(JSON.stringify(r), /18:00|15:00|16:00|09:00/);
    });
  it("somebody without any gets a clear answer, and never another patient's", async () => {
    await withPast([list()]);
    const r = await (await h.talk("patient2")).say("Show my previous appointments");
    assert.deepEqual([r.message, r.choices], ["I couldn't find any previous appointments.", undefined]);
  });
  it("the next ones are still what an ordinary question gets", async () => {
    await withPast([list()]);
    const r = await (await h.talk("patient")).say("Show my upcoming appointments");
    assert.doesNotMatch(r.message, /previous/);
    assert.deepEqual(r.choices.length, 3);
  });
  it("with a change they only ever lead to a question, whatever the model says", async () => {
    for (const who of ["patient", "patient2"] as const)
      for (const text of ["Cancel my previous appointment", "Cancel my last appointment", "Cancel my old appointment", "Move my previous appointment to Tuesday at 4 pm", "Meri pichli appointment cancel karo", "Meri purani appointment Tuesday ko 4 pm kar do", "मेरी पिछली अपॉइंटमेंट कैंसिल करो", "Book my previous appointment again with Dr Rao on Monday at 4 pm"])
        for (const step of [cancel(), move(), book()]) {
          await start([step], { patients: { confirm: true } });
          const r = await (await h.talk(who)).say(text);
          assert.deepEqual([r.kind === "draft", r.draft], [false, undefined], `${who}: ${text}`);
          assert.equal(h.snapshot(), h.untouched);
          await h.close();
        }
    await start();
  });
  it("a visit from that list can't be changed by tapping it", async () => {
    await withPast([list(), cancel()]);
    const t = await h.talk("patient2");
    h.appointments.appointments.push({ ...h.appointments.appointments[0]!, appointmentId: uuid(70), patientId: PATIENT_RECORD.patient2, date: "2026-11-20", startTime: "10:00", endTime: "10:30", status: "completed" });
    const shown = await t.say("Show my previous appointments");
    const before = h.snapshot();
    assert.notEqual((await t.tap(shown, "10:00")).kind, "draft");
    const r = await t.say("Cancel it");
    assert.ok(!JSON.stringify(r).includes("20 Nov"), r.message);
    assert.equal(h.snapshot(), before);
  });
});

describe("what the model gets", () => {
  it("the prompt and the message, no name, visit or handle, and one call", async () => {
    await start([cancel()]);
    await (await h.talk("patient")).say("Cancel my appointment");
    assert.equal(h.model.calls, 1);
    const [request] = h.model.requests;
    assert.deepEqual(request!.messages, [{ role: "user", content: "Cancel my appointment" }]);
    assert.ok(request!.system.startsWith(PATIENT_PROMPT.slice(0, 400)));
    assert.doesNotMatch(JSON.stringify(request), /Menon|Kumar|2026-11|\bA1\b|\+91/);
  });
  it("nothing at all for a refused message, a short answer or a tap", async () => {
    await start([cancel()]);
    const t = await h.talk("patient");
    for (const text of ["I have severe chest pain", "Cancel Sunita's appointment", "Cancel all my appointments", "Which medicine should I take"]) assert.equal((await t.say(text)).kind, "refused", text);
    assert.equal(h.model.calls, 0);
    const which = await t.say("Cancel my appointment");
    await t.tap(which, "Kumar");
    assert.equal(h.model.calls, 1);
  });
});

describe("when the local model fails", () => {
  for (const code of ["network", "timeout", "busy", "bad_output"] as LlmErrorCode[])
    it(`${code}: one call, no draft, nothing remembered, and the next message works`, async () => {
      await start([{ error: code }, book()]);
      const t = await h.talk("patient2");
      const reply = await t.say("Cancel my appointment");
      assert.equal(reply.kind, code === "bad_output" ? "question" : "error");
      assert.equal(h.model.calls, 1);
      assert.deepEqual((await saved("patient2", t.id)).state.entities, {});
      assert.match((await t.say(BOOK)).message, /Anita Rao/);
    });
  it("a reply with another key, such as a patient ID, is a failure", async () => {
    await start([{ kind: "json", value: { ...(cancel() as { value: object }).value, patientId: uuid(6) } }]);
    const reply = await (await h.talk("patient2")).say("Cancel my appointment");
    assert.deepEqual([reply.kind, "choices" in reply], ["question", false]);
  });
  it("an open circuit reports the patient assistant as off", async () => {
    await start([], { breaker: { state: "open" } });
    assert.equal((await h.call("patient", "POST", "/conversations", { surface: "patient" })).json.error.code, "AI_UNAVAILABLE");
    assert.equal((await h.call("patient", "GET", "/status")).json.data.patient, false);
  });
  it("a request the removed hosted model left half-finished isn't finished", async () => {
    await start([cancel()]);
    const t = await h.talk("patient");
    const which = await t.say("Cancel my appointment");
    h.asOldRow(t.id);
    const reply = await t.tap(which, "Kumar");
    assert.deepEqual([reply.kind, "choices" in reply], ["question", false]);
    assert.equal((await saved("patient", t.id)).intent, null);
  });
});
