/* Plan 81: races that only a real database can prove. Runs on a local throwaway PostgreSQL, as
agentdesk_app, with the real grants and RLS (see harness.ts). Never Supabase. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createDrizzleAuthRepository } from "../../src/modules/auth/auth.repository";
import { createDrizzleMedicalRecordsRepository } from "../../src/modules/medical-records/medical-records.repository";
import type { RecordHistoryEntry, RecordRow } from "../../src/modules/medical-records/medical-records.types";
import { hashToken } from "../../src/utils/token";
import { createTestDatabase, IDS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();
const ROUNDS = 20;
const LATER = new Date(Date.now() + 3_600_000);

describe("sessions and records on PostgreSQL (plan 81)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let t: TestDatabase;
  before(async () => {
    t = await createTestDatabase(URL_!);
  });
  after(() => t?.drop());

  it(`one refresh token used twice at once (${ROUNDS} rounds): one rotation, and the reuse ends the whole session`, async () => {
    const repo = createDrizzleAuthRepository(t.db as never);
    for (let i = 0; i < ROUNDS; i++) {
      const tokenHash = hashToken(`refresh-${i}`);
      assert.equal(await repo.createSession({ userId: IDS.users.patientA, tokenVersion: 0, tokenHash, expiresAt: LATER }), true);
      const use = (n: number) => repo.rotateRefreshToken({ tokenHash, newTokenHash: hashToken(`next-${i}-${n}`), now: new Date() });
      const results = await Promise.all([use(1), use(2)]);
      assert.deepEqual(results.map((r) => r.status).sort(), ["reused", "rotated"]);
      const { rows } = await t.admin(`select count(*)::int as open from public.refresh_tokens where revoked_at is null`);
      assert.equal(rows[0].open, 0, "no token of that session still works");
    }
  });

  it(`one reset link used twice at once (${ROUNDS} rounds): one works`, async () => {
    const repo = createDrizzleAuthRepository(t.db as never);
    for (let i = 0; i < ROUNDS; i++) {
      const tokenHash = hashToken(`reset-${i}`);
      await repo.replacePasswordResetToken({ userId: IDS.users.patientB, tokenHash, expiresAt: LATER, now: new Date() });
      const use = (n: number) => repo.resetPassword({ tokenHash, passwordHash: `hash-${n}`, now: new Date() });
      assert.deepEqual((await Promise.all([use(1), use(2)])).map((r) => r.status).sort(), ["invalid", "ok"]);
    }
  });

  it("the stored role is what the staff check reads, and a missing account has none", async () => {
    const repo = createDrizzleAuthRepository(t.db as never);
    assert.deepEqual(await repo.findAccess(IDS.users.admin), { role: "admin", tokenVersion: 0, disabled: false });
    assert.deepEqual(await repo.findAccess(IDS.users.reception), { role: "receptionist", tokenVersion: 0, disabled: false });
    assert.equal(await repo.findAccess("99999999-0000-4000-8000-000000000009"), undefined);
  });

  it(`finishing an upload while the sweeper claims it (${ROUNDS} rounds): never both, and a ready record can't be removed`, async () => {
    const repo = createDrizzleMedicalRecordsRepository(t.db as never);
    const patientId = IDS.patients.a;
    const history = (row: RecordRow): RecordHistoryEntry => {
      const state = { recordId: row.id, patientId, recordType: row.recordType, mimeType: row.mimeType, sizeBytes: row.sizeBytes, status: "ready" as const };
      return { actionType: "upload_record", performedBy: IDS.users.patientA, beforeState: null, afterState: state, description: "Medical record uploaded by patient" };
    };
    for (let i = 0; i < ROUNDS; i++) {
      const row = await repo.createPending(
        { patientId, uploadedBy: IDS.users.patientA, title: "Made-up report", recordType: "blood_test", recordDate: null, fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10, storageKey: `r/test-${i}` },
        1000,
      );
      assert.ok(row !== "limit");
      const [ready, claimed] = await Promise.all([repo.markReady(row.id, patientId, history), repo.claimForSweep(row.id)]);
      assert.notEqual(Boolean(ready), claimed, "exactly one of them got the row");
      await repo.remove(row.id);
      const left = await repo.findOwned(row.id, patientId);
      assert.equal(left?.status, ready ? "ready" : undefined);
    }
  });
});
