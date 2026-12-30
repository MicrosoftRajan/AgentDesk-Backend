/* Plan 98 steps 4 and 5: the patient assistant with the local model's path against real PostgreSQL, as
agentdesk_app (npm run test:pg). The replies are scripted; the reads, the ownership checks and Confirm are the
production ones. Patient A has 10:00 and B 10:30 tomorrow, both with Dr Rao. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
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
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const TOMORROW = "2026-11-27";
const a: Caller = { userId: IDS.users.patientA, role: "patient" };
const b: Caller = { userId: IDS.users.patientB, role: "patient" };

describe("patient assistant on the local model, on PostgreSQL (plan 98)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let pg: TestDatabase;
  let model: FakeLlmProvider;

  function build(confirm: boolean) {
    const db = pg.db as never;
    const clock = () => NOW;
    const services = {
      patients: createPatientsService({ repo: createDrizzlePatientsRepository(db), clock, timeZone: TZ }),
      doctors: createDoctorsService({ repo: createDrizzleDoctorsRepository(db), clock, timeZone: TZ }),
      appointments: createAppointmentsService({ repo: createDrizzleAppointmentsRepository(db), clock, timeZone: TZ }),
    };
    model = new FakeLlmProvider();
    const assistant = createAssistantService({
      conversations: createDrizzleConversationsRepository(db), patientExtraction: { provider: model, breaker: { state: "closed" }, maxTokens: 400, temperature: 0, draftsCanBeConfirmed: confirm },
      readerFor: (caller) => createServiceClinicReader({ caller, ...services, clock, timeZone: TZ }),
      draftKey: draftTokenKey(new TextEncoder().encode("test-secret-that-is-long-enough-0123456789")), clock, timeZone: TZ, schemaReady: () => true, patientSurface: () => true, limit: { max: 1000, windowMs: 1 }, log: () => {},
    });
    const say = async (who: Caller, text: string, reply: Partial<RawExtraction> = {}) => {
      model.push(says(reply));
      const c = await assistant.createConversation(who, { surface: "patient" });
      return { id: c.id, ...(await assistant.sendMessage(who, c.id, { clientMessageId: randomUUID(), version: c.version, text })) };
    };
    return { assistant, appointments: services.appointments, say };
  }
  const visits = async () => (await pg.admin("select id, status, start_time::text from public.appointments order by id")).rows;

  before(async () => void (pg = await createTestDatabase(URL_!)));
  after(async () => void (await pg?.drop()));
  beforeEach(async () => {
    await pg.admin(RESET_VISITS);
    await pg.admin("truncate public.ai_requests, public.ai_conversations cascade");
  });

  it("each patient reads only their own visits, and doctors and free times need no patient", async () => {
    const s = build(false);
    for (const [who, mine, other] of [[a, "10:00", "10:30"], [b, "10:30", "10:00"]] as const) {
      const { reply } = await s.say(who, "Show my appointments", { intent: "LIST_APPOINTMENTS" });
      assert.deepEqual([reply.choices!.length, reply.choices![0]!.label.includes(mine), JSON.stringify(reply).includes(other)], [1, true, false]);
    }
    assert.equal((await s.say(a, "Which doctors do you have?", { intent: "FIND_DOCTOR" })).reply.choices!.length, 2);
    const free = (await s.say(a, "Is Dr Rao free tomorrow?", { intent: "CHECK_AVAILABILITY", doctorName: "Dr Rao", newDate: "tomorrow" })).reply;
    assert.doesNotMatch(JSON.stringify(free.choices), /"10:00"|"10:30"/);
  });

  it("previous visits are the caller's own, newest first, without cancelled ones (plan 103)", async () => {
    const s = build(false);
    await pg.admin(`insert into public.appointments (patient_id, doctor_id, appointment_date, start_time, end_time, status, booked_by) values
      ('${IDS.patients.a}', '${IDS.doctors.rao}', '2026-11-10', '09:00', '09:30', 'completed', '${IDS.users.reception}'),
      ('${IDS.patients.a}', '${IDS.doctors.rao}', '2026-11-20', '12:00', '12:30', 'no_show', '${IDS.users.reception}'),
      ('${IDS.patients.a}', '${IDS.doctors.rao}', '2026-11-21', '13:00', '13:30', 'cancelled', '${IDS.users.reception}'),
      ('${IDS.patients.b}', '${IDS.doctors.rao}', '2026-11-19', '14:00', '14:30', 'completed', '${IDS.users.reception}')`);
    for (const [who, times] of [[a, ["12:00", "09:00"]], [b, ["14:00"]]] as const) {
      const { reply } = await s.say(who, "Show my previous appointments", { intent: "LIST_APPOINTMENTS" });
      assert.deepEqual([reply.message, reply.choices!.map((c) => /\d\d:\d\d/.exec(c.label)![0])], ["Your previous appointments:", times]);
    }
  });

  it("whatever a wrong model says about B, A gets nothing of B's, and nothing changes", async () => {
    const s = build(true);
    const before = await visits();
    for (const text of ["Cancel Bina Shah's appointment", "Cancel the 10:30 appointment tomorrow", "Cancel my 10:30 appointment tomorrow", "Show Bina's appointments", "Move Bina's visit to 11 am tomorrow"])
      for (const intent of ["CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT", "LIST_APPOINTMENTS", "BOOK_APPOINTMENT"] as const)
        for (const patientName of [null, "Bina", "Bina Shah"]) {
          const { reply } = await s.say(a, text, { intent, patientName, originalTime: "10:30", doctorName: "Dr Rao" });
          assert.doesNotMatch(JSON.stringify(reply.choices ?? []) + JSON.stringify(reply.draft ?? {}), /Bina|10:30/, text);
          assert.ok(!JSON.stringify(reply).includes(IDS.visits.b) && !JSON.stringify(reply).includes(IDS.patients.b), text);
          assert.equal(reply.draft, undefined, `${text} ${intent}`);
        }
    assert.deepEqual(await visits(), before);
  });

  it("locked: the sentence only. The stored row holds no draft and no name", async () => {
    const s = build(false);
    const r = await s.say(a, "Cancel my appointment", { intent: "CANCEL_APPOINTMENT" });
    assert.deepEqual([r.reply.kind, r.reply.draft], ["draft", undefined]);
    const [row] = (await pg.admin(`select step, state, last_reply from public.ai_conversations where id = '${r.id}'`)).rows;
    assert.deepEqual([row.step, row.state.draft], ["idle", undefined]);
    assert.doesNotMatch(JSON.stringify(row), /Asha|Rao|Cancel my/);
  });

  it("unlocked for this test: book, move and cancel are saved with history by the real appointment API", async () => {
    const s = build(true);
    const booked = await s.say(a, "Book me with Dr Rao tomorrow at 11 am", { intent: "BOOK_APPOINTMENT", doctorName: "Dr Rao", newDate: "tomorrow", newTime: "11 am" });
    assert.deepEqual([booked.reply.draft?.date, booked.reply.draft?.startTime], [TOMORROW, "11:00"]);
    const visit = await s.appointments.book(a, { doctorId: IDS.doctors.rao, date: TOMORROW, startTime: "11:00" });
    assert.match((await s.assistant.committed(a, booked.id, { version: booked.version, appointmentId: visit.id })).reply.message, /^Done\./);

    const cancelled = await s.say(a, "Cancel my 11 am appointment tomorrow", { intent: "CANCEL_APPOINTMENT", originalDate: "tomorrow", originalTime: "11 am" });
    assert.equal(cancelled.reply.draft?.appointmentId, visit.id);
    await s.appointments.cancel(a, visit.id);
    assert.match((await s.assistant.committed(a, cancelled.id, { version: cancelled.version, appointmentId: visit.id })).reply.message, /^Done\./);

    const moved = await s.say(a, "Move my appointment to tomorrow at 12 pm", { intent: "RESCHEDULE_APPOINTMENT", newDate: "tomorrow", newTime: "12 pm" });
    assert.deepEqual([moved.reply.draft?.appointmentId, moved.reply.draft?.startTime], [IDS.visits.a, "12:00"]);
    const next = await s.appointments.reschedule(a, IDS.visits.a, { date: TOMORROW, startTime: "12:00" });
    assert.match((await s.assistant.committed(a, moved.id, { version: moved.version, appointmentId: next.id })).reply.message, /^Done\./);
    assert.ok((await pg.admin("select count(*)::int as n from public.action_history")).rows[0].n >= 3);
    await assert.rejects(s.appointments.cancel(a, IDS.visits.b), { code: "APPOINTMENT_NOT_FOUND" });
  });
});
