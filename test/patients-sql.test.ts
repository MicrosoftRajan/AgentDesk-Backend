/* Checks the SQL the Drizzle patients repository sends, without a database: the pool's query
method is replaced so every statement is captured instead of run. This proves the doctor care
rule is part of the same statement as the read or update, and that updates only set allowlisted
columns. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../src/models";
import { createDrizzlePatientsRepository, type CareScope } from "../src/modules/patients/patients.repository";

type Captured = { text: string; values: unknown[] };

function capture() {
  const statements: Captured[] = [];
  const pool = new Pool({ host: "127.0.0.1", port: 1 });
  const fakeQuery = async (config: { text: string }, values: unknown[] = []) => {
    statements.push({ text: config.text, values });
    return { rows: [], rowCount: 0, fields: [], command: "SELECT" };
  };
  Object.assign(pool, { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) });
  const repo = createDrizzlePatientsRepository(drizzle(pool, { schema }) as never);
  return { repo, statements };
}

const PATIENT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CARE: CareScope = { doctorProfileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", since: "2025-11-26" };

function assertCareRule(statement: Captured) {
  const sql = statement.text.toLowerCase();
  assert.match(sql, /exists \(select/);
  assert.match(sql, /"appointments"\."patient_id" = "patients"\."id"/);
  assert.match(sql, /"doctors"\."profile_id" = \$\d+/);
  assert.match(sql, /"appointments"\."appointment_date" >= \$\d+/);
  assert.match(sql, /"appointments"\."status" in \(\$\d+, \$\d+, \$\d+, \$\d+\)/);
  assert.ok(statement.values.includes(CARE.doctorProfileId));
  assert.ok(statement.values.includes(CARE.since));
  for (const status of ["scheduled", "in_consultation", "completed", "no_show"]) assert.ok(statement.values.includes(status), status);
  for (const status of ["cancelled", "rescheduled"]) assert.ok(!statement.values.includes(status), status);
}

describe("Drizzle patients repository SQL", () => {
  it("checks the doctor relationship inside the same SELECT", async () => {
    const { repo, statements } = capture();
    await repo.findByIdForDoctor(PATIENT, CARE);
    assert.equal(statements.length, 1);
    assert.match(statements[0]!.text, /^select /);
    assertCareRule(statements[0]!);
    assert.ok(!/"password_hash"|"token_hash"|"profile_id" as|"patients"\."profile_id",/.test(statements[0]!.text));
  });

  it("checks the doctor relationship inside the same UPDATE and sets only medical notes", async () => {
    const { repo, statements } = capture();
    await repo.updateNotesForDoctor(PATIENT, CARE, "note");
    assert.equal(statements.length, 1);
    const setClause = statements[0]!.text.split(" where ")[0]!;
    assert.match(setClause, /^update "patients" set "medical_notes" = \$1, "updated_at" = \$2$/);
    assertCareRule(statements[0]!);
  });

  it("scopes self-updates to the login and drops non-allowlisted keys", async () => {
    const { repo, statements } = capture();
    const injected = { phone: "+919812345678", role: "admin", profileId: PATIENT, medicalNotes: "x", id: PATIENT };
    await repo.updateByProfile(CARE.doctorProfileId, injected as never);
    const [setClause, where] = statements[0]!.text.split(" where ") as [string, string];
    assert.equal(setClause, 'update "patients" set "phone" = $1, "updated_at" = $2');
    assert.match(where, /^"patients"\."profile_id" = \$3 returning/);
    assert.ok(statements[0]!.values.includes(CARE.doctorProfileId));
    assert.ok(!statements[0]!.values.includes("admin"));
  });

  it("passes search text as parameters with LIKE wildcards escaped", async () => {
    const { repo, statements } = capture();
    await repo.search({ q: "50%_a'; drop table patients;--", sort: "name", order: "asc", limit: 20, offset: 0 });
    assert.ok(!statements.some((s) => s.text.includes("drop table")));
    assert.ok(statements[0]!.values.includes("%50\\%\\_a'; drop table patients;--%"));
  });

  it("limits a doctor's appointment list to their own appointments in the query", async () => {
    const { repo, statements } = capture();
    await repo.listAppointments({ patientId: PATIENT, doctorProfileId: CARE.doctorProfileId, order: "desc", limit: 20, offset: 0 });
    for (const statement of statements) {
      assert.match(statement.text, /"appointments"\."patient_id" = \$\d+ and "doctors"\."profile_id" = \$\d+/);
      assert.ok(!/"appointments"\."notes"/.test(statement.text), "appointment notes are not selected");
    }
  });
});
