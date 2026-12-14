/* Plan 70d-2: approval cards against real PostgreSQL (npm run test:pg), as agentdesk_app with
migrations 000–011. Skipped unless TEST_DATABASE_URL points at a local throwaway server (harness.ts).

Drafts come from the real assistant service (only the model is scripted), reading the clinic through
the real services; cards go through the Drizzle actions repository; approval runs in the real
appointment writer's transaction. Sections: creating a card, token reuse against the real unique
constraint, approve in one transaction, races (25 rounds each), reject, expiry, grants. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { AppError } from "../../src/common/http";
import { createDrizzleActionsRepository } from "../../src/modules/ai/actions.repository";
import { createActionsService } from "../../src/modules/ai/actions.service";
import { createActionsSweeper } from "../../src/modules/ai/actions.sweeper";
import type { Envelope } from "../../src/modules/ai/assistant.envelope";
import { draftTokenKey } from "../../src/modules/ai/assistant.draft-token";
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
const ROUNDS = 25;
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const TOMORROW = "2026-11-27";
const MIN = 60_000;
const KEY = draftTokenKey(new TextEncoder().encode("test-secret-that-is-long-enough-0123456789"));

const caller = {
  admin: { userId: IDS.users.admin, role: "admin" },
  admin2: { userId: IDS.users.admin2, role: "admin" },
  reception: { userId: IDS.users.reception, role: "receptionist" },
} satisfies Record<string, Caller>;

const env = (next: Envelope["next"]): Step => ({ kind: "json", value: { intent: "BOOK_APPOINTMENT", language: "hinglish", entities: {}, next } });
/* Rao works 09:00–13:00; A has 10:00 and B 10:30 tomorrow, so "11 baje" can only be 11:00. */
const BOOK_TEXT = "Asha ko kal Dr Rao ke saath 11 baje book karo";
const BOOK_STEPS = (): Step[] => [
  env({ type: "tool", name: "find_patient", args: { query: "Asha" } }),
  env({ type: "tool", name: "search_doctors", args: { name: "Rao" } }),
  env({ type: "answer" }),
];

describe("approval cards on PostgreSQL (plan 70d-2)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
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
    const actionsRepo = createDrizzleActionsRepository(db);
    const provider = new FakeLlmProvider();
    const common = { conversations, readerFor, draftKey: KEY, clock, timeZone: TZ, schemaReady: () => true };
    return {
      provider,
      actionsRepo,
      conversations,
      assistant: createAssistantService({ ...common, provider, log: () => {} }),
      actions: createActionsService({ ...common, actions: actionsRepo, appointmentsRepo }),
      sweeperAt: (at: Date) => createActionsSweeper({ actions: actionsRepo, clock: () => at }),
    };
  }

  const q = async (text: string) => (await pg.admin(text)).rows;
  const count = async (table: string, where = "true") => Number((await q(`select count(*)::int as n from public.${table} where ${where}`))[0].n);

  /* A real conversation that ends in a booking draft for Asha with Rao tomorrow at 11:00. */
  async function draft(who: Caller = caller.reception) {
    s.provider.push(...BOOK_STEPS());
    const c = await s.assistant.createConversation(who, { surface: "staff" });
    const r = await s.assistant.sendMessage(who, c.id, { clientMessageId: randomUUID(), version: c.version, text: BOOK_TEXT });
    assert.equal(r.reply.kind, "draft", JSON.stringify(r.reply));
    assert.equal(r.reply.draft?.startTime, "11:00");
    return { conversationId: c.id, version: r.version, token: r.reply.draft!.draftToken! };
  }

  /* A pending card inserted directly (for the race rounds). */
  async function insertCard(expiresAt = new Date(NOW.getTime() + 30 * MIN)) {
    const payload = { v: 1, action: "book", patientId: IDS.patients.a, doctorId: IDS.doctors.rao, date: TOMORROW, startTime: "11:00" };
    const [row] = await q(`insert into public.ai_actions (action_type, requested_by, doctor_id, related_patient_id, payload, ai_summary, expires_at)
      values ('book', '${IDS.users.reception}', '${IDS.doctors.rao}', '${IDS.patients.a}', '${JSON.stringify(payload)}', 'book · ${TOMORROW} 11:00', '${expiresAt.toISOString()}') returning id`);
    return row.id as string;
  }

  const codeOf = (r: PromiseSettledResult<unknown>) => {
    if (r.status === "fulfilled") return "ok";
    assert.ok(r.reason instanceof AppError, `unexpected error: ${(r.reason as Error)?.message}`);
    return r.reason.code;
  };

  before(async () => {
    pg = await createTestDatabase(URL_!);
    s = build();
  });
  after(async () => {
    await pg?.drop();
  });
  beforeEach(async () => {
    // Also empties ai_actions (it references appointments).
    await pg.admin(RESET_VISITS);
  });

  describe("creating a card", () => {
    it("one pending card, the conversation released and every other admin notified, in one transaction", async () => {
      const d = await draft();
      const card = await s.actions.create(caller.reception, { draftToken: d.token, reason: "Follow-up" });
      assert.equal(card.status, "pending");
      assert.deepEqual([card.doctor?.name, card.patient?.name, card.date, card.startTime], ["Anita Rao", "Asha Verma", TOMORROW, "11:00"]);

      const [row] = await q(`select * from public.ai_actions where id = '${card.id}'`);
      assert.equal(row.status, "pending");
      assert.equal(row.expires_at.toISOString(), new Date(NOW.getTime() + 30 * MIN).toISOString());
      assert.equal(row.user_input, null);
      assert.equal(row.ai_summary, `book · ${TOMORROW} 11:00`);
      assert.equal(row.draft_token_hash, createHash("sha256").update(d.token).digest("hex"));
      assert.deepEqual([row.decided_by, row.decided_at, row.decision_note], [null, null, null]);
      assert.equal(row.related_patient_id, IDS.patients.a);
      assert.equal(row.doctor_id, IDS.doctors.rao);

      const notes = await q(`select user_id, type, message from public.notifications where related_ai_action_id = '${card.id}' order by user_id`);
      assert.deepEqual(notes.map((n) => [n.user_id, n.type]), [[IDS.users.admin, "action_pending"], [IDS.users.admin2, "action_pending"]]);
      assert.ok(notes.every((n) => !n.message.includes("Asha") && !n.message.includes("Rao")));

      const [conversation] = await q(`select step, version, last_reply, state ? 'draft' as has_draft from public.ai_conversations where id = '${d.conversationId}'`);
      assert.deepEqual(conversation, { step: "idle", version: d.version + 1, last_reply: null, has_draft: false });
      assert.equal(await count("appointments"), 2, "a card changes no appointment");
    });

    it("token reuse: the second send is DRAFT_INVALID, and the real unique constraint rolls back a racing insert", async () => {
      const d = await draft();
      await s.actions.create(caller.reception, { draftToken: d.token });
      await assert.rejects(s.actions.create(caller.reception, { draftToken: d.token }), (e: AppError) => e.code === "DRAFT_INVALID");
      assert.equal(await count("ai_actions"), 1);

      // A second conversation whose release succeeds, with the first card's hash: the insert hits
      // ai_actions_draft_token_hash_unique and the release is rolled back with it.
      const other = await draft(caller.admin);
      const [first] = await q(`select * from public.ai_actions`);
      const result = await s.actionsRepo.create({
        card: {
          action: "book",
          requestedBy: IDS.users.admin,
          doctorId: IDS.doctors.rao,
          patientId: IDS.patients.a,
          appointmentId: null,
          payload: first.payload,
          aiSummary: first.ai_summary,
          draftTokenHash: first.draft_token_hash,
          expiresAt: new Date(NOW.getTime() + 30 * MIN),
        },
        release: { conversationId: other.conversationId, profileId: IDS.users.admin, version: other.version },
        notice: { title: "t", message: "m" },
        now: NOW,
      });
      assert.deepEqual(result, { status: "draft_invalid" });
      assert.equal(await count("ai_actions"), 1);
      assert.equal((await q(`select step from public.ai_conversations where id = '${other.conversationId}'`))[0].step, "draft_ready");
      // And directly, as agentdesk_app:
      await assert.rejects(
        pg.appPool.query(
          `insert into public.ai_actions (action_type, requested_by, payload, ai_summary, expires_at, draft_token_hash) values ('book', $1, '{}', 'x', now(), $2)`,
          [IDS.users.admin, first.draft_token_hash],
        ),
        (e: { code?: string; constraint?: string }) => e.code === "23505" && e.constraint === "ai_actions_draft_token_hash_unique",
      );
    });
  });

  describe("deciding a card", () => {
    it("approve writes one appointment, one history row with approved_by and ai_action_id, and the decided card", async () => {
      const d = await draft();
      const card = await s.actions.create(caller.reception, { draftToken: d.token });
      const result = await s.actions.approve(caller.admin, card.id);
      assert.equal(result.action.status, "approved");
      assert.equal(result.appointment.startTime, "11:00");

      const booked = await q(`select id, booked_by from public.appointments where appointment_date = '${TOMORROW}' and start_time = '11:00' and status = 'scheduled'`);
      assert.equal(booked.length, 1);
      assert.equal(booked[0].booked_by, IDS.users.reception);
      const history = await q(`select action_type, performed_by, approved_by, ai_action_id, appointment_id from public.action_history`);
      assert.deepEqual(history, [{ action_type: "book", performed_by: IDS.users.reception, approved_by: IDS.users.admin, ai_action_id: card.id, appointment_id: booked[0].id }]);
      const [row] = await q(`select status, decided_by, decided_at from public.ai_actions where id = '${card.id}'`);
      assert.deepEqual([row.status, row.decided_by, row.decided_at?.toISOString()], ["approved", IDS.users.admin, NOW.toISOString()]);
    });

    it(`two admins approving at once (${ROUNDS} rounds): one appointment, one ACTION_NOT_PENDING, never a raw error`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await pg.admin(RESET_VISITS);
        const id = await insertCard();
        const results = await Promise.allSettled([s.actions.approve(caller.admin, id), s.actions.approve(caller.admin2, id)]);
        assert.deepEqual(results.map(codeOf).sort(), ["ACTION_NOT_PENDING", "ok"], `round ${round}`);
        assert.equal(await count("appointments", `start_time = '11:00'`), 1, `round ${round}`);
        assert.equal(await count("action_history"), 1, `round ${round}`);
      }
    });

    it(`approve racing the expiry sweep (${ROUNDS} rounds): approved with one appointment, or expired with none`, async () => {
      const later = s.sweeperAt(new Date(NOW.getTime() + 31 * MIN));
      const seen = new Set<string>();
      for (let round = 0; round < ROUNDS; round++) {
        await pg.admin(RESET_VISITS);
        // Unexpired for the approval's clock (NOW), expired for the sweeper's.
        const id = await insertCard(new Date(NOW.getTime() + 30 * MIN));
        const [approval] = await Promise.allSettled([s.actions.approve(caller.admin, id), later.sweep()]);
        const [card] = await q(`select status from public.ai_actions where id = '${id}'`);
        const appointments = await count("appointments", `start_time = '11:00'`);
        if (card.status === "approved") {
          assert.equal(codeOf(approval), "ok");
          assert.equal(appointments, 1);
        } else {
          assert.equal(card.status, "expired");
          assert.equal(codeOf(approval), "ACTION_NOT_PENDING");
          assert.equal(appointments, 0);
          assert.equal(await count("action_history"), 0);
        }
        seen.add(card.status);
      }
      assert.ok(seen.size >= 1);
    });

    it("a slot taken before approval: 409 SLOT_NOT_AVAILABLE with alternatives; the card stays pending and nothing is written", async () => {
      const id = await insertCard();
      await pg.admin(`insert into public.appointments (patient_id, doctor_id, appointment_date, start_time, end_time, status, booked_by)
        values ('${IDS.patients.b}', '${IDS.doctors.rao}', '${TOMORROW}', '11:00', '11:30', 'scheduled', '${IDS.users.admin}')`);
      await assert.rejects(s.actions.approve(caller.admin, id), (e: AppError) => {
        assert.equal(e.code, "SLOT_NOT_AVAILABLE");
        assert.ok((e.alternatives ?? []).length > 0);
        return true;
      });
      const [row] = await q(`select status, decided_by from public.ai_actions where id = '${id}'`);
      assert.deepEqual(row, { status: "pending", decided_by: null });
      assert.equal(await count("action_history"), 0);
    });

    it("reject records who, when and the note, and touches no appointment", async () => {
      const id = await insertCard();
      const card = await s.actions.reject(caller.admin, id, { note: "Patient called back" });
      assert.equal(card.status, "rejected");
      const [row] = await q(`select status, decided_by, decision_note from public.ai_actions where id = '${id}'`);
      assert.deepEqual(row, { status: "rejected", decided_by: IDS.users.admin, decision_note: "Patient called back" });
      assert.equal(await count("appointments"), 2);
      assert.equal(await count("action_history"), 0);
      await assert.rejects(s.actions.approve(caller.admin2, id), (e: AppError) => e.code === "ACTION_NOT_PENDING");
    });

    it("counts by effective status: a late pending card counts as expired; a receptionist counts only their own", async () => {
      await insertCard();
      await insertCard(new Date(NOW.getTime() - MIN));
      const rejected = await insertCard();
      await q(`update public.ai_actions set status = 'rejected', decided_by = '${IDS.users.admin}', decided_at = now() where id = '${rejected}'`);
      const other = await insertCard();
      await q(`update public.ai_actions set requested_by = '${IDS.users.admin2}' where id = '${other}'`);
      const page = { page: 1, pageSize: 20 };
      assert.deepEqual((await s.actions.list(caller.admin, page)).counts, { pending: 2, approved: 0, rejected: 1, expired: 1 });
      assert.deepEqual((await s.actions.list(caller.reception, page)).counts, { pending: 1, approved: 0, rejected: 1, expired: 1 });
      // A status filter narrows the list, never the counts.
      const pendingOnly = await s.actions.list(caller.admin, { ...page, status: "pending" });
      assert.equal(pendingOnly.actions.length, 2);
      assert.deepEqual(pendingOnly.counts, { pending: 2, approved: 0, rejected: 1, expired: 1 });
    });

    it("the expiry sweep expires only past-due pending cards, leaving the decision columns empty", async () => {
      const due = await insertCard(new Date(NOW.getTime() - MIN));
      const fresh = await insertCard(new Date(NOW.getTime() + MIN));
      const decided = await insertCard(new Date(NOW.getTime() - MIN));
      await q(`update public.ai_actions set status = 'rejected', decided_by = '${IDS.users.admin}', decided_at = now() where id = '${decided}'`);
      assert.equal(await s.sweeperAt(NOW).sweep(), 1);
      const rows = await q(`select id, status, decided_by, decided_at from public.ai_actions order by created_at`);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      assert.deepEqual([byId[due].status, byId[due].decided_by, byId[due].decided_at], ["expired", null, null]);
      assert.equal(byId[fresh].status, "pending");
      assert.equal(byId[decided].status, "rejected");
    });
  });

  describe("grants", () => {
    it("agentdesk_app can read, insert and update cards, never delete them", async () => {
      await insertCard();
      await assert.rejects(pg.appPool.query(`delete from public.ai_actions`), (e: { code?: string }) => e.code === "42501");
      assert.equal(await count("ai_actions"), 1);
    });
  });
});
