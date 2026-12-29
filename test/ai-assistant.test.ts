/* Plan 70d-1: the staff assistant's conversations API (/api/v1/ai), end to end over HTTP with the real
token guard, the in-memory conversations repository, a scripted model and a fake clinic reader. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, before, describe, it, mock } from "node:test";
import express from "express";
import { errorHandler, notFoundHandler } from "../src/common/error-handler";
import { createAuthMiddleware } from "../src/middleware/authenticate";
import { createProtection } from "../src/middleware/protect";
import type { UserRole } from "../src/models/enums";
import type { RawExtraction } from "../src/modules/ai/extraction/extraction.schema";
import { draftTokenKey, verifyDraftToken } from "../src/modules/ai/assistant.draft-token";
import { createAssistantRouter } from "../src/modules/ai/assistant.routes";
import { createAssistantService } from "../src/modules/ai/assistant.service";
import { signAccessToken } from "../src/utils/jwt";
import { createMemoryConversationsRepository } from "./helpers/memory-conversations";
import { FakeClinicReader, IDS, PHONE, TOMORROW } from "./helpers/fake-clinic-reader";
import type { ModelTurn } from "../src/services/llm/provider";
import { FakeLlmProvider, type Step } from "./helpers/fake-llm-provider";
import { asLocal, says } from "./helpers/local-assistant";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const KEY = draftTokenKey(SECRET);
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";

const USER = {
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
  doctor: "d0000000-0000-4000-8000-0000000000d1",
  patient: "a0000000-0000-4000-8000-00000000000a",
} as const;

type Json = Record<string, any>;

const BOOK_TEXT = "Asha ko kal Dr Rao ke saath 4 baje book karo";
const BOOK: Partial<RawExtraction> = { intent: "BOOK_APPOINTMENT", patientName: "Asha", doctorName: "Dr Rao", newDate: "kal", newTime: "4 baje" };

async function startApp(options: { steps?: Step[]; provider?: "none"; schemaReady?: boolean; limit?: { max: number; windowMs: number }; reader?: FakeClinicReader; breakerOpen?: boolean } = {}) {
  const memory = createMemoryConversationsRepository();
  const provider = new FakeLlmProvider(options.steps ?? []);
  const reader = options.reader ?? new FakeClinicReader();
  const logs: string[] = [];
  let now = NOW;
  const service = createAssistantService({
    conversations: memory.repo,
    /* With the lock lifted in memory only: on the server a local draft gets no token (test/local-assistant.test.ts). */
    staffExtraction: options.provider === "none" ? undefined : { ...asLocal(provider), breaker: { state: options.breakerOpen ? "open" : "closed" }, draftsCanBeSent: true },
    schemaReady: () => options.schemaReady ?? true,
    readerFor: () => reader,
    draftKey: KEY,
    clock: () => now,
    timeZone: TZ,
    limit: options.limit,
    log: (line) => logs.push(line),
  });
  const app = express();
  app.use(express.json());
  app.use("/api/v1/ai", createAssistantRouter({ service, protection: createProtection(createAuthMiddleware(SECRET, () => now)) }));
  app.use(notFoundHandler);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/ai`;

  async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const response = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json, text, headers: response.headers };
  }

  async function start(token: string) {
    const r = await call("POST", "/conversations", { token, body: { surface: "staff" } });
    assert.equal(r.status, 201, r.text);
    return r.json.data as { id: string; version: number };
  }

  const say = (token: string, id: string, version: number, text: string, clientMessageId = randomUUID()) =>
    call("POST", `/conversations/${id}/messages`, { token, body: { clientMessageId, version, text } });
  const choose = (token: string, id: string, version: number, handle: string, clientMessageId = randomUUID()) =>
    call("POST", `/conversations/${id}/messages`, { token, body: { clientMessageId, version, choice: { handle } } });

  return {
    memory,
    provider,
    reader,
    logs,
    call,
    start,
    say,
    choose,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);

describe("staff assistant API (plan 70d-1)", () => {
  let h: Awaited<ReturnType<typeof startApp>>;
  const t = {} as Record<keyof typeof USER, string>;

  before(async () => {
    t.reception = await sign(USER.reception, "receptionist");
    t.admin = await sign(USER.admin, "admin");
    t.doctor = await sign(USER.doctor, "doctor");
    t.patient = await sign(USER.patient, "patient");
  });
  afterEach(() => h?.close());

  describe("access", () => {
    it("401 with no token or a forged one; responses are no-store", async () => {
      h = await startApp();
      const forged = await signAccessToken({ userId: USER.admin, role: "admin" }, new TextEncoder().encode("another-secret-that-is-long-enough-987654"), 900, NOW);
      for (const token of [undefined, forged]) {
        assert.equal((await h.call("GET", "/status", { token })).status, 401);
        assert.equal((await h.call("POST", "/conversations", { token, body: { surface: "staff" } })).status, 401);
      }
      assert.match((await h.call("GET", "/status", { token: t.admin })).headers.get("cache-control") ?? "", /no-store/);
    });

    it("status for any signed-in user; available only with 011, a model and a closed breaker", async () => {
      h = await startApp();
      assert.deepEqual((await h.call("GET", "/status", { token: t.patient })).json.data, { available: true, cards: true, patient: false, languages: ["en", "hi", "hinglish"] });
      await h.close();
      for (const opts of [{ schemaReady: false }, { provider: "none" as const }, { breakerOpen: true }]) {
        h = await startApp(opts);
        const status = (await h.call("GET", "/status", { token: t.admin })).json.data;
        assert.equal(status.available, false);
        // Plan 70e (Q2): cards depend on 011 only, not on the model.
        assert.equal(status.cards, opts.schemaReady !== false);
        const r = await h.call("POST", "/conversations", { token: t.admin, body: { surface: "staff" } });
        assert.equal(r.status, 503);
        assert.equal(r.json.error.code, "AI_UNAVAILABLE");
        await h.close();
      }
      h = await startApp();
    });

    it("403 AI_SURFACE_NOT_AVAILABLE for doctors and patients, and for another surface", async () => {
      h = await startApp();
      for (const [token, surface] of [[t.doctor, "staff"], [t.patient, "staff"], [t.patient, "patient"], [t.doctor, "doctor"], [t.reception, "patient"]] as const) {
        const r = await h.call("POST", "/conversations", { token, body: { surface } });
        assert.equal(r.status, 403, `${surface}`);
        assert.equal(r.json.error.code, "AI_SURFACE_NOT_AVAILABLE");
      }
      assert.equal(h.memory.count().conversations, 0);
    });

    it("another user's conversation is 404 for get, message and delete", async () => {
      h = await startApp();
      const c = await h.start(t.reception);
      for (const r of [
        await h.call("GET", `/conversations/${c.id}`, { token: t.admin }),
        await h.say(t.admin, c.id, 0, "hello"),
        await h.call("DELETE", `/conversations/${c.id}`, { token: t.admin }),
      ]) {
        assert.equal(r.status, 404);
        assert.equal(r.json.error.code, "CONVERSATION_NOT_FOUND");
      }
      assert.equal(h.provider.calls, 0);
    });

    it("validation: exactly one of text or choice, text ≤ 500 without control characters, a uuid clientMessageId", async () => {
      h = await startApp();
      const c = await h.start(t.reception);
      const id = randomUUID();
      for (const body of [
        { clientMessageId: id, version: 0 },
        { clientMessageId: id, version: 0, text: "hi", choice: { handle: "D1" } },
        { clientMessageId: id, version: 0, text: "x".repeat(501) },
        { clientMessageId: id, version: 0, text: "hi\u0000" },
        { clientMessageId: "nope", version: 0, text: "hi" },
        { clientMessageId: id, version: 0, choice: { handle: "X1" } },
        { clientMessageId: id, version: 0, text: "hi", extra: 1 },
      ]) {
        const r = await h.call("POST", `/conversations/${c.id}/messages`, { token: t.reception, body });
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
      }
      assert.equal(h.provider.calls, 0);
    });
  });

  describe("a Hinglish booking", () => {
    it("ends in a verified draft with a draft token; the model sees data only; nothing private is stored or logged", async () => {
      h = await startApp({ steps: [says(BOOK)] });
      const errors = mock.method(console, "error", () => {});
      const infos = mock.method(console, "info", () => {});
      try {
        const c = await h.start(t.reception);
        const r = await h.say(t.reception, c.id, c.version, BOOK_TEXT);
        assert.equal(r.status, 200, r.text);
        const { reply, version, requestId } = r.json.data;
        assert.equal(version, 1);
        assert.match(requestId, /^[0-9a-f-]{36}$/);
        assert.equal(reply.kind, "draft");
        assert.equal(reply.language, "hinglish");
        assert.match(reply.message, /^Check kijiye: Asha Verma ki booking Anita Rao ke saath, Fri, 27 Nov, 16:00\./);
        // "4 baje" is ambiguous; only 16:00 is free, so it is taken.
        assert.deepEqual({ ...reply.draft, draftToken: undefined }, {
          action: "book",
          doctor: { id: IDS.rao, name: "Anita Rao", specialization: "Cardiology" },
          date: TOMORROW,
          startTime: "16:00",
          patient: { id: IDS.asha, name: "Asha Verma" },
          draftToken: undefined,
        });
        const claims = verifyDraftToken(KEY, reply.draft.draftToken, NOW);
        assert.deepEqual(claims && { id: claims.conversationId, v: claims.version }, { id: c.id, v: 1 });
        assert.equal(h.provider.calls, 1);

        // The model got the user's words as a user message, and never an ID or phone number.
        const sent = JSON.stringify(h.provider.requests);
        assert.deepEqual(h.provider.requests[0]!.messages, [{ role: "user", content: BOOK_TEXT }]);
        for (const secret of [IDS.asha, IDS.rao, PHONE, "1990-04-12", USER.reception]) assert.ok(!sent.includes(secret), secret);

        // Stored: handles and a reply descriptor only.
        const row = h.memory.rawConversation(c.id)!;
        assert.equal(row.step, "draft_ready");
        assert.equal(row.intent, "BOOK_APPOINTMENT");
        const stored = JSON.stringify(row);
        for (const word of ["book karo", "Asha Verma", "Anita Rao", "Check kijiye", reply.draft.draftToken, PHONE]) assert.ok(!stored.includes(word), word);
        assert.deepEqual(row.lastReply, { v: 1, kind: "draft", template: "draft.book", language: "hinglish", draft: { action: "book", doctor: "D1", slot: (row.state as { entities: { slot?: string } }).entities.slot, patient: "P1" } });

        // One log line with counts and codes only.
        assert.equal(h.logs.length, 1);
        const line = JSON.parse(h.logs[0]!).ai_turn;
        assert.equal(line.outcome, "draft");
        assert.equal(line.rounds, 1);
        assert.deepEqual(line.tools.map((x: Json) => x.name), ["search_doctors", "find_patient", "check_free_times", "check_free_times"]);
        const everything = [...h.logs, ...errors.mock.calls.flatMap((c) => c.arguments.map(String)), ...infos.mock.calls.flatMap((c) => c.arguments.map(String))].join("\n");
        for (const word of ["Asha", "Rao", "baje", "book karo", PHONE, reply.draft.draftToken, IDS.asha, "query"]) assert.ok(!everything.includes(word), word);
      } finally {
        errors.mock.restore();
        infos.mock.restore();
      }
    });

    it("a finished duplicate returns the same reply and token with no extra model call; a stale version is 409", async () => {
      h = await startApp({ steps: [says(BOOK)] });
      const c = await h.start(t.reception);
      const id = randomUUID();
      const first = await h.say(t.reception, c.id, 0, BOOK_TEXT, id);
      const again = await h.say(t.reception, c.id, 0, BOOK_TEXT, id);
      assert.equal(again.status, 200);
      assert.deepEqual(again.json.data.reply, first.json.data.reply);
      assert.equal(again.json.data.requestId, null);
      assert.equal(h.provider.calls, 1);

      const stale = await h.say(t.reception, c.id, 0, "kal ka summary");
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error.code, "CONVERSATION_STALE");
      assert.equal(h.provider.calls, 1);
    });

    it("a duplicate while the first is still running is 409 MESSAGE_IN_PROGRESS", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      h = await startApp({ steps: [async () => (await gate, says(BOOK) as ModelTurn)] });
      const c = await h.start(t.reception);
      const id = randomUUID();
      const first = h.say(t.reception, c.id, 0, BOOK_TEXT, id);
      while (h.provider.calls === 0) await new Promise((r) => setImmediate(r));
      const second = await h.say(t.reception, c.id, 0, BOOK_TEXT, id);
      assert.equal(second.status, 409);
      assert.equal(second.json.error.code, "MESSAGE_IN_PROGRESS");
      release();
      assert.equal((await first).status, 200);
    });

    it("a slot taken between the read and the draft becomes a question; a tapped choice then drafts with no model call", async () => {
      const reader = new FakeClinicReader();
      let reads = 0;
      const original = reader.freeSlots.bind(reader);
      reader.freeSlots = async (doctorId, date) => {
        reads += 1;
        const times = await original(doctorId, date);
        return reads === 1 ? times : times.filter((x) => x !== "16:00"); // someone booked 16:00
      };
      h = await startApp({ steps: [says(BOOK)], reader });
      const c = await h.start(t.reception);
      const r = await h.say(t.reception, c.id, 0, BOOK_TEXT);
      const reply = r.json.data.reply;
      assert.equal(reply.kind, "question");
      assert.equal(reply.draft, undefined);
      assert.deepEqual(reply.choices.map((x: Json) => x.label), ["09:00", "09:30", "10:30"]);
      assert.equal(h.memory.rawConversation(c.id)!.step, "awaiting_choice");

      const calls = h.provider.calls;
      const pick = reply.choices[0].handle;
      const notOffered = await h.choose(t.reception, c.id, 1, "S99");
      assert.equal(notOffered.status, 400);
      assert.equal(notOffered.json.error.code, "CHOICE_NOT_OFFERED");
      const chosen = await h.choose(t.reception, c.id, 1, pick);
      assert.equal(chosen.status, 200, chosen.text);
      assert.equal(chosen.json.data.reply.kind, "draft");
      assert.equal(chosen.json.data.reply.draft.startTime, "09:00");
      assert.ok(chosen.json.data.reply.draft.draftToken);
      assert.equal(h.provider.calls, calls, "a tapped choice never calls the model");
    });

    it("a doctor or patient cannot send messages even to a conversation id they guess", async () => {
      h = await startApp({ steps: [says(BOOK)] });
      const c = await h.start(t.reception);
      for (const token of [t.doctor, t.patient]) {
        const r = await h.say(token, c.id, 0, BOOK_TEXT);
        assert.equal(r.status, 403);
      }
      assert.equal(h.provider.calls, 0);
    });
  });

  describe("other turns", () => {
    it("free times: read once, for the doctor and day in the message", async () => {
      h = await startApp({ steps: [says({ intent: "CHECK_AVAILABILITY", doctorName: "Dr Rao", newDate: "kal" })] });
      const c = await h.start(t.admin);
      const r = await h.say(t.admin, c.id, 0, "Dr Rao kal free hai?");
      assert.equal(r.json.data.reply.kind, "answer");
      assert.match(r.json.data.reply.message, /^Anita Rao ke free time, Fri, 27 Nov:/);
      assert.equal(r.json.data.reply.choices.length, 4);
      assert.equal(h.reader.calls.filter((x) => x === "freeSlots").length, 1);
    });

    it("out of scope: the medical wording only when the message has medical words", async () => {
      h = await startApp({ steps: [says({ intent: "OUT_OF_SCOPE" }), says({ intent: "OUT_OF_SCOPE" })] });
      const c = await h.start(t.reception);
      const medical = await h.say(t.reception, c.id, 0, "which medicine for fever?");
      assert.equal(medical.json.data.reply.kind, "refused");
      assert.equal(medical.json.data.reply.message, "I can't give medical advice. Please ask a doctor.");
      const other = await h.say(t.reception, c.id, 1, "write me a poem");
      assert.equal(other.json.data.reply.message, "I can only help with patients, doctors, free times and appointments.");
    });

    it("a provider failure gives error.ai_unavailable; bad output gives the rephrase question, after one call", async () => {
      h = await startApp({ steps: [{ error: "network" }, { kind: "text", text: "Booked!" }] });
      const c = await h.start(t.reception);
      const down = await h.say(t.reception, c.id, 0, "book Asha with Dr Rao tomorrow");
      assert.equal(down.json.data.reply.kind, "error");
      assert.equal(down.json.data.reply.message, "The assistant isn't available right now. Please try again in a little while.");
      const bad = await h.say(t.reception, c.id, 1, "book Asha with Dr Rao tomorrow");
      assert.equal(bad.json.data.reply.kind, "question");
      assert.equal(bad.json.data.reply.message, "Sorry, I didn't understand that. Could you say it another way?");
      assert.ok(!bad.text.includes("Booked") && !bad.text.includes("cancelled"));
      assert.deepEqual(h.logs.map((l) => JSON.parse(l).ai_turn.outcome), ["error:ai_unavailable", "question"]);
    });

    it("a failed database read gives error.tool_failed, logging a code only", async () => {
      const reader = new FakeClinicReader();
      reader.failing.add("listDoctors");
      h = await startApp({ steps: [says({ intent: "BOOK_APPOINTMENT", doctorName: "Dr Rao", newDate: "kal", language: "hinglish" })], reader });
      const errors = mock.method(console, "error", () => {});
      try {
        const c = await h.start(t.reception);
        const r = await h.say(t.reception, c.id, 0, "Dr Rao ke saath kal book karo");
        assert.equal(r.json.data.reply.kind, "error");
        assert.equal(r.json.data.reply.message, "Abhi clinic records nahi padh paaya. Dobara try kijiye.");
        const logged = errors.mock.calls.flatMap((x) => x.arguments.map(String)).join("\n") + h.logs.join("\n");
        assert.ok(!logged.includes("Rao") && !logged.includes("book karo"));
        assert.equal(JSON.parse(h.logs[0]!).ai_turn.outcome, "error:tool_failed");
      } finally {
        errors.mock.restore();
      }
    });

    it("more than the per-user limit is 429 AI_RATE_LIMITED", async () => {
      h = await startApp({ steps: [1, 2, 3].map(() => says({ intent: "UNCLEAR" })), limit: { max: 2, windowMs: 60_000 } });
      const c = await h.start(t.reception);
      assert.equal((await h.say(t.reception, c.id, 0, "poem")).status, 200);
      assert.equal((await h.say(t.reception, c.id, 1, "poem")).status, 200);
      const r = await h.say(t.reception, c.id, 2, "poem");
      assert.equal(r.status, 429);
      assert.equal(r.json.error.code, "AI_RATE_LIMITED");
      h.advance(60_000);
      assert.equal((await h.say(t.reception, c.id, 2, "poem")).status, 200);
    });

    it("GET re-renders the last reply from current records; DELETE ends the conversation", async () => {
      h = await startApp({ steps: [says(BOOK)] });
      const c = await h.start(t.reception);
      const sent = await h.say(t.reception, c.id, 0, BOOK_TEXT);
      const got = await h.call("GET", `/conversations/${c.id}`, { token: t.reception });
      assert.equal(got.status, 200);
      assert.equal(got.json.data.step, "draft_ready");
      assert.deepEqual(got.json.data.reply, sent.json.data.reply);
      h.reader.doctorRows = h.reader.doctorRows.map((d) => (d.id === IDS.rao ? { ...d, fullName: "Anita Rao-Iyer" } : d));
      assert.match((await h.call("GET", `/conversations/${c.id}`, { token: t.reception })).json.data.reply.message, /Anita Rao-Iyer/);
      assert.equal((await h.call("DELETE", `/conversations/${c.id}`, { token: t.reception })).status, 204);
      assert.equal((await h.call("GET", `/conversations/${c.id}`, { token: t.reception })).status, 404);
    });
  });

  describe("moving a visit (plan 83)", () => {
    const MONDAY = "2026-11-30";
    const TUESDAY = "2026-12-01";
    const THURSDAY = "2026-12-03";
    const visit = (n: number, date: string, startTime: string) => ({
      id: `3e000000-0000-4000-8000-00000000000${n}`, date, startTime, status: "scheduled" as const, doctorId: IDS.rao, doctorName: "Anita Rao", patientId: IDS.asha, patientName: "Asha Verma", rescheduledFrom: null,
    });
    const readerWith = (...rows: ReturnType<typeof visit>[]) => {
      const reader = new FakeClinicReader();
      reader.appointmentRows = rows;
      return reader;
    };
    const move = (f: Partial<RawExtraction> = {}) => says({ intent: "RESCHEDULE_APPOINTMENT", patientName: "Asha", ...f });
    const say = async (reader: FakeClinicReader, text: string, ...steps: Step[]) => {
      h = await startApp({ reader, steps });
      const c = await h.start(t.reception);
      const r = await h.say(t.reception, c.id, c.version, text);
      assert.equal(r.status, 200, r.text);
      return { id: c.id, reply: r.json.data.reply as Json };
    };

    for (const [text, was, wasAt, to, toAt] of [
      ["Asha ki Tuesday ki 10 baje wali appointment Thursday ko 4 baje kar do", "Tuesday", "10 baje", "Thursday", "4 baje"],
      ["Move Asha's visit from Tuesday 10 am to Thursday 4 pm", "Tuesday", "10 am", "Thursday", "4 pm"],
      ["आशा की मंगलवार की दस बजे वाली अपॉइंटमेंट गुरुवार को चार बजे कर दो", "मंगलवार", "दस बजे", "गुरुवार", "चार बजे"],
    ] as const) {
      const patientName = text.startsWith("आ") ? "आशा" : "Asha";
      const reader = () => readerWith(visit(1, MONDAY, "10:00"), visit(2, TUESDAY, "10:00"));
      it(`${text}: the right visit and the new date`, async () => {
        const first = await say(reader(), text, move({ patientName, originalDate: was, originalTime: wasAt, newDate: to, newTime: toAt }));
        let { reply } = first;
        if (patientName === "आशा") {
          /* A name in the other alphabet is offered, never taken (plan 94), and so is the visit after it. */
          assert.deepEqual([reply.kind, reply.choices.length], ["question", 1]);
          reply = (await h.choose(t.reception, first.id, 1, "P1")).json.data.reply;
          assert.deepEqual([reply.kind, reply.choices.length], ["question", 1]);
          reply = (await h.choose(t.reception, first.id, 2, reply.choices[0].handle)).json.data.reply;
          /* "चार बजे" can be 4 or 16; after two taps the time is asked for. */
          const four = reply.choices.find((c: Json) => c.label === "16:00");
          reply = (await h.choose(t.reception, first.id, 3, four.handle)).json.data.reply;
        }
        assert.equal(reply.kind, "draft", JSON.stringify(reply));
        assert.deepEqual([reply.draft.appointmentId, reply.draft.date, reply.draft.startTime], [visit(2, TUESDAY, "10:00").id, THURSDAY, "16:00"]);
      });
      it(`${text}: a model that gives the old day as the new one never moves it there`, async () => {
        for (const wrong of [{ newDate: was, newTime: wasAt }, { originalDate: to, originalTime: toAt, newDate: was, newTime: wasAt }]) {
          const { reply } = await say(reader(), text, move({ patientName, ...wrong }));
          if (reply.kind === "draft") assert.deepEqual([reply.draft.appointmentId, reply.draft.date], [visit(2, TUESDAY, "10:00").id, THURSDAY]);
          await h.close();
        }
        h = await startApp();
      });
    }

    it("only the current date: asks for the new one, and never offers today or the old date", async () => {
      const reader = readerWith(visit(1, MONDAY, "10:00"), visit(2, TUESDAY, "10:00"));
      const { id, reply } = await say(reader, "Move Asha's Monday visit", move({ originalDate: "Monday" }));
      assert.equal(reply.kind, "question");
      assert.equal(reply.message, "Which date?");
      assert.ok(!reader.calls.includes("freeSlots"));
      // The visit is remembered, so the next message only needs the new date.
      h.provider.push(move({ patientName: null, newDate: "Thursday", newTime: "4 pm" }));
      const next = await h.say(t.reception, id, 1, "Thursday 4 pm");
      assert.equal(next.json.data.reply.kind, "draft", next.text);
      assert.equal(next.json.data.reply.draft.appointmentId, visit(1, MONDAY, "10:00").id);
      assert.equal(next.json.data.reply.draft.date, THURSDAY);
    });

    it("the new date first, then which visit: the new date is kept", async () => {
      const reader = readerWith(visit(1, MONDAY, "10:00"), visit(2, TUESDAY, "10:00"));
      const { id, reply } = await say(reader, "Move Asha's visit to Thursday 4 pm", move({ newDate: "Thursday", newTime: "4 pm" }));
      assert.equal(reply.choices.length, 2);
      h.provider.push(move({ patientName: null, originalDate: "Monday" }));
      const next = await h.say(t.reception, id, 1, "Monday wali");
      assert.equal(next.json.data.reply.kind, "draft", next.text);
      assert.equal(next.json.data.reply.draft.appointmentId, visit(1, MONDAY, "10:00").id);
      assert.equal(next.json.data.reply.draft.date, THURSDAY);
      assert.equal(next.json.data.reply.draft.startTime, "16:00");
    });

    it("two possible new dates: asks, whatever the model proposes", async () => {
      const reader = readerWith(visit(1, MONDAY, "10:00"));
      const { reply } = await say(reader, "Asha ki appointment Tuesday ya Thursday ko kar do", move({ language: "hinglish", newDate: "Tuesday" }));
      assert.equal(reply.message, "Kaunsi date?");
      assert.ok(!reader.calls.includes("freeSlots"));
    });

    it("a new date that has passed is asked again, not moved to next year", async () => {
      const { reply } = await say(readerWith(visit(1, MONDAY, "10:00")), "Move Asha's Monday visit to 20 November", move({ originalDate: "Monday", newDate: "20 November" }));
      assert.equal(reply.kind, "question");
      assert.equal(reply.message, "Which date?");
    });

    it("the current time is not reused as the new time", async () => {
      const { reply } = await say(readerWith(visit(1, MONDAY, "16:00")), "Move Asha's 4 pm visit to Thursday", move({ originalTime: "4 pm", newDate: "Thursday" }));
      assert.equal(reply.kind, "question");
      assert.equal(reply.choices.length, 4);
    });

    it("two visits on the current date: asks which one", async () => {
      const reader = readerWith(visit(1, MONDAY, "09:00"), visit(2, MONDAY, "10:00"), visit(3, TUESDAY, "10:00"));
      const { reply } = await say(reader, "Move Asha's Monday visit to Thursday 4 pm", move({ originalDate: "Monday", newDate: "Thursday", newTime: "4 pm" }));
      assert.equal(reply.kind, "question");
      assert.deepEqual(reply.choices.length, 2);
    });

    it("a visit already on the new date is not mistaken for the one to move", async () => {
      const reader = readerWith(visit(1, MONDAY, "10:00"), visit(2, THURSDAY, "10:00"));
      const { reply } = await say(reader, "Move Asha's visit to Thursday 4 pm", move({ newDate: "Thursday", newTime: "4 pm" }));
      assert.equal(reply.kind, "question");
      assert.equal(reply.choices.length, 2);
    });

    it("two days for a booking: asks which one; a cancellation reads the day of the visit", async () => {
      const booking = await say(new FakeClinicReader(), "Book Asha with Dr Rao Monday or Tuesday at 4 pm", says({ ...BOOK, newDate: "Monday", newTime: "4 pm" }));
      assert.deepEqual([booking.reply.kind, booking.reply.draft], ["question", undefined]);
      await h.close();
      const reader = readerWith(visit(1, MONDAY, "10:00"), visit(2, TUESDAY, "10:00"));
      const cancelling = await say(reader, "Asha ki Monday wali appointment cancel karo", says({ intent: "CANCEL_APPOINTMENT", patientName: "Asha", originalDate: "Monday" }));
      assert.equal(cancelling.reply.kind, "draft");
      assert.equal(cancelling.reply.draft.appointmentId, visit(1, MONDAY, "10:00").id);
    });

    it("nothing from the message is logged", async () => {
      const { reply } = await say(readerWith(visit(1, MONDAY, "10:00")), "Move Asha's Monday visit to Thursday 4 pm", move({ originalDate: "Monday", newDate: "Thursday", newTime: "4 pm" }));
      assert.equal(reply.kind, "draft");
      for (const word of ["Asha", "Monday", "Thursday", "4 pm", MONDAY, THURSDAY]) assert.ok(!h.logs.join("").includes(word), word);
    });
  });

  it("a doctor named in Hindi is found, and number words give the time (plan 83)", async () => {
    h = await startApp({ steps: [says({ ...BOOK, patientName: "आशा", doctorName: "डॉक्टर राव", newDate: "कल", newTime: "शाम चार बजे" })] });
    const c = await h.start(t.reception);
    const r = await h.say(t.reception, c.id, 0, "आशा को कल डॉक्टर राव के साथ शाम चार बजे बुक करो");
    assert.deepEqual([r.json.data.reply.kind, r.json.data.reply.choices.length], ["question", 1], r.text); // plan 94
    const { reply } = (await h.choose(t.reception, c.id, 1, "P1")).json.data;
    assert.deepEqual([reply.draft?.doctor.id, reply.draft?.date, reply.draft?.startTime], [IDS.rao, TOMORROW, "16:00"]);
  });

  it("two doctors with the same name in different scripts: always a choice (plan 83)", async () => {
    const reader = new FakeClinicReader();
    reader.doctorRows = [{ ...reader.doctorRows[0]!, fullName: "Dr. Sharma" }, { ...reader.doctorRows[1]!, fullName: "डॉ. शर्मा" }];
    h = await startApp({ reader, steps: [says({ ...BOOK, doctorName: "Dr Sharma" })] });
    const c = await h.start(t.reception);
    const r = await h.say(t.reception, c.id, 0, "Asha ko kal Dr Sharma ke saath 4 baje book karo");
    assert.equal(r.json.data.reply.kind, "question", r.text);
    assert.equal(r.json.data.reply.choices.length, 2);
  });
});
