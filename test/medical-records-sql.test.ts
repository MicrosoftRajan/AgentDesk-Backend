/* Plan 81 (F3): the SQL the medical-records repository sends, without a database. The status guard must be
in the statement itself: checking first and deleting after would leave the race open. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../src/models";
import { createDrizzleMedicalRecordsRepository } from "../src/modules/medical-records/medical-records.repository";

function capture() {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  const pool = new Pool({ host: "127.0.0.1", port: 1 });
  const query = async (config: { text: string }, values: unknown[] = []) => {
    statements.push({ text: config.text, values });
    return { rows: [], rowCount: 0, fields: [], command: "" };
  };
  Object.assign(pool, { query, connect: async () => ({ query, release() {} }) });
  return { repo: createDrizzleMedicalRecordsRepository(drizzle(pool, { schema }) as never), statements };
}

const ID = "9e000000-0000-4000-8000-000000000001";

describe("medical records SQL (plan 81)", () => {
  it("removes a row only while it is pending or deleting, never a ready one", async () => {
    const { repo, statements } = capture();
    await repo.remove(ID);
    assert.equal(statements.length, 1);
    assert.match(statements[0]!.text, /^delete from "medical_records" where \("medical_records"\."id" = \$1 and "medical_records"\."status" in \(\$2, \$3\)\)$/);
    assert.deepEqual(statements[0]!.values, [ID, "pending", "deleting"]);
  });

  it("the sweeper claims a row in one conditional update", async () => {
    const { repo, statements } = capture();
    assert.equal(await repo.claimForSweep(ID), false, "no row matched");
    assert.equal(statements.length, 1);
    assert.match(statements[0]!.text, /^update "medical_records" set "status" = \$1.* where \("medical_records"\."id" = \$\d and "medical_records"\."status" in \(\$\d, \$\d\)\) returning "id"$/);
    assert.equal(statements[0]!.values.includes("ready"), false);
  });
});
