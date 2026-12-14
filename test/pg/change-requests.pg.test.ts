/* Plan 55b. Change requests against real PostgreSQL (npm run test:pg). Skipped unless
TEST_DATABASE_URL points at a local throwaway server (see harness.ts). Sections: migration replay and
idempotency, database constraints and grants, concurrency (25 rounds per race), rollback, holds in
every free-time reader, and the isolation level. */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { AppError } from "../../src/common/http";
import { createDrizzleAppointmentsRepository, type AppointmentsRepository, type AppointmentsTx } from "../../src/modules/appointments/appointments.repository";
import { createAppointmentsService } from "../../src/modules/appointments/appointments.service";
import type { Caller } from "../../src/modules/appointments/appointments.types";
import { createDrizzleChangeRequestsRepository } from "../../src/modules/change-requests/change-requests.repository";
import { createChangeRequestsService } from "../../src/modules/change-requests/change-requests.service";
import { createDrizzleDoctorsRepository } from "../../src/modules/doctors/doctors.repository";
import { createDoctorsService } from "../../src/modules/doctors/doctors.service";
import { createTestDatabase, IDS, RESET_VISITS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();
const ROUNDS = 25;
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata. */
const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";
const TOMORROW = "2026-11-27";

const caller = {
  admin: { userId: IDS.users.admin, role: "admin" },
  admin2: { userId: IDS.users.admin2, role: "admin" },
  reception: { userId: IDS.users.reception, role: "receptionist" },
  rao: { userId: IDS.users.rao, role: "doctor" },
  patientA: { userId: IDS.users.patientA, role: "patient" },
  patientB: { userId: IDS.users.patientB, role: "patient" },
} satisfies Record<string, Caller>;

/* Wraps a repository so one transaction step throws right after it ran: the failure lands inside the
transaction, exactly where a real fault would. */
type Step = "insertAppointment" | "insertHistory" | "updateRequest" | "insertEvent" | "insertNotification";
function failing(repo: AppointmentsRepository, step: Step): AppointmentsRepository {
  return {
    ...repo,
    transaction: (fn) =>
      repo.transaction((tx) => {
        const original = tx[step] as (...args: unknown[]) => Promise<unknown>;
        const wrapped: AppointmentsTx = {
          ...tx,
          [step]: async (...args: unknown[]) => {
            await original(...args);
            throw new Error(`injected failure after ${step}`);
          },
        };
        return fn(wrapped);
      }),
  };
}

/* A losing racer must get a clean 409, never a deadlock or a raw database error. */
function settledCodes(results: PromiseSettledResult<unknown>[]) {
  return results.map((r) => {
    if (r.status === "fulfilled") return "ok";
    assert.ok(r.reason instanceof AppError, `unexpected error: ${(r.reason as Error)?.message}`);
    assert.equal(r.reason.status, 409);
    return r.reason.code;
  });
}

describe("change requests on PostgreSQL (plan 55b)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let pg: TestDatabase;
  let services: ReturnType<typeof build>;

  function build(repoOverride?: AppointmentsRepository) {
    const appointmentsRepo = repoOverride ?? createDrizzleAppointmentsRepository(pg.db as never);
    const doctorsRepo = createDrizzleDoctorsRepository(pg.db as never);
    const deps = { clock: () => NOW, timeZone: TZ };
    return {
      appointments: createAppointmentsService({ repo: appointmentsRepo, ...deps }),
      doctors: createDoctorsService({ repo: doctorsRepo, ...deps }),
      requests: createChangeRequestsService({
        appointmentsRepo,
        changeRequestsRepo: createDrizzleChangeRequestsRepository(pg.db as never),
        doctorsRepo,
        ...deps,
      }),
    };
  }

  const count = async (table: string, where = "true") => Number((await pg.admin(`select count(*)::int as n from public.${table} where ${where}`)).rows[0].n);
  const freeAt = async (doctorId: string, time: string, date = TOMORROW) =>
    (await services.doctors.availability(doctorId, date, "admin")).slots.some((s) => s.startTime === time);
  const open = (appointmentId: string = IDS.visits.a) =>
    services.requests.create(caller.rao, { appointmentId, kind: "replace_doctor", reason: "Emergency", isEmergency: true });
  const proposeMehta = (id: string, startTime = "11:00", who: Caller = caller.admin) =>
    services.requests.propose(who, id, { doctorId: IDS.doctors.mehta, date: TOMORROW, startTime });

  before(async () => {
    pg = await createTestDatabase(URL_!);
    services = build();
  });
  after(async () => {
    await pg?.drop();
  });
  beforeEach(async () => {
    await pg.admin(RESET_VISITS);
  });

  describe("migration replay", () => {
    it("000 … 011 apply on a fresh database, and a second run of 010 and 011 changes nothing", () => {
      assert.deepEqual(pg.idempotency.second, pg.idempotency.first);
    });

    it("the startup schema check passes on the migrated database", async () => {
      const { assertSchemaReady } = await import("../../src/config/schema-check");
      await assertSchemaReady(pg.db as never);
    });
  });

  describe("constraints and grants (as agentdesk_app)", () => {
    const app = (text: string, values: unknown[] = []) => pg.appPool.query(text, values);
    const rejects = async (text: string, values: unknown[], expected: { code: string; constraint?: string }) => {
      await assert.rejects(app(text, values), (error: { code?: string; constraint?: string }) => {
        assert.equal(error.code, expected.code);
        if (expected.constraint) assert.equal(error.constraint, expected.constraint);
        return true;
      });
    };
    const insertRequest = `insert into public.appointment_change_requests (appointment_id, doctor_id, requested_by, kind, reason) values ($1, $2, $3, 'replace_doctor', 'x') returning id`;
    const awaitingRequest = `insert into public.appointment_change_requests
      (appointment_id, doctor_id, requested_by, kind, reason, status, proposed_doctor_id, proposed_date, proposed_start_time, proposed_end_time, proposed_by, proposed_at)
      values ($1, $2, $3, 'replace_doctor', 'x', 'awaiting_patient_confirmation', $4, '${TOMORROW}', '11:00', '11:30', $5, now()) returning id`;

    it("one_open_change_request: a second open request for a visit is refused", async () => {
      await app(insertRequest, [IDS.visits.a, IDS.doctors.rao, IDS.users.rao]);
      await rejects(insertRequest, [IDS.visits.a, IDS.doctors.rao, IDS.users.rao], { code: "23505", constraint: "one_open_change_request" });
    });

    it("change_request_slot_hold: two proposals can't hold the same slot", async () => {
      await app(awaitingRequest, [IDS.visits.a, IDS.doctors.rao, IDS.users.rao, IDS.doctors.mehta, IDS.users.admin]);
      await rejects(awaitingRequest, [IDS.visits.b, IDS.doctors.rao, IDS.users.rao, IDS.doctors.mehta, IDS.users.admin], {
        code: "23505",
        constraint: "change_request_slot_hold",
      });
    });

    it("the status checks reject inconsistent rows", async () => {
      const { rows } = await app(insertRequest, [IDS.visits.a, IDS.doctors.rao, IDS.users.rao]);
      const id = rows[0].id as string;
      // A proposal on a Pending request.
      await rejects(
        `update public.appointment_change_requests set proposed_doctor_id = $2, proposed_date = '${TOMORROW}', proposed_start_time = '11:00', proposed_end_time = '11:30', proposed_by = $3, proposed_at = now() where id = $1`,
        [id, IDS.doctors.mehta, IDS.users.admin],
        { code: "23514", constraint: "change_requests_proposal_status_check" },
      );
      // A patient response on a request that isn't Approved.
      await rejects(
        `update public.appointment_change_requests set patient_response_by = $2, patient_response_at = now(), confirmation_method = 'in_app' where id = $1`,
        [id, IDS.users.patientA],
        { code: "23514", constraint: "change_requests_response_status_check" },
      );
      // A final status without decided_at.
      await rejects(`update public.appointment_change_requests set status = 'rejected' where id = $1`, [id], { code: "23514", constraint: "change_requests_decided_check" });
      // Approved without a result appointment.
      await pg.admin(`update public.appointment_change_requests set status = 'under_review' where id = '${id}'`);
      await rejects(
        `update public.appointment_change_requests set status = 'approved', decided_by = $2, decided_at = now(),
           proposed_doctor_id = $3, proposed_date = '${TOMORROW}', proposed_start_time = '11:00', proposed_end_time = '11:30', proposed_by = $2, proposed_at = now(),
           patient_response_by = $4, patient_response_at = now(), confirmation_method = 'in_app' where id = $1`,
        [id, IDS.users.admin, IDS.doctors.mehta, IDS.users.patientA],
        { code: "23514", constraint: "change_requests_approved_check" },
      );
      // An event must name exactly one target.
      await rejects(`insert into public.change_request_events (actor_id, actor_role, to_status) values ($1, 'admin', 'pending')`, [IDS.users.admin], {
        code: "23514",
        constraint: "change_request_events_target_check",
      });
    });

    it("agentdesk_app can't delete requests, nor update or delete events", async () => {
      const id = (await open()).id;
      await rejects(`delete from public.appointment_change_requests where id = $1`, [id], { code: "42501" });
      await rejects(`update public.change_request_events set note = 'x' where change_request_id = $1`, [id], { code: "42501" });
      await rejects(`delete from public.change_request_events where change_request_id = $1`, [id], { code: "42501" });
    });
  });

  describe("concurrency", () => {
    it(`a booking and a proposal for the same slot: one appointment or one hold, never both (${ROUNDS} rounds)`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await pg.admin(RESET_VISITS);
        const id = (await open()).id;
        const results = await Promise.allSettled([
          proposeMehta(id),
          services.appointments.book(caller.reception, { patientId: IDS.patients.b, doctorId: IDS.doctors.mehta, date: TOMORROW, startTime: "11:00" }),
        ]);
        const codes = settledCodes(results);
        assert.equal(codes.filter((c) => c === "ok").length, 1, `round ${round}: ${codes}`);
        const holds = await count("appointment_change_requests", `status = 'awaiting_patient_confirmation'`);
        const booked = await count("appointments", `doctor_id = '${IDS.doctors.mehta}' and start_time = '11:00' and status = 'scheduled'`);
        assert.equal(holds + booked, 1, `round ${round}`);
      }
    });

    it(`two proposals for one slot on different requests: one hold (${ROUNDS} rounds)`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await pg.admin(RESET_VISITS);
        const first = (await open(IDS.visits.a)).id;
        const second = (await open(IDS.visits.b)).id;
        const codes = settledCodes(await Promise.allSettled([proposeMehta(first, "11:00", caller.admin), proposeMehta(second, "11:00", caller.admin2)]));
        assert.equal(codes.filter((c) => c === "ok").length, 1, `round ${round}: ${codes}`);
        assert.equal(await count("appointment_change_requests", `status = 'awaiting_patient_confirmation'`), 1);
        assert.equal(await count("notifications", `type = 'confirmation_needed'`), 1);
      }
    });

    it(`two bookings for one slot still give one appointment (${ROUNDS} rounds)`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await pg.admin(RESET_VISITS);
        const book = (patientId: string) => services.appointments.book(caller.reception, { patientId, doctorId: IDS.doctors.mehta, date: TOMORROW, startTime: "12:00" });
        const codes = settledCodes(await Promise.allSettled([book(IDS.patients.a), book(IDS.patients.b)]));
        assert.equal(codes.filter((c) => c === "ok").length, 1);
        assert.equal(await count("appointments", `doctor_id = '${IDS.doctors.mehta}' and start_time = '12:00'`), 1);
      }
    });

    it(`two admins proposing on one request: one proposal, one patient notification (${ROUNDS} rounds)`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await pg.admin(RESET_VISITS);
        const id = (await open()).id;
        const codes = settledCodes(await Promise.allSettled([proposeMehta(id, "11:00", caller.admin), proposeMehta(id, "11:30", caller.admin2)]));
        assert.equal(codes.filter((c) => c === "ok").length, 1, `round ${round}: ${codes}`);
        assert.equal(await count("notifications", `type = 'confirmation_needed'`), 1);
        assert.equal(await count("change_request_events", `to_status = 'awaiting_patient_confirmation'`), 1);
      }
    });

    const races: Array<[string, (id: string) => Promise<unknown>]> = [
      ["pull-back", (id) => services.requests.pullBack(caller.admin, id, {})],
      ["reject", (id) => services.requests.reject(caller.admin, id, { note: "No cover" })],
      ["phone confirmation", (id) => services.requests.confirm(caller.reception, id, { method: "phone" })],
    ];
    for (const [name, rival] of races) {
      it(`patient accept vs ${name}: exactly one wins, history at most once (${ROUNDS} rounds)`, async () => {
        for (let round = 0; round < ROUNDS; round++) {
          await pg.admin(RESET_VISITS);
          const id = (await open()).id;
          await proposeMehta(id);
          const codes = settledCodes(await Promise.allSettled([services.requests.confirm(caller.patientA, id, {}), rival(id)]));
          assert.equal(codes.filter((c) => c === "ok").length, 1, `round ${round}: ${codes}`);
          const approved = await count("appointment_change_requests", `status = 'approved'`);
          assert.equal(await count("action_history", `change_request_id is not null`), approved);
          assert.equal(await count("appointments", `status = 'scheduled' and rescheduled_from = '${IDS.visits.a}'`), approved);
          assert.equal(await count("change_request_events", `to_status in ('approved','rejected') or (to_status = 'under_review' and from_status = 'awaiting_patient_confirmation')`), 1);
        }
      });
    }
  });

  describe("rollback", () => {
    for (const step of ["insertAppointment", "insertHistory", "updateRequest", "insertEvent", "insertNotification"] as const) {
      it(`a failure after ${step} during accept leaves every table as it was`, async () => {
        const id = (await open()).id;
        await proposeMehta(id);
        const tables = ["appointments", "action_history", "appointment_change_requests", "change_request_events", "notifications"];
        const before = await Promise.all(tables.map((t) => pg.admin(`select * from public.${t} order by 1`).then((r) => JSON.stringify(r.rows))));
        const broken = build(failing(createDrizzleAppointmentsRepository(pg.db as never), step));
        await assert.rejects(broken.requests.confirm(caller.patientA, id, {}), /injected failure/);
        const afterRows = await Promise.all(tables.map((t) => pg.admin(`select * from public.${t} order by 1`).then((r) => JSON.stringify(r.rows))));
        assert.deepEqual(afterRows, before);
      });
    }
  });

  describe("holds in every free-time reader", () => {
    it("availability, the month view, booking and the options route all treat a held slot as taken", async () => {
      const id = (await open()).id;
      assert.ok(await freeAt(IDS.doctors.mehta, "11:00"));
      const monthBefore = (await services.doctors.monthAvailability(IDS.doctors.mehta, "2026-11", "admin")).days.find((d) => d.date === TOMORROW)!.freeSlots;
      await proposeMehta(id);
      assert.ok(!(await freeAt(IDS.doctors.mehta, "11:00")));
      const monthHeld = (await services.doctors.monthAvailability(IDS.doctors.mehta, "2026-11", "admin")).days.find((d) => d.date === TOMORROW)!.freeSlots;
      assert.equal(monthHeld, monthBefore - 1);
      await assert.rejects(
        services.appointments.book(caller.patientB, { doctorId: IDS.doctors.mehta, date: TOMORROW, startTime: "11:00" }),
        (e: AppError) => e.code === "SLOT_NOT_AVAILABLE",
      );
      const options = await services.requests.options(caller.admin, id, TOMORROW);
      assert.deepEqual(options.replacements.map((r) => r.doctor.id), [IDS.doctors.mehta]);
      assert.ok(!options.replacements[0]!.slots.some((s) => s.startTime === "11:00"));
    });

    it("decline releases the slot; accept turns it into a booked appointment", async () => {
      const id = (await open()).id;
      await proposeMehta(id);
      await services.requests.decline(caller.patientA, id, { note: "No" });
      assert.ok(await freeAt(IDS.doctors.mehta, "11:00"));
      await proposeMehta(id);
      const done = await services.requests.confirm(caller.patientA, id, {});
      assert.equal(done.status, "approved");
      assert.ok(!(await freeAt(IDS.doctors.mehta, "11:00")));
      assert.ok(await freeAt(IDS.doctors.rao, "10:00"));
      const history = await pg.admin(`select action_type, performed_by, approved_by, change_request_id from public.action_history where change_request_id = '${id}'`);
      assert.deepEqual(history.rows, [{ action_type: "reassign", performed_by: IDS.users.patientA, approved_by: IDS.users.admin, change_request_id: id }]);
    });

    it("a patient cancelling the visit withdraws the request and frees the hold", async () => {
      const id = (await open()).id;
      await proposeMehta(id);
      await services.appointments.cancel(caller.patientA, IDS.visits.a);
      assert.equal((await pg.admin(`select status from public.appointment_change_requests where id = '${id}'`)).rows[0].status, "withdrawn");
      assert.ok(await freeAt(IDS.doctors.mehta, "11:00"));
    });
  });

  it("the writer's transactions run at READ COMMITTED", async () => {
    const level = await pg.db.transaction(async (tx) => (await tx.execute(sql`select current_setting('transaction_isolation') as level`)).rows[0]);
    assert.deepEqual(level, { level: "read committed" });
  });
});
