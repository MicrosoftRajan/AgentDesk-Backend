/* Plan 95: the staff assistant with the local model's path on real PostgreSQL (npm run test:pg), as
agentdesk_app: a conversation of several messages → draft → card → a second person approves → the saved
visit and its history row. Only the model is scripted. The lock on local drafts is lifted here through the
injected setting; the constant in services/llm/select.ts stays as it is. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { AppError } from "../../src/common/http";
import { createDrizzleActionsRepository } from "../../src/modules/ai/actions.repository";
import { createActionsService } from "../../src/modules/ai/actions.service";
import { draftTokenKey } from "../../src/modules/ai/assistant.draft-token";
import { createAssistantService, type Caller } from "../../src/modules/ai/assistant.service";
import { createDrizzleConversationsRepository } from "../../src/modules/ai/conversations.repository";
import type { RawExtraction } from "../../src/modules/ai/extraction/extraction.schema";
import { createServiceClinicReader } from "../../src/modules/ai/tools/clinic";
import { createDrizzleAppointmentsRepository } from "../../src/modules/appointments/appointments.repository";
import { createAppointmentsService } from "../../src/modules/appointments/appointments.service";
import { createDrizzleDoctorsRepository } from "../../src/modules/doctors/doctors.repository";
import { createDoctorsService } from "../../src/modules/doctors/doctors.service";
import { createDrizzlePatientsRepository } from "../../src/modules/patients/patients.repository";
import { createPatientsService } from "../../src/modules/patients/patients.service";
import { FakeLlmProvider } from "../helpers/fake-llm-provider";
import { says } from "../helpers/local-assistant";
import { createTestDatabase, IDS, RESET_VISITS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();
const NOW = new Date("2026-11-26T05:20:00.000Z"); // Thursday, 10:50 in Asia/Kolkata
const TZ = "Asia/Kolkata";
const [MON, TUE] = ["2026-11-30", "2026-12-01"];
const caller = {
  admin: { userId: IDS.users.admin, role: "admin" },
  admin2: { userId: IDS.users.admin2, role: "admin" },
  reception: { userId: IDS.users.reception, role: "receptionist" },
} satisfies Record<string, Caller>;

describe("the local assistant's whole workflow on PostgreSQL (plan 95)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let pg: TestDatabase;
  let model: FakeLlmProvider;
  const q = async (text: string) => (await pg.admin(text)).rows;
  const codeIs = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;

  function build(draftsCanBeSent = true) {
    const db = pg.db as never;
    const clock = () => NOW;
    const appointmentsRepo = createDrizzleAppointmentsRepository(db);
    const services = {
      patients: createPatientsService({ repo: createDrizzlePatientsRepository(db), clock, timeZone: TZ }),
      doctors: createDoctorsService({ repo: createDrizzleDoctorsRepository(db), clock, timeZone: TZ }),
      appointments: createAppointmentsService({ repo: appointmentsRepo, clock, timeZone: TZ }),
    };
    const common = {
      conversations: createDrizzleConversationsRepository(db), clock, timeZone: TZ, schemaReady: () => true, draftKey: draftTokenKey(new TextEncoder().encode("test-secret-that-is-long-enough-0123456789")),
      readerFor: (c: Caller) => createServiceClinicReader({ caller: c, ...services, clock, timeZone: TZ }),
    };
    model = new FakeLlmProvider();
    return {
      assistant: createAssistantService({ ...common, log: () => {}, staffExtraction: { provider: model, breaker: { state: "closed" }, maxTokens: 400, temperature: 0, draftsCanBeSent } }),
      actions: createActionsService({ ...common, actions: createDrizzleActionsRepository(db), appointmentsRepo }),
    };
  }
  let s: ReturnType<typeof build>;

  async function talk(first: Partial<RawExtraction>, texts: string[]) {
    model.push(says(first));
    const c = await s.assistant.createConversation(caller.reception, { surface: "staff" });
    let version = c.version;
    let reply;
    for (const text of texts) {
      const r = await s.assistant.sendMessage(caller.reception, c.id, { clientMessageId: randomUUID(), version, text });
      version = r.version;
      reply = r.reply;
    }
    return { id: c.id, version, reply: reply! };
  }
  const visits = () => q(`select id, patient_id, doctor_id, appointment_date::text as date, start_time::text as time, status from public.appointments order by created_at, start_time`);
  const history = () => q(`select action_type, performed_by, approved_by from public.action_history`);
  const approve = async (token: string) => {
    const before = await visits();
    const card = await s.actions.create(caller.reception, { draftToken: token });
    assert.deepEqual(await visits(), before, "a card changes no visit");
    await assert.rejects(s.actions.approve(caller.reception, card.id), AppError);
    const done = await s.actions.approve(caller.admin, card.id);
    await assert.rejects(s.actions.approve(caller.admin2, card.id), codeIs("ACTION_NOT_PENDING"));
    return done.appointment;
  };

  before(async () => {
    pg = await createTestDatabase(URL_!);
  });
  after(() => pg?.drop());
  beforeEach(async () => {
    await pg.admin(RESET_VISITS);
    s = build();
  });

  it("booking, one answer at a time, with a correction and a haan", async () => {
    const c = await talk({ intent: "BOOK_APPOINTMENT", patientName: "Asha" }, ["Asha ki appointment book kar do", "Dr Rao ke saath", "Monday", "subah 11 baje", "11 nahi, 12 baje", "haan"]);
    assert.equal(c.reply.kind, "draft");
    assert.equal((await visits()).length, 2);
    await approve(c.reply.draft!.draftToken!);
    const added = (await visits()).filter((v) => v.date === MON);
    assert.deepEqual(added.map((v) => [v.patient_id, v.doctor_id, v.time.slice(0, 5), v.status]), [[IDS.patients.a, IDS.doctors.rao, "12:00", "scheduled"]]);
    assert.deepEqual(await history(), [{ action_type: "book", performed_by: IDS.users.reception, approved_by: IDS.users.admin }]);
    assert.deepEqual([model.calls], [1]);
  });
  it("moving, with the new day corrected: one visit is replaced, none is added", async () => {
    const c = await talk({ intent: "RESCHEDULE_APPOINTMENT", patientName: "Asha", originalDate: "Friday", newDate: "Monday", newTime: "11 am" }, ["Move Asha's visit from Friday to Monday at 11 am", "Monday nahi, Tuesday"]);
    assert.equal(c.reply.kind, "draft");
    await approve(c.reply.draft!.draftToken!);
    const asha = (await visits()).filter((v) => v.patient_id === IDS.patients.a && v.status === "scheduled");
    assert.deepEqual(asha.map((v) => [v.date, v.time.slice(0, 5)]), [[TUE, "11:00"]]);
  });
  it("cancelling: only that visit", async () => {
    const c = await talk({ intent: "CANCEL_APPOINTMENT", patientName: "Bina" }, ["Cancel Bina's visit"]);
    await approve(c.reply.draft!.draftToken!);
    assert.deepEqual((await visits()).map((v) => [v.id, v.status]).sort(), [[IDS.visits.a, "scheduled"], [IDS.visits.b, "cancelled"]].sort());
  });
  it("taken back: no draft, no card, nothing changed", async () => {
    const c = await talk({ intent: "BOOK_APPOINTMENT", patientName: "Asha", doctorName: "Dr Rao", newDate: "Monday", newTime: "11 am" }, ["Book Asha with Dr Rao on Monday at 11 am", "rehne do"]);
    assert.equal(c.reply.kind, "answer");
    assert.equal((await q("select 1 from public.ai_actions")).length, 0);
    assert.equal((await visits()).length, 2);
  });
  it("with the lock on, the draft is correctable but has no token, and the row holds no draft", async () => {
    s = build(false);
    const c = await talk({ intent: "BOOK_APPOINTMENT", patientName: "Asha", doctorName: "Dr Rao", newDate: "Monday", newTime: "11 am" }, ["Book Asha with Dr Rao on Monday at 11 am", "Actually 12 pm"]);
    assert.deepEqual([c.reply.draft?.startTime, c.reply.draft?.draftToken], ["12:00", undefined]);
    const [row] = await q(`select step, intent, state from public.ai_conversations where id = '${c.id}'`);
    assert.deepEqual([row.step, row.intent, row.state.draft, row.state.entities, row.state.path], ["idle", null, undefined, {}, "local"]);
  });
  /* On one server the second is stopped before it reaches the model (plan 100); on two, the database decides. */
  for (const [where, other, code] of [["on one server: one is answered, the other has to wait", () => s, "MESSAGE_IN_PROGRESS"], ["on two servers: one is answered, the other is told to reload", () => build(), "CONVERSATION_STALE"]] as const)
  it(`two messages at the same moment, ${where}`, async () => {
    model.push(says({ intent: "BOOK_APPOINTMENT", patientName: "Asha", doctorName: "Dr Rao", newDate: "Monday" }));
    const c = await s.assistant.createConversation(caller.reception, { surface: "staff" });
    const first = await s.assistant.sendMessage(caller.reception, c.id, { clientMessageId: randomUUID(), version: c.version, text: "Book Asha with Dr Rao on Monday" });
    const both = await Promise.allSettled([{ on: s, text: "11 am" }, { on: other(), text: "12 pm" }].map(({ on, text }) => on.assistant.sendMessage(caller.reception, c.id, { clientMessageId: randomUUID(), version: first.version, text })));
    assert.deepEqual(both.map((r) => (r.status === "fulfilled" ? "ok" : (r.reason as AppError).code)).sort(), [code, "ok"]);
  });
  it("another person can't read or continue it, and no name or message is stored", async () => {
    const c = await talk({ intent: "BOOK_APPOINTMENT", patientName: "Asha", doctorName: "Dr Rao", newDate: "Monday" }, ["Book Asha with Dr Rao on Monday", "Asha nahi, Bina"]);
    await assert.rejects(s.assistant.getConversation(caller.admin, c.id), codeIs("CONVERSATION_NOT_FOUND"));
    await assert.rejects(s.assistant.sendMessage(caller.admin, c.id, { clientMessageId: randomUUID(), version: c.version, text: "haan" }), codeIs("CONVERSATION_NOT_FOUND"));
    const stored = JSON.stringify([await q("select * from public.ai_conversations"), await q("select * from public.ai_requests")]);
    assert.doesNotMatch(stored, /asha|bina|rao|monday|nahi/i);
  });
});
