/* Checks the SQL the Drizzle appointments repository sends, without a database: the pool is
replaced so every statement is captured instead of run. This proves the doctor-day lock, the row
lock and the read scopes are in the statements themselves, inside one transaction. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../src/models";
import { createDrizzleAppointmentsRepository } from "../src/modules/appointments/appointments.repository";

type Captured = { text: string; values: unknown[] };

function capture() {
  const statements: Captured[] = [];
  const pool = new Pool({ host: "127.0.0.1", port: 1 });
  const fakeQuery = async (config: string | { text: string; values?: unknown[] }, values: unknown[] = []) => {
    const text = typeof config === "string" ? config : config.text;
    statements.push({ text, values: typeof config === "string" ? values : (config.values ?? values) });
    return { rows: [], rowCount: 0, fields: [], command: "SELECT" };
  };
  Object.assign(pool, { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) });
  const repo = createDrizzleAppointmentsRepository(drizzle(pool, { schema }) as never);
  return { repo, statements };
}

const APPT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PATIENT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DOCTOR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LOGIN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

describe("Drizzle appointments repository SQL", () => {
  it("locks the doctor day and the row inside one transaction", async () => {
    const { repo, statements } = capture();
    await repo.transaction(async (tx) => {
      await tx.lockDoctorDay(DOCTOR, "2026-11-27");
      await tx.findForUpdate(APPT, PATIENT);
    });
    const texts = statements.map((s) => s.text.toLowerCase());
    assert.equal(texts[0], "begin");
    assert.equal(texts.at(-1), "commit");
    const lock = statements.find((s) => /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/.test(s.text));
    assert.ok(lock, "advisory lock");
    assert.deepEqual(lock.values, [`${DOCTOR}:2026-11-27`]);
    const row = statements.find((s) => / for update$/i.test(s.text));
    assert.ok(row, "FOR UPDATE");
    assert.match(row.text, /"appointments"\."id" = \$1 and "appointments"\."patient_id" = \$2/);
    assert.deepEqual(row.values.slice(0, 2), [APPT, PATIENT]);
  });

  it("rolls back when the work throws", async () => {
    const { repo, statements } = capture();
    await assert.rejects(
      repo.transaction(async (tx) => {
        await tx.lockDoctorDay(DOCTOR, "2026-11-27");
        throw new Error("slot gone");
      }),
    );
    assert.equal(statements.at(-1)!.text.toLowerCase(), "rollback");
  });

  it("runs the slot recheck queries on the transaction connection", async () => {
    const { repo, statements } = capture();
    await repo.transaction(async (tx) => {
      await tx.listSchedules(DOCTOR, 5);
      await tx.isOnDayOff(DOCTOR, "2026-11-27");
      await tx.listBooked(DOCTOR, "2026-11-27");
    });
    const inside = statements.slice(1, -1).map((s) => s.text);
    assert.equal(inside.length, 3);
    assert.match(inside[0]!, /from "doctor_schedules"/);
    assert.match(inside[1]!, /from "doctor_unavailability"/);
    assert.match(inside[2]!, /"appointments"\."status" not in \(\$\d+, \$\d+\)/);
  });

  it("limits a doctor's reads to their own appointments in the same statement", async () => {
    const { repo, statements } = capture();
    await repo.findById(APPT, { kind: "doctor", profileId: LOGIN });
    await repo.list({ scope: { kind: "doctor", profileId: LOGIN }, order: "asc", limit: 20, offset: 0 });
    for (const s of statements) {
      assert.match(s.text, /"doctors"\."profile_id" = \$\d+/);
      assert.ok(s.values.includes(LOGIN));
    }
  });

  it("limits a patient's read to their own appointment in the same statement", async () => {
    const { repo, statements } = capture();
    await repo.findById(APPT, { kind: "patient", profileId: LOGIN });
    assert.equal(statements.length, 1);
    assert.match(statements[0]!.text, /"appointments"\."id" = \$\d+ and "patients"\."profile_id" = \$\d+/);
  });

  it("never selects login, contact or note columns for a view", async () => {
    const { repo, statements } = capture();
    await repo.findById(APPT, { kind: "all" });
    const select = statements[0]!.text.split(" from ")[0]!;
    for (const column of ['"phone"', '"email"', '"notes"', '"medical_notes"', '"booked_by"', '"profile_id"']) {
      assert.ok(!select.includes(column), column);
    }
  });

  it("reads the response on the transaction connection, before commit", async () => {
    const { repo, statements } = capture();
    await repo.transaction((tx) => tx.view(APPT));
    assert.deepEqual(
      statements.map((s) => s.text.split(" ")[0]!.toLowerCase()),
      ["begin", "select", "commit"],
    );
  });

  it("keeps the database guard on active slots in the live migration", () => {
    const migration = readFileSync(join(__dirname, "../sql/002-add-clinic-tables.sql"), "utf8").replace(/\s+/g, " ");
    assert.match(
      migration,
      /create unique index unique_active_doctor_slot on public\.appointments \(doctor_id, appointment_date, start_time\) where \(?status not in \('cancelled', 'rescheduled'\)\)?/i,
    );
  });
});
