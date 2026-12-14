/* Plan 70d-2: approval cards (/api/v1/ai/actions), end to end over HTTP: a conversation produces a
draft, the draft is sent for approval, and a second admin approves or rejects it. The real token
guard, the real appointment writer over the fake appointments repository, the in-memory card and
conversation stores, a scripted model and a fake clinic reader. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, before, describe, it, mock } from "node:test";
import express from "express";
import { errorHandler, notFoundHandler } from "../src/common/error-handler";
import { createAuthMiddleware } from "../src/middleware/authenticate";
import { createProtection } from "../src/middleware/protect";
import type { UserRole } from "../src/models/enums";
import { createActionsRouter } from "../src/modules/ai/actions.routes";
import { createActionsService } from "../src/modules/ai/actions.service";
import { createActionsSweeper } from "../src/modules/ai/actions.sweeper";
import type { Envelope } from "../src/modules/ai/assistant.envelope";
import { draftTokenKey } from "../src/modules/ai/assistant.draft-token";
import { createAssistantRouter } from "../src/modules/ai/assistant.routes";
import { createAssistantService } from "../src/modules/ai/assistant.service";
import type { CommittedChange } from "../src/modules/appointments/appointments.types";
import type { LivePublish } from "../src/modules/live/live.hub";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAppointmentsRepository } from "./helpers/fake-appointments-repository";
import { FakeClinicReader, IDS, PHONE, TOMORROW } from "./helpers/fake-clinic-reader";
import { FakeLlmProvider, type Step } from "./helpers/fake-llm-provider";
import { createMemoryActionsRepository } from "./helpers/memory-actions";
import { createMemoryConversationsRepository } from "./helpers/memory-conversations";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const KEY = draftTokenKey(SECRET);
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const MIN = 60_000;

const USER = {
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
  admin2: "f0000000-0000-4000-8000-0000000000f2",
  doctor: "d0000000-0000-4000-8000-0000000000d1",
  patient: "a0000000-0000-4000-8000-00000000000a",
} as const;

type Json = Record<string, any>;

const env = (next: Envelope["next"], intent: Envelope["intent"]): Step => ({ kind: "json", value: { intent, language: "hinglish", entities: {}, next } });
const tool = (name: string, args: Record<string, unknown>, intent: Envelope["intent"]) => env({ type: "tool", name: name as never, args }, intent);

const SCRIPTS = {
  book: {
    text: "Asha ko kal Dr Rao ke saath 4 baje book karo",
    steps: (): Step[] => [tool("find_patient", { query: "Asha" }, "BOOK_APPOINTMENT"), tool("search_doctors", { name: "Rao" }, "BOOK_APPOINTMENT"), env({ type: "answer" }, "BOOK_APPOINTMENT")],
  },
  reschedule: {
    text: "Asha ka appointment kal 4 baje shift karo",
    steps: (): Step[] => [
      tool("find_patient", { query: "Asha" }, "RESCHEDULE_APPOINTMENT"),
      tool("list_appointments", { patient: "P1" }, "RESCHEDULE_APPOINTMENT"),
      env({ type: "answer" }, "RESCHEDULE_APPOINTMENT"),
    ],
  },
  cancel: {
    text: "Asha ka kal wala appointment cancel karo",
    steps: (): Step[] => [
      tool("find_patient", { query: "Asha" }, "CANCEL_APPOINTMENT"),
      tool("list_appointments", { patient: "P1" }, "CANCEL_APPOINTMENT"),
      env({ type: "answer" }, "CANCEL_APPOINTMENT"),
    ],
  },
};

function seedAppointments(repo: FakeAppointmentsRepository) {
  repo.doctors.set(IDS.rao, { id: IDS.rao, profileId: USER.doctor, fullName: "Anita Rao", specialization: "Cardiology", isActive: true });
  repo.doctors.set(IDS.kumar, { id: IDS.kumar, profileId: "d0000000-0000-4000-8000-0000000000d2", fullName: "Bharat Kumar", specialization: "Dermatology", isActive: true });
  repo.patients.set(IDS.asha, { id: IDS.asha, profileId: USER.patient, fullName: "Asha Verma", phone: PHONE });
  repo.patients.set(IDS.bina, { id: IDS.bina, profileId: null, fullName: "Bina Shah", phone: "+919800000002" });
  for (const doctorId of [IDS.rao, IDS.kumar]) {
    for (let day = 1; day <= 6; day++) repo.schedules.push({ doctorId, dayOfWeek: day, startTime: "09:00:00", endTime: "17:00:00", slotDurationMinutes: 30 });
  }
  const add = (appointmentId: string, patientId: string, doctorId: string, startTime: string) => {
    const [h, m] = startTime.split(":").map(Number) as [number, number];
    const end = h * 60 + m + 30;
    repo.appointments.push({
      appointmentId,
      patientId,
      doctorId,
      date: TOMORROW,
      startTime,
      endTime: `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`,
      status: "scheduled",
      rescheduledFrom: null,
      reason: "Chest pain",
      bookedBy: USER.reception,
    });
  };
  add(IDS.ashaRao, IDS.asha, IDS.rao, "10:00");
  add(IDS.binaKumar, IDS.bina, IDS.kumar, "09:00");
  repo.admins.push(USER.admin, USER.admin2);
}

async function startApp(options: { schemaReady?: boolean } = {}) {
  let now = NOW;
  const clock = () => now;
  const conversations = createMemoryConversationsRepository();
  const appointments = new FakeAppointmentsRepository();
  seedAppointments(appointments);
  const profiles = new Map<string, { name: string; role: UserRole }>([
    [USER.reception, { name: "Riya Desk", role: "receptionist" }],
    [USER.admin, { name: "Arun Admin", role: "admin" }],
    [USER.admin2, { name: "Meera Admin", role: "admin" }],
  ]);
  const actions = createMemoryActionsRepository({ appointments, conversations, profiles });
  const provider = new FakeLlmProvider();
  const reader = new FakeClinicReader();
  const events: LivePublish[] = [];
  const hub = { add: () => true, remove: () => {}, publish: (e: LivePublish) => void events.push(e), disconnectUser: () => 0, countFor: () => 0, size: () => 0 };
  const notified: CommittedChange[] = [];
  const schemaReady = () => options.schemaReady ?? true;

  const assistant = createAssistantService({
    conversations: conversations.repo,
    provider,
    schemaReady,
    readerFor: () => reader,
    draftKey: KEY,
    clock,
    timeZone: TZ,
    log: () => {},
  });
  const service = createActionsService({
    actions: actions.repo,
    conversations: conversations.repo,
    appointmentsRepo: appointments,
    readerFor: () => reader,
    draftKey: KEY,
    clock,
    timeZone: TZ,
    schemaReady,
    live: { hub },
    notifier: { afterCommit: (c) => void notified.push(c) },
  });
  const sweeper = createActionsSweeper({ actions: actions.repo, clock, live: { hub } });

  const app = express();
  app.use(express.json());
  const protection = createProtection(createAuthMiddleware(SECRET, clock));
  app.use("/api/v1/ai/actions", createActionsRouter({ service, protection }));
  app.use("/api/v1/ai", createAssistantRouter({ service: assistant, protection }));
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
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json, text };
  }

  /* A fresh conversation for this user that ends in a draft; returns the conversation and the reply. */
  async function draft(token: string, kind: keyof typeof SCRIPTS) {
    provider.push(...SCRIPTS[kind].steps());
    const c = await call("POST", "/conversations", { token, body: { surface: "staff" } });
    assert.equal(c.status, 201, c.text);
    const r = await call("POST", `/conversations/${c.json.data.id}/messages`, { token, body: { clientMessageId: randomUUID(), version: 0, text: SCRIPTS[kind].text } });
    assert.equal(r.json.data.reply.kind, "draft", r.text);
    return { conversationId: c.json.data.id as string, version: r.json.data.version as number, reply: r.json.data.reply, token: r.json.data.reply.draft.draftToken as string };
  }

  const send = (token: string, draftToken: string, extra: Json = {}) => call("POST", "/actions", { token, body: { draftToken, ...extra } });
  const approve = (token: string, id: string) => call("POST", `/actions/${id}/approve`, { token, body: {} });
  const reject = (token: string, id: string, body: Json = {}) => call("POST", `/actions/${id}/reject`, { token, body });

  return {
    conversations,
    appointments,
    actions,
    reader,
    provider,
    events,
    notified,
    sweeper,
    call,
    draft,
    send,
    approve,
    reject,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 3600, NOW);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("approval cards API (plan 70d-2)", () => {
  let h: Awaited<ReturnType<typeof startApp>>;
  const t = {} as Record<keyof typeof USER, string>;

  before(async () => {
    for (const [key, role] of [["reception", "receptionist"], ["admin", "admin"], ["admin2", "admin"], ["doctor", "doctor"], ["patient", "patient"]] as const) {
      t[key] = await sign(USER[key], role);
    }
  });
  afterEach(() => h?.close());

  describe("sending a draft for approval", () => {
    it("creates one pending card: 30 minutes, no typed text, no names in the summary, the token only as a hash; admins are notified", async () => {
      h = await startApp();
      const d = await h.draft(t.reception, "book");
      h.events.length = 0;
      const r = await h.send(t.reception, d.token, { reason: "Follow-up" });
      assert.equal(r.status, 201, r.text);
      const card = r.json.data;
      assert.deepEqual(
        { ...card, id: undefined },
        {
          id: undefined,
          action: "book",
          status: "pending",
          createdAt: NOW.toISOString(),
          expiresAt: new Date(NOW.getTime() + 30 * MIN).toISOString(),
          requestedBy: { name: "Riya Desk", role: "receptionist" },
          sentByMe: true,
          canDecide: false,
          doctor: { id: IDS.rao, name: "Anita Rao", specialization: "Cardiology" },
          patient: { id: IDS.asha, name: "Asha Verma" },
          date: TOMORROW,
          startTime: "16:00",
          appointment: null,
          reason: "Follow-up",
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
        },
      );
      for (const id of Object.values(USER)) assert.ok(!r.text.includes(id), "no login IDs in the response");

      const stored = h.actions.cards.get(card.id)!;
      assert.equal(stored.aiSummary, `book · ${TOMORROW} 16:00`);
      assert.equal(stored.userInput, null);
      assert.equal(stored.draftTokenHash, sha256(d.token));
      assert.ok(!JSON.stringify(stored).includes(d.token));
      assert.deepEqual(stored.payload, { v: 1, action: "book", patientId: IDS.asha, doctorId: IDS.rao, date: TOMORROW, startTime: "16:00", reason: "Follow-up" });

      const conversation = h.conversations.rawConversation(d.conversationId)!;
      assert.equal(conversation.step, "idle");
      assert.equal(conversation.version, d.version + 1);
      assert.equal(conversation.lastReply, null);
      assert.equal((conversation.state as Json).draft, undefined);

      assert.deepEqual(h.actions.notifications.map((n) => n.userId), [USER.admin, USER.admin2]);
      assert.equal(h.actions.notifications[0]!.message, "A booking for Fri, 27 Nov 2026 at 16:00 is waiting for approval.");
      assert.deepEqual(h.events, [
        { type: "ai_action.changed", actionId: card.id, requestedBy: USER.reception },
        { type: "notifications.changed", userId: USER.admin },
        { type: "notifications.changed", userId: USER.admin2 },
      ]);
      assert.equal(h.appointments.appointments.length, 2, "a card changes no appointment");
    });

    it("an admin's own card notifies only the other admins", async () => {
      h = await startApp();
      const d = await h.draft(t.admin, "book");
      assert.equal((await h.send(t.admin, d.token)).status, 201);
      assert.deepEqual(h.actions.notifications.map((n) => n.userId), [USER.admin2]);
    });

    it("a token works once; a tampered, expired, other user's or outdated token is DRAFT_INVALID", async () => {
      h = await startApp();
      const d = await h.draft(t.reception, "book");
      const tampered = `${d.token.slice(0, -2)}${d.token.endsWith("A") ? "BB" : "AA"}`;
      for (const [token, draftToken] of [[t.reception, tampered], [t.admin, d.token], [t.reception, "x".repeat(40)]] as const) {
        const r = await h.send(token, draftToken);
        assert.equal(r.status, 400, r.text);
        assert.equal(r.json.error.code, "DRAFT_INVALID");
      }
      assert.equal((await h.send(t.reception, d.token)).status, 201);
      const again = await h.send(t.reception, d.token);
      assert.equal(again.status, 400);
      assert.equal(again.json.error.code, "DRAFT_INVALID");
      assert.equal(h.actions.cards.size, 1);

      // Expired: 10 minutes after the draft was saved.
      const late = await h.draft(t.reception, "book");
      h.advance(10 * MIN);
      assert.equal((await h.send(t.reception, late.token)).json.error.code, "DRAFT_INVALID");

      // Outdated: the conversation moved on after the draft.
      h.advance(-10 * MIN);
      const moved = await h.draft(t.reception, "book");
      h.provider.push(env({ type: "out_of_scope" }, "OUT_OF_SCOPE"));
      await h.call("POST", `/conversations/${moved.conversationId}/messages`, { token: t.reception, body: { clientMessageId: randomUUID(), version: moved.version, text: "poem" } });
      assert.equal((await h.send(t.reception, moved.token)).json.error.code, "DRAFT_INVALID");
      assert.equal(h.actions.cards.size, 1);
    });

    it("a slot taken since the draft is 409 SLOT_NOT_AVAILABLE; no card, and the draft stays", async () => {
      h = await startApp();
      const d = await h.draft(t.reception, "book");
      h.reader.free.set(`${IDS.rao}|${TOMORROW}`, ["09:00"]);
      const r = await h.send(t.reception, d.token);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, "SLOT_NOT_AVAILABLE");
      assert.equal(h.actions.cards.size, 0);
      assert.equal(h.conversations.rawConversation(d.conversationId)!.step, "draft_ready");
    });

    it("doctors and patients can't send or read cards; 503 without migration 011", async () => {
      h = await startApp();
      for (const token of [t.doctor, t.patient]) {
        assert.equal((await h.send(token, "x".repeat(40))).status, 403);
        assert.equal((await h.call("GET", "/actions", { token })).status, 403);
      }
      await h.close();
      h = await startApp({ schemaReady: false });
      const r = await h.send(t.reception, "x".repeat(40));
      assert.equal(r.status, 503);
      assert.equal(r.json.error.code, "AI_UNAVAILABLE");
    });
  });

  describe("deciding a card", () => {
    async function pendingCard(kind: keyof typeof SCRIPTS = "book", token = t.reception) {
      const d = await h.draft(token, kind);
      const r = await h.send(token, d.token);
      assert.equal(r.status, 201, r.text);
      return r.json.data.id as string;
    }

    it("approve saves the booking, its history row and the decided card together, then announces", async () => {
      h = await startApp();
      const id = await pendingCard();
      h.events.length = 0;
      const r = await h.approve(t.admin, id);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.data.action.status, "approved");
      assert.deepEqual(r.json.data.action.decidedBy, { name: "Arun Admin" });
      assert.equal(r.json.data.action.canDecide, false);
      assert.equal(r.json.data.appointment.startTime, "16:00");

      const created = h.appointments.appointments.filter((a) => a.date === TOMORROW && a.startTime === "16:00");
      assert.equal(created.length, 1);
      assert.equal(created[0]!.bookedBy, USER.reception);
      assert.deepEqual(
        h.appointments.history.map((x) => ({ action: x.actionType, by: x.performedBy, approvedBy: x.approvedBy, aiActionId: x.aiActionId, description: x.description })),
        [{ action: "book", by: USER.reception, approvedBy: USER.admin, aiActionId: id, description: "Booked by receptionist (approved card)" }],
      );
      const card = h.actions.cards.get(id)!;
      assert.deepEqual({ status: card.status, decidedBy: card.decidedBy, decidedAt: card.decidedAt }, { status: "approved", decidedBy: USER.admin, decidedAt: NOW });
      assert.deepEqual(
        h.events.map((e) => e.type),
        ["appointment.changed", "slots.changed", "ai_action.changed"],
      );
      assert.equal(h.notified.length, 1);

      const again = await h.approve(t.admin2, id);
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, "ACTION_NOT_PENDING");
      assert.equal(h.appointments.history.length, 1);
    });

    it("two admins approving at once: one wins, one gets ACTION_NOT_PENDING, one appointment", async () => {
      h = await startApp();
      const id = await pendingCard();
      const [a, b] = await Promise.all([h.approve(t.admin, id), h.approve(t.admin2, id)]);
      assert.deepEqual([a.status, b.status].sort(), [200, 409]);
      assert.equal((a.status === 409 ? a : b).json.error.code, "ACTION_NOT_PENDING");
      assert.equal(h.appointments.appointments.filter((x) => x.startTime === "16:00").length, 1);
      assert.equal(h.appointments.history.length, 1);
    });

    it("the sender can't decide (SELF_DECISION); a receptionist can't approve or reject", async () => {
      h = await startApp();
      const own = await pendingCard("book", t.admin);
      for (const r of [await h.approve(t.admin, own), await h.reject(t.admin, own)]) {
        assert.equal(r.status, 403);
        assert.equal(r.json.error.code, "SELF_DECISION");
      }
      for (const r of [await h.approve(t.reception, own), await h.reject(t.reception, own)]) assert.equal(r.status, 403);
      assert.equal((await h.approve(t.admin2, own)).status, 200);
    });

    it("a slot taken before approval is 409 with alternatives, and the card stays pending", async () => {
      h = await startApp();
      const id = await pendingCard();
      h.appointments.appointments.push({ appointmentId: randomUUID(), patientId: IDS.bina, doctorId: IDS.rao, date: TOMORROW, startTime: "16:00", endTime: "16:30", status: "scheduled", rescheduledFrom: null, reason: null, bookedBy: USER.admin });
      const r = await h.approve(t.admin, id);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, "SLOT_NOT_AVAILABLE");
      assert.ok(Array.isArray(r.json.error.alternatives) && r.json.error.alternatives.length > 0, r.text);
      assert.equal(h.actions.cards.get(id)!.status, "pending");
      assert.equal(h.appointments.history.length, 0);
    });

    it("an expired card can't be approved; reads show it expired, and the sweep stores it and tells the sender", async () => {
      h = await startApp();
      const id = await pendingCard();
      h.advance(30 * MIN);
      const r = await h.approve(t.admin, id);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, "ACTION_NOT_PENDING");
      assert.equal(h.appointments.history.length, 0);
      assert.equal((await h.call("GET", `/actions/${id}`, { token: t.reception })).json.data.status, "expired");
      h.events.length = 0;
      assert.equal(await h.sweeper.sweep(), 1);
      assert.equal(h.actions.cards.get(id)!.status, "expired");
      assert.deepEqual(h.events, [{ type: "ai_action.changed", actionId: id, requestedBy: USER.reception }]);
      assert.equal(await h.sweeper.sweep(), 0);
    });

    it("the expiry check in the approval itself wins a race the read didn't see", async () => {
      h = await startApp();
      const id = await pendingCard();
      // The card expires between the service's read and the writer's transaction.
      const card = h.actions.cards.get(id)!;
      const original = h.actions.repo.get;
      h.actions.repo.get = async (cardId) => {
        const row = await original(cardId);
        card.expiresAt = new Date(NOW.getTime() - 1);
        return row;
      };
      const r = await h.approve(t.admin, id);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, "ACTION_NOT_PENDING");
      assert.equal(h.appointments.history.length, 0);
      assert.equal(h.appointments.appointments.length, 2);
    });

    it("reject records the note and changes no appointment", async () => {
      h = await startApp();
      const id = await pendingCard();
      h.events.length = 0;
      const r = await h.reject(t.admin, id, { note: "Patient called back" });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.data.status, "rejected");
      assert.equal(r.json.data.decisionNote, "Patient called back");
      assert.equal(h.appointments.appointments.length, 2);
      assert.equal(h.appointments.history.length, 0);
      assert.deepEqual(h.events, [{ type: "ai_action.changed", actionId: id, requestedBy: USER.reception }]);
      assert.equal((await h.approve(t.admin2, id)).json.error.code, "ACTION_NOT_PENDING");
      assert.equal((await h.reject(t.admin, id, { note: "x".repeat(501) })).status, 400);
    });

    it("an approved reschedule moves the visit; an approved cancel cancels it", async () => {
      h = await startApp();
      const move = await pendingCard("reschedule");
      const moved = await h.approve(t.admin, move);
      assert.equal(moved.status, 200, moved.text);
      const old = h.appointments.appointments.find((a) => a.appointmentId === IDS.ashaRao)!;
      assert.equal(old.status, "rescheduled");
      const next = h.appointments.appointments.find((a) => a.rescheduledFrom === IDS.ashaRao)!;
      assert.deepEqual({ date: next.date, startTime: next.startTime, status: next.status }, { date: TOMORROW, startTime: "16:00", status: "scheduled" });
      assert.equal(h.appointments.history.at(-1)!.actionType, "reschedule");
      assert.equal(h.appointments.history.at(-1)!.aiActionId, move);

      // The reader still lists the old row; point it at the new one for the cancel draft.
      h.reader.appointmentRows = h.reader.appointmentRows.map((a) => (a.id === IDS.ashaRao ? { ...a, id: next.appointmentId, startTime: "16:00" } : a));
      const cancel = await pendingCard("cancel");
      assert.equal((await h.approve(t.admin, cancel)).status, 200);
      assert.equal(h.appointments.appointments.find((a) => a.appointmentId === next.appointmentId)!.status, "cancelled");
      assert.equal(h.appointments.history.at(-1)!.actionType, "cancel");
    });
  });

  describe("reading cards", () => {
    it("an admin sees every card; a receptionist only their own; status filters treat late pending cards as expired", async () => {
      h = await startApp();
      const mine = await h.draft(t.reception, "book");
      const mineId = (await h.send(t.reception, mine.token)).json.data.id;
      const admins = await h.draft(t.admin, "cancel");
      const adminsId = (await h.send(t.admin, admins.token)).json.data.id;

      const adminList = await h.call("GET", "/actions", { token: t.admin2 });
      assert.deepEqual(adminList.json.data.actions.map((c: Json) => c.id).sort(), [mineId, adminsId].sort());
      assert.equal(adminList.json.data.pagination.total, 2);
      assert.ok(adminList.json.data.actions.every((c: Json) => c.canDecide === true));

      const own = await h.call("GET", "/actions", { token: t.reception });
      assert.deepEqual(own.json.data.actions.map((c: Json) => c.id), [mineId]);
      assert.equal((await h.call("GET", `/actions/${adminsId}`, { token: t.reception })).status, 404);
      assert.equal((await h.call("GET", `/actions/${randomUUID()}`, { token: t.admin })).status, 404);

      // Plan 70e (Q2): counts by status, in the same scope as the list, whatever the filter.
      assert.deepEqual(adminList.json.data.counts, { pending: 2, approved: 0, rejected: 0, expired: 0 });
      assert.deepEqual(own.json.data.counts, { pending: 1, approved: 0, rejected: 0, expired: 0 });

      h.advance(31 * MIN);
      assert.equal((await h.call("GET", "/actions?status=pending", { token: t.admin })).json.data.pagination.total, 0);
      const expired = await h.call("GET", "/actions?status=expired", { token: t.admin });
      assert.equal(expired.json.data.pagination.total, 2);
      assert.deepEqual(expired.json.data.counts, { pending: 0, approved: 0, rejected: 0, expired: 2 });
      assert.deepEqual((await h.call("GET", "/actions", { token: t.reception })).json.data.counts, { pending: 0, approved: 0, rejected: 0, expired: 1 });
    });
  });

  it("nothing in the logs: no names, typed text, tokens or notes", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((m) => mock.method(console, m, () => {}));
    try {
      h = await startApp();
      const d = await h.draft(t.reception, "book");
      const id = (await h.send(t.reception, d.token, { reason: "Follow-up visit" })).json.data.id;
      await h.reject(t.admin, id, { note: "Called the patient" });
      const logged = spies.flatMap((s) => s.mock.calls.flatMap((c) => c.arguments.map(String))).join("\n");
      for (const word of ["Asha", "Rao", "Riya", "Arun", "book karo", "Follow-up", "Called the patient", d.token, PHONE]) assert.ok(!logged.includes(word), word);
    } finally {
      for (const s of spies) s.mock.restore();
    }
  });
});
