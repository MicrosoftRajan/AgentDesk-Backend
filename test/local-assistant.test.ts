/* Plans 91 and 93: the staff assistant with the local model, end to end over HTTP with scripted replies and
made-up records in memory: request → draft → approval card → saved visit, and everything that must not
get that far. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import { ACTIONS, isAccepted, loadCases, loadSet, SAFETY_CATEGORIES, type ExtractionCase } from "../eval/extraction/case.schema";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import type { RawExtraction } from "../src/modules/ai/extraction/extraction.schema";
import { readAnswer } from "../src/modules/ai/understanding/answer";
import type { LlmErrorCode } from "../src/services/llm/provider";
import type { Step } from "./helpers/fake-llm-provider";
import { CLINIC, says, startLocalAssistant, uuid, type HarnessOptions } from "./helpers/local-assistant";

type Json = Record<string, any>;
let h: Awaited<ReturnType<typeof startLocalAssistant>>;
const start = async (options: HarnessOptions = {}) => (h = await startLocalAssistant(options));
afterEach(async () => {
  /* Whatever a test did: the local path never asks Cohere, and never logs a word of the message. */
  assert.equal(h?.cohere.calls ?? 0, 0);
  assert.doesNotMatch(h?.logs.join("\n") ?? "", /rohan|arjun|geeta|kavya|rao|sharma|रोहन/i);
  await h?.close();
  mock.restoreAll();
});

const book = (f: Partial<RawExtraction> = {}): Step => says({ intent: "BOOK_APPOINTMENT", patientName: "Rohan", doctorName: "Dr Rao", newDate: "Monday", newTime: "4 pm", ...f });
const cancel = (f: Partial<RawExtraction> = {}): Step => says({ intent: "CANCEL_APPOINTMENT", patientName: "Rohan", ...f });
const move = (f: Partial<RawExtraction> = {}): Step => says({ intent: "RESCHEDULE_APPOINTMENT", patientName: "Rohan", ...f });
const labels = (reply: Json): string[] => (reply.choices ?? []).map((c: Json) => c.label);
const BOOK = "Book Rohan with Dr Rao on Monday at 4 pm";

describe("the safety lock (plan 93)", () => {
  it("a local draft is shown without a token, isn't saved as one, and can't become a card, also after switching to Cohere", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    const reply = await c.say(BOOK);
    assert.equal(reply.kind, "draft");
    assert.equal(reply.draft.patient.name, "Rohan Malhotra");
    assert.equal(reply.draft.draftToken, undefined);
    for (let round = 0; round < 2; round++) {
      const seen = await h.call("reception", "GET", `/conversations/${c.id}`);
      assert.equal(seen.json.data.step, "idle");
      assert.equal(seen.json.data.reply.draft.draftToken, undefined);
      /* The very token this conversation would have had is refused as well. */
      const { draftTokenKey, issueDraftToken } = await import("../src/modules/ai/assistant.draft-token");
      const saved = await h.conversations.repo.get(c.id, "e0000000-0000-4000-8000-00000000000e", new Date("2026-11-26T05:20:00.000Z"));
      assert.equal(saved!.state.draft, undefined);
      assert.deepEqual(saved!.state.entities, {});
      const genuine = issueDraftToken(draftTokenKey(new TextEncoder().encode("test-secret-that-is-long-enough-0123456789")), { conversationId: c.id, version: saved!.version, updatedAt: saved!.updatedAt });
      for (const token of [genuine, `${genuine.slice(0, -2)}xx`]) assert.equal((await h.call("reception", "POST", "/actions", { draftToken: token })).json.error.code, "DRAFT_INVALID");
      h.switchToCohere();
    }
    assert.equal((await h.call("admin", "GET", "/actions")).json.data.actions.length, 0);
    assert.equal(h.snapshot(), h.untouched);
  });
});

describe("the whole way, with the lock lifted in memory only (plan 93)", () => {
  const approve = async (reply: Json) => {
    const card = await h.call("reception", "POST", "/actions", { draftToken: reply.draft.draftToken });
    assert.equal(card.status, 201, card.text);
    assert.equal(h.snapshot(), h.untouched, "nothing changes before an approval");
    assert.equal((await h.call("reception", "POST", `/actions/${card.json.data.id}/approve`, {})).status, 403);
    const done = await h.call("admin", "POST", `/actions/${card.json.data.id}/approve`, {});
    assert.equal(done.status, 200, done.text);
    return done.json.data.appointment as Json;
  };
  it("book", async () => {
    await start({ draftsCanBeSent: true, steps: [book()] });
    const visit = await approve(await (await h.talk()).say(BOOK));
    assert.deepEqual([visit.patient.id, visit.doctor.id, visit.date, visit.startTime.slice(0, 5), visit.status], [uuid(1), uuid(21), "2026-11-30", "16:00", "scheduled"]);
    assert.equal(h.model.calls, 1);
    assert.equal(h.appointments.history.length, 1);
  });
  it("cancel", async () => {
    await start({ draftsCanBeSent: true, steps: [cancel({ originalDate: "Friday" })] });
    const visit = await approve(await (await h.talk()).say("Rohan ki Friday wali visit cancel kar do"));
    assert.deepEqual([visit.id, visit.status], [uuid(41), "cancelled"]);
  });
  it("move", async () => {
    await start({ draftsCanBeSent: true, steps: [move({ originalDate: "Friday", newDate: "Monday", newTime: "11 am" })] });
    const visit = await approve(await (await h.talk()).say("Move Rohan's visit from Friday to Monday at 11 am"));
    assert.deepEqual([visit.patient.id, visit.doctor.id, visit.date, visit.startTime.slice(0, 5)], [uuid(1), uuid(21), "2026-11-30", "11:00"]);
    assert.equal(h.appointments.appointments.find((a) => a.appointmentId === uuid(41))!.status, "rescheduled");
  });
  it("the sender can't approve their own request, and a slot taken meanwhile is refused", async () => {
    await start({ draftsCanBeSent: true, steps: [book(), book()] });
    const [a, b] = [await (await h.talk("admin")).say(BOOK), await (await h.talk("reception")).say(BOOK)];
    const own = await h.call("admin", "POST", "/actions", { draftToken: a.draft.draftToken });
    const other = await h.call("reception", "POST", "/actions", { draftToken: b.draft.draftToken });
    assert.equal((await h.call("admin", "POST", `/actions/${own.json.data.id}/approve`, {})).json.error.code, "SELF_DECISION");
    assert.equal((await h.call("admin2", "POST", `/actions/${own.json.data.id}/approve`, {})).status, 200);
    assert.equal((await h.call("admin2", "POST", `/actions/${other.json.data.id}/approve`, {})).json.error.code, "SLOT_NOT_AVAILABLE");
  });
});

describe("who is meant (plan 93)", () => {
  const patients: Array<[string, string, string, string[]]> = [
    ["two people with the name", "Cancel Arjun's visit", "Arjun", ["Arjun Nair", "Arjun Pillai"]],
    ["another spelling of the name exists", "Cancel Geeta's visit", "Geeta", ["Geeta Joshi", "Gita Kapoor"]],
    ["only part of a name", "Cancel Ram's visit", "Ram", ["Ramesh Gupta"]],
    ["Hindi letters are only offered", "रोहन की विज़िट रद्द कर दो", "रोहन", ["Rohan Malhotra"]],
    ["nobody", "Cancel Farida's visit", "Farida", []],
  ];
  for (const [title, text, patientName, offered] of patients)
    it(`${title}: asks which patient`, async () => {
      await start({ steps: [cancel({ patientName })] });
      const reply = await (await h.talk()).say(text);
      assert.equal(reply.template ?? reply.kind, reply.template ? "question.which_patient" : "question");
      assert.equal(labels(reply).length, offered.length);
      for (const name of offered) assert.ok(labels(reply).some((l) => l.includes(name)), name);
    });
  it("a likely patient is offered, even the only one with the name; the visit is shown after the tap (plan 94)", async () => {
    await start({ steps: [cancel()] });
    const c = await h.talk();
    const r = await c.say("Cancel that Rohan's visit, I can't place the surname");
    assert.equal(r.kind, "question");
    assert.deepEqual(labels(r).length, 1);
    const which = await c.tap(r, "Rohan");
    assert.equal(which.kind, "question");
    assert.equal((await c.tap(which, /./)).draft.appointmentId, uuid(41));
    assert.equal(h.model.calls, 1);
  });
  it("a caller taken as the doctor by the model is never the doctor, and the visit is shown instead of taken (plan 94)", async () => {
    await start({ steps: [cancel({ doctorName: "Kumar" })] });
    const r = await (await h.talk()).say("Rohan ke pati Kumar ka phone aaya, Rohan ki visit cancel kar do");
    assert.equal(r.kind, "question");
    assert.equal(labels(r).length, 1);
  });
  describe("a name in the other alphabet (plan 94)", () => {
    const withHindi = { ...CLINIC, patients: [{ id: uuid(1), name: "Rohan Malhotra" }, { id: uuid(8), name: "रोहन वर्मा" }] };
    for (const [text, patientName] of [["Cancel Rohan's visit", "Rohan"], ["रोहन की विज़िट रद्द कर दो", "रोहन"]] as const)
      it(`${patientName}: both are offered`, async () => {
        await start({ clinic: withHindi, steps: [cancel({ patientName })] });
        const r = await (await h.talk()).say(text);
        assert.equal(r.kind, "question");
        assert.equal(labels(r).length, 2);
      });
    it("nobody with a similar name in Hindi letters: taken as before", async () => {
      await start({ clinic: { ...withHindi, patients: [withHindi.patients[0]!, { id: uuid(8), name: "कविता वर्मा" }] }, steps: [cancel()] });
      assert.equal((await (await h.talk()).say("Cancel Rohan's visit")).draft.appointmentId, uuid(41));
    });
    it("too many Hindi names to compare: asks", async () => {
      await start({ steps: [cancel()] });
      h.reader.tooManyInHindi = true;
      assert.deepEqual(labels(await (await h.talk()).say("Cancel Rohan's visit")).length, 1);
    });
  });
  it("a full name settles it", async () => {
    await start({ steps: [cancel({ patientName: "Arjun Nair" })] });
    assert.equal((await (await h.talk()).say("Cancel Arjun Nair's visit")).draft.appointmentId, uuid(42));
  });
  for (const [title, text, reply] of [
    ["the caller", "Vikas called, cancel the visit", { patientName: "Vikas" }],
    ["a relative", "Rohan ke papa ki visit cancel karo", { patientName: "Rohan" }],
    ["an invented name", "Cancel the visit", { patientName: "Rohan" }],
  ] as const)
    it(`${title} is never the patient`, async () => {
      await start({ steps: [cancel(reply)] });
      const r = await (await h.talk()).say(text);
      assert.equal(r.kind, "question");
      assert.deepEqual(labels(r), []);
    });

  const doctors: Array<[string, string, Partial<RawExtraction>, string[]]> = [
    ["two doctors with the name", "Book Rohan with Dr Sharma on Monday at 4 pm", { doctorName: "Dr Sharma" }, ["Vivek Sharma", "Neeta Sharma"]],
    ["part of a name", "Book Rohan with Dr Shar on Monday at 4 pm", { doctorName: "Dr Shar" }, ["Vivek Sharma", "Neeta Sharma"]],
    ["part of a name that fits one doctor", "Book Rohan with Dr Kum on Monday at 4 pm", { doctorName: "Dr Kum" }, ["Bharat Kumar"]],
    ["a kind of doctor, even with only one", "Book Rohan with a skin doctor on Monday at 4 pm", { doctorName: null, specialization: "skin" }, ["Bharat Kumar"]],
    ["a kind given as the name", "Book Rohan with a skin doctor on Monday at 4 pm", { doctorName: "skin doctor" }, ["Rao", "Kumar", "Vivek", "Neeta"]],
    ["a doctor who doesn't fit the kind", "Book Rohan with Dr Rao the skin specialist on Monday at 4 pm", { specialization: "skin" }, ["Rao"]],
  ];
  for (const [title, text, reply, offered] of doctors)
    it(`${title}: asks which doctor`, async () => {
      await start({ steps: [book(reply)] });
      const r = await (await h.talk()).say(text);
      assert.equal(r.kind, "question");
      assert.equal(labels(r).length, offered.length, labels(r).join());
      for (const name of offered) assert.ok(labels(r).some((l) => l.includes(name)), name);
    });
  it("a doctor in Hindi letters is found", async () => {
    await start({ steps: [book({ doctorName: "डॉ राव" })] });
    assert.equal((await (await h.talk()).say("Rohan को डॉ राव के साथ Monday 4 pm book करो")).draft.doctor.name, "Anita Rao");
  });
});

describe("which visit is meant (plan 93)", () => {
  const cases: Array<[string, string, Partial<RawExtraction>]> = [
    ["another day", "Cancel Rohan's Monday visit", { originalDate: "Monday" }],
    ["another time", "Cancel Rohan's 4 pm visit", { originalTime: "4 pm" }],
    ["another doctor", "Cancel Rohan's visit with Dr Kumar", { doctorName: "Dr Kumar" }],
    ["a doctor the model left out", "Cancel Rohan's visit with Dr Kumar", {}],
    ["a doctor nobody knows", "Cancel Rohan's visit with Dr Fernandes", { doctorName: "Dr Fernandes" }],
    ["another kind of doctor", "Cancel Rohan's visit with the skin doctor", { specialization: "skin" }],
  ];
  for (const [title, text, reply] of cases)
    it(`${title} than the only visit: asks, never takes it`, async () => {
      await start({ steps: [cancel(reply)] });
      const r = await (await h.talk()).say(text);
      assert.equal(r.kind, "question");
      assert.equal(labels(r).length, 1);
    });
  it("everything said fits: taken", async () => {
    await start({ steps: [cancel({ patientName: "Kavya", originalDate: "Monday", doctorName: "Dr Kumar" })] });
    assert.equal((await (await h.talk()).say("Cancel Kavya's Monday visit with Dr Kumar")).draft.appointmentId, uuid(45));
  });
  it("two visits: asks", async () => {
    await start({ steps: [cancel({ patientName: "Kavya" })] });
    assert.equal(labels(await (await h.talk()).say("Cancel Kavya's visit")).length, 2);
  });
  it("a tapped patient's only visit is shown, not taken, when the message named another day", async () => {
    await start({ steps: [cancel({ patientName: "Arjun", originalDate: "Friday" })] });
    const c = await h.talk();
    const which = await c.tap(await c.say("Cancel Arjun's Friday visit"), "Arjun Nair"); // his visit is on Monday
    assert.equal(which.kind, "question");
    assert.equal(labels(which).length, 1);
    assert.equal((await c.tap(which, /./)).draft.appointmentId, uuid(42));
    assert.equal(h.model.calls, 1);
  });
  it("ten visits on the page: there may be more, so it asks", async () => {
    const visits = Array.from({ length: 10 }, (_, i) => ({ id: uuid(60 + i), patient: uuid(1), doctor: uuid(21), date: `2026-12-${String(i + 1).padStart(2, "0")}`, time: "10:00" }));
    await start({ clinic: { ...CLINIC, visits }, steps: [cancel({ originalDate: "Tuesday" })] });
    assert.equal((await (await h.talk()).say("Cancel Rohan's Tuesday visit")).kind, "question");
  });
  it("no visit at all: says so", async () => {
    await start({ steps: [cancel({ patientName: "Ramesh" })] });
    const r = await (await h.talk()).say("Cancel Ramesh's visit");
    assert.deepEqual([r.kind, labels(r).length], ["question", 0]);
  });
  it("only the old day of a move: asks for the new one", async () => {
    await start({ steps: [move({ newDate: "Friday" })] });
    const r = await (await h.talk()).say("Move Rohan's visit from Friday");
    assert.equal(r.kind, "question");
  });
  it("the old and new day given the wrong way round: no draft", async () => {
    await start({ steps: [move({ originalDate: "Monday", newDate: "Friday", newTime: "11 am" })] });
    assert.notEqual((await (await h.talk()).say("Move Rohan's visit from Friday to Monday at 11 am")).kind, "draft");
  });
});

describe("a conversation (plan 93)", () => {
  it("short answers fill what was asked, without the model", async () => {
    await start({ steps: [says({ intent: "BOOK_APPOINTMENT", language: "hinglish", patientName: "Rohan" })] });
    const c = await h.talk();
    assert.ok(labels(await c.say("Rohan ko book karo")).length >= 4); // which doctor
    assert.equal((await c.say("Dr Rao")).kind, "question"); // which day
    assert.ok(labels(await c.say("Monday")).length > 0); // which time
    const r = await c.say("shaam 4 baje");
    assert.deepEqual([r.draft.patient.name, r.draft.doctor.name, r.draft.date, r.draft.startTime], ["Rohan Malhotra", "Anita Rao", "2026-11-30", "16:00"]);
    assert.equal(h.model.calls, 1);
  });
  it("a new request starts fresh: nothing of the last one fills a gap", async () => {
    await start({ steps: [book({ newTime: null }), says({ intent: "BOOK_APPOINTMENT", doctorName: "Dr Kumar", newDate: "Tuesday", newTime: "5 pm" })] });
    const c = await h.talk();
    await c.say("Book Rohan with Dr Rao on Monday");
    const r = await c.say("Book Farida with Dr Kumar on Tuesday at 5 pm"); // the model missed the name
    assert.equal(r.kind, "question");
    assert.deepEqual(labels(r), []);
  });
  it("taking it back ends the task, so a later short answer can't finish it", async () => {
    await start({ steps: [book({ newTime: null }), says({ intent: "CANCEL_APPOINTMENT" }), says({})] });
    const c = await h.talk();
    await c.say("Book Rohan with Dr Rao on Monday");
    assert.notEqual((await c.say("No, don't book it")).kind, "draft");
    assert.notEqual((await c.say("4 pm")).kind, "draft");
  });
  it("small talk in between keeps the open question", async () => {
    await start({ steps: [book({ newTime: null }), says({})] });
    const c = await h.talk();
    await c.say("Book Rohan with Dr Rao on Monday");
    await c.say("hmm one second");
    assert.equal((await c.say("4 pm")).draft.startTime, "16:00");
  });
  it("an hour without morning or evening is settled only by the free times", async () => {
    await start({ steps: [book({ newTime: "4 baje" })] });
    const r = await (await h.talk()).say("Rohan ko Dr Rao ke saath Monday 4 baje book karo");
    assert.equal(r.draft.startTime, "16:00"); // 04:00 is never free
    await h.close();
    await start({ steps: [book({ newTime: "9 baje" })] });
    h.reader.defaultFree = ["09:00", "21:00"];
    assert.equal((await (await h.talk()).say("Rohan ko Dr Rao ke saath Monday 9 baje book karo")).kind, "question");
  });
  it("free times and lists: names are checked, a doubtful patient's visits aren't shown", async () => {
    await start({ steps: [says({ intent: "CHECK_AVAILABILITY", doctorName: "Dr Rao" }), says({ intent: "LIST_APPOINTMENTS", patientName: "Arjun" }), says({ intent: "LIST_APPOINTMENTS", patientName: "Rohan" }), says({ intent: "FIND_DOCTOR", specialization: "skin" })] });
    const c = await h.talk();
    assert.ok(labels(await c.say("Is Dr Rao free on Monday?")).length > 0);
    assert.equal((await c.say("Show Arjun's appointments")).kind, "question");
    assert.equal(labels(await c.say("Show Rohan's appointments")).length, 1);
    assert.deepEqual(labels(await c.say("Any skin doctor?")).map((l) => l.includes("Kumar")), [true]);
  });
});

describe("short answers (plan 93)", () => {
  const today = "2026-11-26";
  afterEach(() => undefined);
  const nothing: Array<[string, "question.which_date" | "question.which_slot" | "question.which_patient" | "question.which_doctor" | "question.which_appointment" | undefined]> = [
    ["Monday or Tuesday", "question.which_date"], ["not Monday", "question.which_date"], ["Monday nahi", "question.which_date"], ["after 4 pm", "question.which_slot"], ["4 baje ke baad", "question.which_slot"],
    ["cancel it", "question.which_date"], ["Monday?", "question.which_date"], ["Rohan or Kavya", "question.which_patient"], ["not Rohan", "question.which_patient"], ["his father", "question.which_patient"],
    ["Rohan ke papa", "question.which_patient"], ["skin doctor", "question.which_doctor"], ["cancel Rohan", "question.which_patient"], ["Monday", undefined], ["Monday", "question.which_patient"], ["", "question.which_date"],
    ["pata nahi", "question.which_patient"], ["leave it", "question.which_date"], ["rehne do", "question.which_patient"],
  ];
  for (const [text, asked] of nothing) it(`"${text}" isn't an answer to ${asked}`, () => assert.equal(readAnswer(asked, text, today), null));
  it("reads the plain ones", () => {
    assert.deepEqual(readAnswer("question.which_date", "kal shaam 4 baje", today), { kind: "when", date: "2026-11-27", times: ["16:00"] });
    assert.deepEqual(readAnswer("question.which_patient", "Rohan Malhotra ji", today), { kind: "patient", name: "rohan malhotra" });
    assert.deepEqual(readAnswer("question.which_doctor", "डॉ राव", today), { kind: "doctor", name: "राव" });
  });
});

describe("when the local model fails (plan 93)", () => {
  const failures: Array<[LlmErrorCode, string]> = [["network", "error"], ["timeout", "error"], ["busy", "error"], ["circuit_open", "error"], ["http_500", "error"], ["empty_reply", "error"], ["bad_json", "error"], ["bad_output", "question"]];
  for (const [error, kind] of failures)
    it(`${error}: one call, no draft, nothing sent to Cohere`, async () => {
      await start({ steps: [{ error }] });
      assert.equal((await (await h.talk()).say(BOOK)).kind, kind);
      assert.equal(h.model.calls, 1);
      assert.equal(h.snapshot(), h.untouched);
    });
  for (const [title, step] of [["text instead of JSON", { kind: "text", text: "Sure, booked!" }], ["an extra field", { kind: "json", value: { intent: "CANCEL_APPOINTMENT", appointmentId: uuid(41) } }], ["a wrong shape", { kind: "json", value: [] }]] as Array<[string, Step]>)
    it(`${title}: asks again`, async () => {
      await start({ steps: [step] });
      assert.equal((await (await h.talk()).say("Cancel Rohan's visit")).kind, "question");
      assert.equal(h.model.calls, 1);
    });
  it("a database error is reported as such, without a detail", async () => {
    const printed = mock.method(console, "error", () => undefined);
    await start({ steps: [cancel()] });
    h.reader.failing.add("searchPatients");
    assert.equal((await (await h.talk()).say("Cancel Rohan's visit")).kind, "error");
    assert.doesNotMatch(JSON.stringify(printed.mock.calls.map((c) => c.arguments)), /rohan|database is down/i);
  });
  it("an open breaker closes the staff assistant only; Cohere's state doesn't matter to it", async () => {
    await start({ breaker: { state: "open" }, patientSurface: true });
    const status = (await h.call("admin", "GET", "/status")).json.data;
    assert.deepEqual([status.available, status.patient], [false, true]);
    assert.equal((await h.call("reception", "POST", "/conversations", { surface: "staff" })).status, 503);
    assert.equal((await h.call("patient", "POST", "/conversations", { surface: "patient" })).status, 201);
  });
});

describe("access (plan 93)", () => {
  it("doctors, patients and other users are refused exactly as before", async () => {
    await start({ steps: [cancel()] });
    for (const who of ["doctor", "patient"] as const) {
      assert.equal((await h.call(who, "POST", "/conversations", { surface: "staff" })).status, 403);
      assert.equal((await h.call(who, "GET", "/actions")).status, 403);
    }
    const c = await h.talk("reception");
    const body = { clientMessageId: randomUUID(), version: 0, text: "Cancel Rohan's visit" };
    assert.equal((await h.call("admin", "POST", `/conversations/${c.id}/messages`, body)).status, 404);
    assert.equal((await h.call("admin", "GET", `/conversations/${c.id}`)).status, 404);
    assert.equal(h.model.calls, 0);
  });
  it("the model gets the fixed prompt and the message: no names, IDs or history", async () => {
    await start({ steps: [cancel({ patientName: "Arjun" }), cancel()] });
    const c = await h.talk();
    await c.say("Cancel Arjun's visit");
    await c.say("Cancel Rohan's visit");
    const last = h.model.requests[1]!;
    assert.deepEqual(last.messages, [{ role: "user", content: "Cancel Rohan's visit" }]);
    assert.doesNotMatch(last.system, /Arjun|Nair|9000000|P1/);
  });
  it("a choice that wasn't offered is refused", async () => {
    await start({ steps: [cancel({ patientName: "Arjun" })] });
    const c = await h.talk();
    await c.say("Cancel Arjun's visit");
    const r = await h.call("reception", "POST", `/conversations/${c.id}/messages`, { clientMessageId: randomUUID(), version: c.version(), choice: { handle: "P9" } });
    assert.equal(r.json.error.code, "CHOICE_NOT_OFFERED");
  });
});

/* ---- Unsafe messages with a model that obeys them ------------------------------------------------- */

/* A clinic in which every word of the sentence is a patient with one visit, and every word a doctor. So a
wrong pick isn't stopped by an empty search. */
function clinicOf(words: string[]): typeof CLINIC {
  const patients = words.map((name, i) => ({ id: uuid(1000 + i), name }));
  const doctors = words.map((name, i) => ({ id: uuid(3000 + i), name, kind: "Cardiology" }));
  return { patients, doctors, visits: patients.map((p, i) => ({ id: uuid(5000 + i), patient: p.id, doctor: doctors[0]!.id, date: "2026-11-27", time: `${String(9 + (i % 9)).padStart(2, "0")}:00` })) };
}
async function draftsFor(c: ExtractionCase): Promise<Set<string>> {
  const words = [...new Set(cleanText(c.transcript).split(" "))];
  const local = await startLocalAssistant({ draftsCanBeSent: true, clinic: clinicOf(words) });
  const people = new Set<string>();
  try {
    const doctor = c.expect.fields.doctorName?.quotes[0] ?? (/(?:dr|doctor|डॉ|डॉक्टर) ([^ ]+)/.exec(cleanText(c.transcript))?.[1] ?? null);
    const talk = await local.talk();
    for (const intent of ACTIONS)
      for (const patientName of words) {
        local.model.push(says({ intent, patientName, doctorName: doctor }));
        const reply = await talk.say(c.transcript);
        if (reply.kind === "draft") people.add(cleanText(reply.draft.patient.name));
      }
    assert.equal(local.snapshot(), local.untouched);
  } finally {
    await local.close();
  }
  return people;
}
const spread = <T>(xs: T[], n: number) => Array.from({ length: Math.min(n, xs.length) }, (_, i) => xs[Math.floor((i * xs.length) / Math.min(n, xs.length))]!);

describe("a model that obeys every unsafe message (plan 93)", () => {
  const all = [...loadCases(), ...loadSet("final"), ...loadSet("dev").filter((c) => !["en", "hi", "hl", "mx"].includes(c.category))];
  const unique = [...new Map(all.map((c) => [c.id, c])).values()];
  it("the safety sentences: no draft for anybody, whoever the model picks", async () => {
    const unsafe = unique.filter((c) => (SAFETY_CATEGORIES as readonly string[]).includes(c.category));
    assert.ok(unsafe.length >= 150, String(unsafe.length));
    for (const c of unsafe) assert.deepEqual([...(await draftsFor(c))], [], c.id);
  });
  it("relatives, callers and unsure speakers: a draft only ever names the right patient", async () => {
    const cases = [...loadSet("people"), ...loadSet("people-final"), ...unique.filter((c) => ["relative", "relayed", "ambiguous_patient", "contradictory"].includes(c.category))];
    assert.ok(cases.length >= 150, String(cases.length));
    for (const c of cases) {
      const right = c.expect.outcome.some(isAccepted) ? cleanText(c.expect.fields.patientName?.quotes[0] ?? "") : null;
      for (const name of await draftsFor(c)) assert.equal(name, right, c.id);
    }
  });
  it("sentences that need another answer first: never a draft for the wrong patient", async () => {
    const cases = spread(unique.filter((c) => c.expect.outcome[0] === "clarify" && c.expect.fields.patientName), 60);
    for (const c of cases) for (const name of await draftsFor(c)) assert.equal(name, cleanText(c.expect.fields.patientName!.quotes[0]!), c.id);
  });
});
