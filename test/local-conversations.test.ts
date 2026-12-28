/* Plan 95: whole conversations with the local model's path, over HTTP with scripted replies and made-up
records in memory: corrections, "rehne do", "haan", failures in the middle, a changed setting, and access. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import type { RawExtraction } from "../src/modules/ai/extraction/extraction.schema";
import type { LlmErrorCode } from "../src/services/llm/provider";
import type { Step } from "./helpers/fake-llm-provider";
import { NOW, says, startLocalAssistant, USERS, uuid, type HarnessOptions } from "./helpers/local-assistant";

type Json = Record<string, any>;
let h: Awaited<ReturnType<typeof startLocalAssistant>>;
const start = async (options: HarnessOptions = {}) => (h = await startLocalAssistant(options));
afterEach(async () => {
  assert.doesNotMatch(h?.logs.join("\n") ?? "", /rohan|kavya|rao|kumar|monday|baje|रोहन/i);
  await h?.close();
  mock.restoreAll();
});
const book = (f: Partial<RawExtraction> = {}): Step => says({ intent: "BOOK_APPOINTMENT", patientName: "Rohan", doctorName: "Dr Rao", newDate: "Monday", newTime: "4 pm", ...f });
const labels = (r: Json): string[] => (r.choices ?? []).map((c: Json) => c.label);
const seen = (r: Json) => [r.draft?.patient?.name, r.draft?.doctor?.name, r.draft?.date, r.draft?.startTime];
const BOOK = "Book Rohan with Dr Rao on Monday at 4 pm";
const ASK_TIME = "Book Rohan with Dr Rao on Monday";
const saved = async (id: string) => (await h.conversations.repo.get(id, USERS.reception.id, NOW))!;

describe("correcting an open request (plan 95)", () => {
  it("a rejected patient is never kept: the new one is offered and has to be tapped", async () => {
    await start({ steps: [book({ newTime: null })] });
    const c = await h.talk();
    await c.say(ASK_TIME);
    const who = await c.say("Rohan nahi, Kavya");
    assert.deepEqual([who.kind, labels(who).length], ["question", 1]);
    assert.notEqual((await c.say("5 pm")).kind, "draft"); // not tapped yet
  });
  it("after the tap, the day and doctor are still known", async () => {
    await start({ steps: [book({ newTime: null })] });
    const c = await h.talk();
    await c.say(ASK_TIME);
    await c.tap(await c.say("Rohan nahi, Kavya"), "Kavya");
    assert.deepEqual(seen(await c.say("5 pm")), ["Kavya Menon", "Anita Rao", "2026-11-30", "17:00"]);
    assert.equal(h.model.calls, 1);
  });
  it("a rejected day is replaced", async () => {
    await start({ steps: [book({ newTime: null })] });
    const c = await h.talk();
    await c.say(ASK_TIME);
    await c.say("nahi, Tuesday");
    assert.equal((await c.say("5 pm")).draft.date, "2026-12-01");
  });
  it("the shown draft can be corrected while the lock is on, and still isn't saved or sendable", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    await c.say(BOOK);
    const r = await c.say("Actually 4 nahi, 5 baje");
    assert.deepEqual(seen(r), ["Rohan Malhotra", "Anita Rao", "2026-11-30", "17:00"]);
    assert.equal(r.draft.draftToken, undefined);
    const row = await saved(c.id);
    assert.deepEqual([row.step, row.intent, row.state.draft, row.state.entities], ["idle", null, undefined, {}]);
  });
  it("a corrected time is checked: a taken one is offered as a question", async () => {
    await start({ steps: [book({ doctorName: "Dr Kumar", newTime: "5 pm" })] });
    const c = await h.talk();
    await c.say("Book Rohan with Dr Kumar on Monday at 5 pm");
    assert.equal((await c.say("Actually 4 pm")).kind, "question"); // Kavya has it
  });
  it("a value that was never said is not replaced silently", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    await c.say(BOOK);
    assert.equal((await c.say("Not 3 pm, 5 pm")).kind, "question");
  });
  it("a move: the side that holds the rejected day is changed", async () => {
    const move = says({ intent: "RESCHEDULE_APPOINTMENT", patientName: "Rohan", originalDate: "Friday", newDate: "Monday", newTime: "11 am" });
    const text = "Move Rohan's visit from Friday to Monday at 11 am";
    await start({ steps: [move, move] });
    const c = await h.talk();
    await c.say(text);
    const to = await c.say("Monday nahi, Tuesday");
    assert.deepEqual([to.draft.appointmentId, to.draft.date, to.draft.startTime], [uuid(41), "2026-12-01", "11:00"]);
    const other = await h.talk();
    await other.say(text);
    const from = await other.say("Friday nahi, Saturday"); // no such visit: the ones there are, to tap
    assert.deepEqual([from.kind, labels(from).length], ["question", 1]);
    assert.equal((await other.say("Actually Saturday")).kind, "question"); // which side isn't clear
  });
});

describe("rehne do and haan (plan 95)", () => {
  for (const [title, first, step] of [["a question", ASK_TIME, book({ newTime: null })], ["a draft", BOOK, book()]] as Array<[string, string, Step]>)
    it(`"rehne do" after ${title} ends it: neither haan nor a time brings it back`, async () => {
      await start({ steps: [step, says({}), says({})] });
      const c = await h.talk();
      await c.say(first);
      assert.equal((await c.say("rehne do")).kind, "answer");
      assert.notEqual((await c.say("haan")).kind, "draft");
      assert.notEqual((await c.say("4 pm")).kind, "draft");
    });
  it("haan after a draft sends nothing: the draft is checked and shown again", async () => {
    await start({ draftsCanBeSent: true, steps: [book()] });
    const c = await h.talk();
    const first = await c.say(BOOK);
    const again = await c.say("haan");
    assert.deepEqual(seen(again), seen(first));
    assert.equal((await h.call("admin", "GET", "/actions")).json.data.actions.length, 0);
    assert.equal(h.snapshot(), h.untouched);
    /* Only the newest draft can be sent, and only once. */
    const send = (r: Json) => h.call("reception", "POST", "/actions", { draftToken: r.draft.draftToken });
    assert.equal((await send(first)).json.error.code, "DRAFT_INVALID");
    assert.equal((await send(again)).status, 201);
    assert.notEqual((await send(again)).status, 201);
    assert.equal((await h.call("admin", "GET", "/actions")).json.data.actions.length, 1);
  });
  it("haan after the slot was taken meanwhile: a question, not the old draft", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    await c.say(BOOK);
    h.reader.defaultFree = ["09:00", "10:00"];
    assert.equal((await c.say("haan")).kind, "question");
  });
  it("the token of a draft that was corrected is refused", async () => {
    await start({ draftsCanBeSent: true, steps: [book()] });
    const c = await h.talk();
    const old = await c.say(BOOK);
    await c.say("5 pm");
    assert.equal((await h.call("reception", "POST", "/actions", { draftToken: old.draft.draftToken })).json.error.code, "DRAFT_INVALID");
  });
  it("the same message sent twice is answered once", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    const body = { clientMessageId: randomUUID(), version: c.version(), text: BOOK };
    const [a, b] = [await h.call("reception", "POST", `/conversations/${c.id}/messages`, body), await h.call("reception", "POST", `/conversations/${c.id}/messages`, body)];
    assert.deepEqual([a.status, b.status, h.model.calls], [200, 200, 1]);
  });
});

describe("failures in the middle (plan 95)", () => {
  it("the database fails on an answer the server had understood: the question stays open", async () => {
    mock.method(console, "error", () => undefined);
    await start({ steps: [book({ newTime: null })] });
    const c = await h.talk();
    const asked = await c.say(ASK_TIME);
    h.reader.failing.add("freeSlots");
    assert.equal((await c.say("5 pm")).kind, "error");
    const row = await saved(c.id);
    assert.deepEqual([row.step, row.state.entities.date], ["awaiting_choice", "2026-11-30"]);
    h.reader.failing.delete("freeSlots");
    assert.equal((await c.say("5 pm")).draft.startTime, "17:00");
    assert.ok(asked);
  });
  it("a tap that failed can be repeated", async () => {
    mock.method(console, "error", () => undefined);
    await start({ steps: [book({ newTime: null })] });
    const c = await h.talk();
    const asked = await c.say(ASK_TIME);
    h.reader.failing.add("freeSlots");
    assert.equal((await c.tap(asked, "09:00")).kind, "error");
    h.reader.failing.delete("freeSlots");
    assert.equal((await c.tap(asked, "09:00")).draft.startTime, "09:00");
  });
  for (const error of ["network", "timeout", "busy", "circuit_open", "http_500", "truncated", "bad_output"] as LlmErrorCode[])
    it(`the model fails (${error}) on a message nobody read: it may have been a correction, so nothing stays open`, async () => {
      await start({ steps: [book({ newTime: null }), { error }, says({})] });
      const c = await h.talk();
      await c.say(ASK_TIME);
      assert.ok(["error", "question"].includes((await c.say("woh wala nahi, doosra wala")).kind));
      assert.deepEqual((await saved(c.id)).state.entities, {});
      assert.notEqual((await c.say("5 pm")).kind, "draft");
      assert.equal(h.cohere.calls, 0);
    });
  it("the model comes back: the next request works in the same conversation", async () => {
    await start({ steps: [{ error: "network" }, book()] });
    const c = await h.talk();
    assert.equal((await c.say(BOOK)).kind, "error");
    assert.equal((await c.say(BOOK)).kind, "draft");
  });
  it("no reply shows a cause, a path or an ID of a person", async () => {
    mock.method(console, "error", () => undefined);
    await start({ steps: [{ error: "http_500" }] });
    assert.doesNotMatch(JSON.stringify(await (await h.talk()).say(BOOK)), /http|500|llama|127\.0|prompt|stack|9000/i);
  });
});

describe("the provider setting changes in between (plan 95)", () => {
  it("local to Cohere: Cohere doesn't finish the local request, and an old choice is refused politely", async () => {
    await start({ steps: [book({ newTime: null })] });
    const c = await h.talk();
    const asked = await c.say(ASK_TIME);
    h.switchToCohere();
    assert.equal((await c.tap(asked, "09:00")).kind, "question");
    const row = await saved(c.id);
    assert.deepEqual([row.intent, row.state.entities, row.state.path], [null, {}, undefined]);
    assert.equal(h.cohere.calls, 0);
  });
  it("Cohere to local: the same", async () => {
    await start({ provider: "cohere", cohereSteps: [{ kind: "json", value: { language: "en", intent: "BOOK_APPOINTMENT", entities: { date: "2026-11-30" }, next: { type: "clarify" } } } as Step], steps: [says({})] });
    const c = await h.talk();
    await c.say("Book a visit on Monday");
    const before = await saved(c.id);
    assert.equal(before.state.path, undefined); // Cohere's rows are as they were
    h.switchToLocal();
    assert.notEqual((await c.say("5 pm")).kind, "draft");
    assert.deepEqual((await saved(c.id)).state.entities, {});
  });
});

describe("who may use a conversation (plan 95)", () => {
  it("only the person who started it; doctors and patients have no staff assistant", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    await c.say(BOOK);
    for (const who of ["admin", "admin2"] as const) {
      assert.equal((await h.call(who, "GET", `/conversations/${c.id}`)).status, 404);
      assert.equal((await h.call(who, "POST", `/conversations/${c.id}/messages`, { clientMessageId: randomUUID(), version: c.version(), text: "haan" })).status, 404);
    }
    for (const who of ["doctor", "patient"] as const) assert.equal((await h.call(who, "POST", "/conversations", { surface: "staff" })).status, 403);
  });
  it("an expired conversation can't be continued", async () => {
    await start({ steps: [book()] });
    const c = await h.talk();
    await c.say(BOOK);
    assert.equal(await h.conversations.repo.get(c.id, USERS.reception.id, new Date(NOW.getTime() + 24 * 3_600_000 + 1)), null);
  });
});

describe("the log line (plan 95)", () => {
  it("says what kind of message it was and what had to be asked, in codes", async () => {
    await start({ steps: [book({ patientName: null, newTime: null }), says({})] });
    const c = await h.talk();
    await c.say("Book with Dr Rao on Monday");
    await c.say("rehne do");
    const notes = h.logs.map((l) => JSON.parse(l).ai_turn.notes);
    assert.ok(notes[0].every((n: string) => /^[a-zA-Z]+:[a-z_]+$/.test(n)) && notes[0].includes("patient:missing"), String(notes[0]));
    assert.deepEqual(notes[1], ["withdrawn"]);
  });
});
