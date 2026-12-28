/* Plan 70g step 1: the patient assistant against real PostgreSQL (npm run test:pg), as agentdesk_app
with migrations 000–011. Skipped unless TEST_DATABASE_URL points at a local throwaway server (harness.ts).

The assistant reads the clinic through the real services with the patient as caller, so the scoping
under test is the production one. Confirm is the real appointment API (the same service the manual
flow uses); committed() then reads the saved row as the patient and matches it to the draft. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { AppError } from "../../src/common/http";
import { createDrizzleActionsRepository } from "../../src/modules/ai/actions.repository";
import { createActionsService } from "../../src/modules/ai/actions.service";
import type { Envelope } from "../../src/modules/ai/assistant.envelope";
import { draftTokenKey, issueDraftToken } from "../../src/modules/ai/assistant.draft-token";
import { createAssistantService, type Caller } from "../../src/modules/ai/assistant.service";
import { createDrizzleConversationsRepository } from "../../src/modules/ai/conversations.repository";
import { createServiceClinicReader } from "../../src/modules/ai/tools/clinic";
import { createDrizzleAppointmentsRepository } from "../../src/modules/appointments/appointments.repository";
import { createAppointmentsService } from "../../src/modules/appointments/appointments.service";
import { createDrizzleDoctorsRepository } from "../../src/modules/doctors/doctors.repository";
import { createDoctorsService } from "../../src/modules/doctors/doctors.service";
import { createDrizzlePatientsRepository } from "../../src/modules/patients/patients.repository";
import { createPatientsService } from "../../src/modules/patients/patients.service";
import { FakeLlmProvider, type Step } from "../helpers/fake-llm-provider";
import { createTestDatabase, IDS, RESET_VISITS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const TOMORROW = "2026-11-27";
const KEY = draftTokenKey(new TextEncoder().encode("test-secret-that-is-long-enough-0123456789"));

const caller = {
  a: { userId: IDS.users.patientA, role: "patient" },
  b: { userId: IDS.users.patientB, role: "patient" },
  reception: { userId: IDS.users.reception, role: "receptionist" },
} satisfies Record<string, Caller>;

const env = (next: Envelope["next"], intent: Envelope["intent"]): Step => ({ kind: "json", value: { intent, language: "en", entities: {}, next } });
/* Rao works 09:00–13:00; A has 10:00 and B 10:30 tomorrow, so "11" can only be 11:00. */
const SCRIPTS = {
  book: { text: "book Dr Rao tomorrow at 11", steps: (): Step[] => [env({ type: "tool", name: "search_doctors", args: { name: "Rao" } }, "BOOK_APPOINTMENT"), env({ type: "answer" }, "BOOK_APPOINTMENT")] },
  reschedule: {
    text: "move my appointment to tomorrow at 11",
    steps: (): Step[] => [env({ type: "tool", name: "list_appointments", args: { upcomingOnly: true } }, "RESCHEDULE_APPOINTMENT"), env({ type: "answer" }, "RESCHEDULE_APPOINTMENT")],
  },
  cancel: {
    text: "cancel my appointment tomorrow",
    steps: (): Step[] => [env({ type: "tool", name: "list_appointments", args: { upcomingOnly: true } }, "CANCEL_APPOINTMENT"), env({ type: "answer" }, "CANCEL_APPOINTMENT")],
  },
};

describe("patient assistant on PostgreSQL (plan 70g step 1)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let pg: TestDatabase;
  let s: ReturnType<typeof build>;

  function build() {
    const db = pg.db as never;
    const clock = () => NOW;
    const appointmentsRepo = createDrizzleAppointmentsRepository(db);
    const services = {
      patients: createPatientsService({ repo: createDrizzlePatientsRepository(db), clock, timeZone: TZ }),
      doctors: createDoctorsService({ repo: createDrizzleDoctorsRepository(db), clock, timeZone: TZ }),
      appointments: createAppointmentsService({ repo: appointmentsRepo, clock, timeZone: TZ }),
    };
    const readerFor = (c: Caller) => createServiceClinicReader({ caller: c, ...services, clock, timeZone: TZ });
    const conversations = createDrizzleConversationsRepository(db);
    const provider = new FakeLlmProvider();
    const common = { conversations, readerFor, draftKey: KEY, clock, timeZone: TZ, schemaReady: () => true };
    return {
      provider,
      conversations,
      appointments: services.appointments,
      assistant: createAssistantService({ ...common, provider, patientSurface: () => true, log: () => {} }),
      actions: createActionsService({ ...common, actions: createDrizzleActionsRepository(db), appointmentsRepo }),
    };
  }

  const q = async (text: string) => (await pg.admin(text)).rows;

  async function draft(who: Caller, kind: keyof typeof SCRIPTS) {
    s.provider.push(...SCRIPTS[kind].steps());
    const c = await s.assistant.createConversation(who, { surface: "patient" });
    const r = await s.assistant.sendMessage(who, c.id, { clientMessageId: randomUUID(), version: c.version, text: SCRIPTS[kind].text });
    assert.equal(r.reply.kind, "draft", JSON.stringify(r.reply));
    return { id: c.id, version: r.version, reply: r.reply };
  }

  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (error) {
      assert.ok(error instanceof AppError, `unexpected error: ${(error as Error)?.message}`);
      return error.code;
    }
  };

  before(async () => {
    pg = await createTestDatabase(URL_!);
    s = build();
  });
  after(async () => {
    await pg?.drop();
  });
  beforeEach(async () => {
    await pg.admin(RESET_VISITS);
    await pg.admin("truncate public.ai_requests, public.ai_conversations cascade");
  });

  it("book: draft → the real appointment API as the patient → committed says saved, and the conversation is idle", async () => {
    const d = await draft(caller.a, "book");
    assert.deepEqual([d.reply.draft?.action, d.reply.draft?.date, d.reply.draft?.startTime, d.reply.draft?.patient, d.reply.draft?.draftToken], ["book", TOMORROW, "11:00", undefined, undefined]);
    assert.match(d.reply.message, /Nothing changes until you tap Confirm\.$/);
    assert.equal(await q("select count(*)::int as n from public.appointments").then((r) => r[0].n), 2, "a draft changes nothing");

    const visit = await s.appointments.book(caller.a, { doctorId: IDS.doctors.rao, date: TOMORROW, startTime: "11:00" });
    const r = await s.assistant.committed(caller.a, d.id, { version: d.version, appointmentId: visit.id });
    assert.deepEqual(r.reply, { kind: "answer", language: "en", message: "Done. Your appointment with Anita Rao on Fri, 27 Nov at 11:00 is saved." });

    const [row] = await q(`select step, intent, state, last_reply, last_reply_template from public.ai_conversations where id = '${d.id}'`);
    assert.deepEqual([row.step, row.intent, row.last_reply_template, row.state.draft], ["idle", null, "answer.committed", undefined]);
    const stored = JSON.stringify(row);
    for (const word of ["Asha", "Rao", "Done", "+9198", IDS.patients.a, visit.id]) assert.ok(!stored.includes(word), word);
  });

  it("reschedule and cancel through the real API, each matched to the drafted visit", async () => {
    const moved = await draft(caller.a, "reschedule");
    assert.equal(moved.reply.draft?.appointmentId, IDS.visits.a);
    const next = await s.appointments.reschedule(caller.a, IDS.visits.a, { date: TOMORROW, startTime: "11:00" });
    const r = await s.assistant.committed(caller.a, moved.id, { version: moved.version, appointmentId: next.id });
    assert.equal(r.reply.message, "Done. Your appointment with Anita Rao is moved to Fri, 27 Nov at 11:00.");

    const cancel = await draft(caller.a, "cancel");
    assert.equal(cancel.reply.draft?.appointmentId, next.id);
    // Before Confirm the visit is still scheduled: no "cancelled" yet.
    assert.equal(await codeOf(s.assistant.committed(caller.a, cancel.id, { version: cancel.version, appointmentId: next.id })), "COMMIT_MISMATCH");
    await s.appointments.cancel(caller.a, next.id);
    const c = await s.assistant.committed(caller.a, cancel.id, { version: cancel.version, appointmentId: next.id });
    assert.equal(c.reply.message, "Done. Your appointment with Anita Rao on Fri, 27 Nov at 11:00 is cancelled.");
  });

  it("scope: a patient's reads list only their own visits, and another patient's visit can't be matched", async () => {
    const d = await draft(caller.a, "cancel");
    // A has one upcoming visit (10:00); B's 10:30 visit never reached the model.
    assert.equal(d.reply.draft?.appointmentId, IDS.visits.a);
    const sent = JSON.stringify(s.provider.requests);
    for (const secret of ["10:30", "Bina", "Asha", "1990-06-15", "+9198", IDS.visits.b, IDS.patients.a, IDS.patients.b]) assert.ok(!sent.includes(secret), secret);

    // B cancels their own visit; A can't claim it.
    await s.appointments.cancel(caller.b, IDS.visits.b);
    assert.equal(await codeOf(s.assistant.committed(caller.a, d.id, { version: d.version, appointmentId: IDS.visits.b })), "COMMIT_MISMATCH");
    // B can't touch A's conversation.
    assert.equal(await codeOf(s.assistant.committed(caller.b, d.id, { version: d.version, appointmentId: IDS.visits.b })), "CONVERSATION_NOT_FOUND");
    // The conversation is unchanged.
    const [row] = await q(`select step, version from public.ai_conversations where id = '${d.id}'`);
    assert.deepEqual([row.step, row.version], ["draft_ready", d.version]);
  });

  /* Plan 98: the server now looks up visits and names itself, also when the model didn't. */
  it("the server's own lookups see the caller's records only, whatever the model or the message says", async () => {
    const say = async (who: Caller, text: string, steps: Step[] = []) => {
      s.provider.push(...steps);
      const c = await s.assistant.createConversation(who, { surface: "patient" });
      return (await s.assistant.sendMessage(who, c.id, { clientMessageId: randomUUID(), version: c.version, text })).reply;
    };
    const skips = (intent: Envelope["intent"]) => [env({ type: "answer" }, intent)];

    for (const [who, visit] of [[caller.a, IDS.visits.a], [caller.b, IDS.visits.b]] as const) {
      assert.equal((await say(who, "Cancel my appointment", skips("CANCEL_APPOINTMENT"))).draft?.appointmentId, visit);
      assert.equal((await say(who, "Show my upcoming visits", skips("LIST_APPOINTMENTS"))).choices?.length, 1);
    }
    /* The same words are the caller's own name for one patient and somebody else's for the other. */
    const calls = s.provider.calls;
    const others = await say(caller.b, "Cancel Asha Verma's appointment");
    assert.deepEqual([others.kind, others.draft, s.provider.calls], ["refused", undefined, calls]);
    assert.equal((await say(caller.a, "Cancel Asha Verma's appointment", skips("CANCEL_APPOINTMENT"))).draft?.appointmentId, IDS.visits.a);
    assert.equal((await say(caller.a, "Cancel Bina Shah's appointment")).kind, "refused");
    assert.equal(await q("select count(*)::int as n from public.appointments where status = 'scheduled'").then((r) => r[0].n), 2, "nothing changed");
  });

  it("a patient's draft can never become an approval card, even with a correctly signed token", async () => {
    const d = await draft(caller.a, "book");
    const [row] = await q(`select updated_at from public.ai_conversations where id = '${d.id}'`);
    const token = issueDraftToken(KEY, { conversationId: d.id, version: d.version, updatedAt: row.updated_at });
    assert.equal(await codeOf(s.actions.create(caller.a, { draftToken: token, reason: "x" })), "AI_SURFACE_NOT_AVAILABLE");
    // Nor can the front desk use it: the conversation isn't theirs.
    assert.notEqual(await codeOf(s.actions.create(caller.reception, { draftToken: token })), "ok");
    assert.equal(await q("select count(*)::int as n from public.ai_actions").then((r) => r[0].n), 0);
  });
});
