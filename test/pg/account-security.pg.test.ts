/* Plan 82 on real PostgreSQL: migration 012, disabling, session races, bookable doctors and the
security history's grants. Needs TEST_DATABASE_URL (a local throwaway server). */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { assertSchemaReady } from "../../src/config/schema-check";
import { createDrizzleAppointmentsRepository } from "../../src/modules/appointments/appointments.repository";
import { createAppointmentsService } from "../../src/modules/appointments/appointments.service";
import { createDrizzleAuthRepository } from "../../src/modules/auth/auth.repository";
import { createChangeRequestsTx, createDrizzleChangeRequestsRepository } from "../../src/modules/change-requests/change-requests.repository";
import { createDrizzleDoctorsRepository } from "../../src/modules/doctors/doctors.repository";
import { createDrizzleFavouritesRepository } from "../../src/modules/favourites/favourites.repository";
import { createDrizzleStaffRepository } from "../../src/modules/staff/staff.repository";
import { hashToken } from "../../src/utils/token";
import { createTestDatabase, IDS, RESET_VISITS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();
const ROUNDS = 20;
const LATER = new Date(Date.now() + 3_600_000);
const { admin, admin2, reception, rao, patientA } = IDS.users;

describe("account security on PostgreSQL (plan 82)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let t: TestDatabase;
  let auth: ReturnType<typeof createDrizzleAuthRepository>;
  let staff: ReturnType<typeof createDrizzleStaffRepository>;
  before(async () => {
    t = await createTestDatabase(URL_!);
    auth = createDrizzleAuthRepository(t.db as never);
    staff = createDrizzleStaffRepository(t.db as never);
  });
  after(() => t?.drop());
  beforeEach(() => t.admin(`update public.users set disabled_at = null, token_version = 0; delete from public.refresh_tokens; delete from public.password_reset_tokens; delete from public.security_events;
    update public.profiles set role = 'admin' where id in ('${admin}', '${admin2}'); ${RESET_VISITS}`));
  const set = (id: string, actorId: string, disabled = true) => staff.setDisabled({ id, actorId, disabled, now: new Date() });
  const open = async (id: string) => (await t.admin(`select count(*)::int as n from public.refresh_tokens where user_id = '${id}' and revoked_at is null`)).rows[0].n as number;

  it("migration 012 changes nothing the second time, and the startup check accepts it", async () => {
    assert.deepEqual(t.idempotency.second, t.idempotency.first);
    await assertSchemaReady(t.db as never);
  });

  it("the server can add security events but not read, change or delete them", async () => {
    await t.appPool.query(`insert into public.security_events (event) values ('password_reset')`);
    for (const q of ["select * from public.security_events", "update public.security_events set event = 'signin_failed'", "delete from public.security_events"]) {
      await assert.rejects(t.appPool.query(q), { code: "42501" }, q);
    }
    await assert.rejects(t.appPool.query(`insert into public.security_events (event) values ('anything else')`), { code: "23514" });
  });

  it("disabling raises the version, ends sessions, cancels links and is recorded; enabling restores nothing old", async () => {
    await auth.createSession({ userId: reception, tokenVersion: 0, tokenHash: hashToken("s"), expiresAt: LATER });
    await auth.replacePasswordResetToken({ userId: reception, tokenHash: hashToken("r"), expiresAt: LATER, now: new Date() });
    const r = await set(reception, admin);
    assert.ok(r.status === "ok" && r.changed && r.member.disabled);
    assert.deepEqual(await auth.findAccess(reception), { role: "receptionist", tokenVersion: 1, disabled: true });
    assert.equal(await open(reception), 0);
    assert.equal((await auth.rotateRefreshToken({ tokenHash: hashToken("s"), newTokenHash: hashToken("s2"), now: new Date() })).status, "invalid");
    assert.equal((await auth.resetPassword({ tokenHash: hashToken("r"), passwordHash: "h", now: new Date() })).status, "invalid");
    assert.equal(await auth.createSession({ userId: reception, tokenVersion: 1, tokenHash: hashToken("n"), expiresAt: LATER }), false);
    await set(reception, admin, false);
    assert.deepEqual(await auth.findAccess(reception), { role: "receptionist", tokenVersion: 1, disabled: false });
    assert.equal((await auth.resetPassword({ tokenHash: hashToken("r"), passwordHash: "h", now: new Date() })).status, "invalid");
    assert.equal(await auth.createSession({ userId: reception, tokenVersion: 0, tokenHash: hashToken("o"), expiresAt: LATER }), false, "a sign-in that read the old version");
    const { rows } = await t.admin("select event, actor_id, target_id from public.security_events order by created_at");
    assert.deepEqual(rows, [
      { event: "staff_disabled", actor_id: admin, target_id: reception },
      { event: "staff_enabled", actor_id: admin, target_id: reception },
    ]);
    assert.equal((await set(patientA, admin)).status, "not_found");
  });

  it(`two admins disabling, or disabling and demoting, each other at once (${ROUNDS} rounds each): one active admin always stays`, async () => {
    for (let i = 0; i < ROUNDS * 2; i++) {
      await t.admin(`update public.users set disabled_at = null; update public.profiles set role = 'admin' where id in ('${admin}', '${admin2}')`);
      const second = i % 2 ? set(admin, admin2) : staff.changeRole({ id: admin, actorId: admin2, role: "receptionist", now: new Date() });
      await Promise.all([set(admin2, admin), second]);
      const { rows } = await t.admin(`select count(*)::int as n from public.profiles p join public.users u on u.id = p.id where p.role = 'admin' and u.disabled_at is null`);
      assert.equal(rows[0].n, 1, `round ${i}`);
    }
  });

  it(`a refresh or a sign-in at the same moment as disabling (${ROUNDS} rounds): no session survives, and nothing deadlocks`, async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await t.admin("update public.users set disabled_at = null, token_version = 0");
      const h = hashToken(`race-${i}`);
      await auth.createSession({ userId: reception, tokenVersion: 0, tokenHash: h, expiresAt: LATER });
      await auth.replacePasswordResetToken({ userId: reception, tokenHash: hashToken(`link-${i}`), expiresAt: LATER, now: new Date() });
      await Promise.all([
        auth.rotateRefreshToken({ tokenHash: h, newTokenHash: hashToken(`race-next-${i}`), now: new Date() }),
        auth.createSession({ userId: reception, tokenVersion: 0, tokenHash: hashToken(`race-in-${i}`), expiresAt: LATER }),
        auth.resetPassword({ tokenHash: hashToken(`link-${i}`), passwordHash: "h", now: new Date() }),
        set(reception, admin),
      ]);
      assert.equal(await open(reception), 0, `round ${i}`);
    }
  });

  it("a disabled doctor can't be booked anywhere, keeps their visits, and comes back as before", async () => {
    const doctors = createDrizzleDoctorsRepository(t.db as never);
    const favourites = createDrizzleFavouritesRepository(t.db as never);
    const requests = createDrizzleChangeRequestsRepository(t.db as never);
    const now = new Date("2026-11-26T05:20:00.000Z");
    const service = createAppointmentsService({ repo: createDrizzleAppointmentsRepository(t.db as never), clock: () => now, timeZone: "Asia/Kolkata" });
    const book = (startTime: string) => service.book({ userId: reception, role: "receptionist" } as never, { patientId: IDS.patients.a, doctorId: IDS.doctors.rao, date: "2026-11-27", startTime } as never);
    const seen = async () => ({
      listed: (await doctors.listDoctors({ sort: "name", order: "asc", limit: 10, offset: 0 })).rows.some((d) => d.id === IDS.doctors.rao),
      total: (await doctors.listDoctors({ sort: "name", order: "asc", limit: 10, offset: 0 })).total,
      active: (await doctors.findDoctor(IDS.doctors.rao))!.isActive,
      favourite: await favourites.isBookableDoctor(IDS.doctors.rao),
      card: (await createChangeRequestsTx(t.db as never).findDoctorCard(IDS.doctors.rao))!.isActive,
      eligible: (await requests.listEligibleDoctors("cardiology")).some((d) => d.id === IDS.doctors.rao),
    });
    assert.deepEqual(await seen(), { listed: true, total: 2, active: true, favourite: true, card: true, eligible: true });
    await book("11:00");
    assert.equal(await staff.countUpcomingVisits(IDS.doctors.rao, { date: "2026-11-27", time: "10:15" }), 2);

    await set(rao, admin);
    assert.deepEqual(await seen(), { listed: false, total: 1, active: false, favourite: false, card: false, eligible: false });
    await assert.rejects(book("11:30"), (e: { status?: number }) => e.status === 409 || e.status === 404);
    assert.equal(await staff.countUpcomingVisits(IDS.doctors.rao, { date: "2026-11-26", time: "10:50" }), 3, "visits are kept");

    await set(rao, admin, false);
    await book("11:30");
    await t.admin(`update public.doctors set is_active = false where id = '${IDS.doctors.rao}'`);
    await set(rao, admin);
    await set(rao, admin, false);
    assert.equal((await seen()).active, false, "a doctor hidden before stays hidden after enabling");
    await t.admin(`update public.doctors set is_active = true where id = '${IDS.doctors.rao}'`);
  });

  it("a disabled admin gets no new admin notifications", async () => {
    await set(admin2, admin);
    assert.deepEqual(await createChangeRequestsTx(t.db as never).listAdminProfileIds(), [admin]);
  });
});
