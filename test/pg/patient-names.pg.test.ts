/* Plan 94: patients stored in Hindi letters, read from real PostgreSQL as agentdesk_app. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AppError } from "../../src/common/http";
import { createDrizzlePatientsRepository } from "../../src/modules/patients/patients.repository";
import { createPatientsService } from "../../src/modules/patients/patients.service";
import { createTestDatabase, IDS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();

describe("names in Hindi letters on PostgreSQL (plan 94)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let t: TestDatabase;
  before(async () => {
    t = await createTestDatabase(URL_!);
    await t.admin(`insert into public.patients (full_name, phone, date_of_birth, gender) values ('गीता जोशी', '+919800000091', '1990-01-01', 'female'), ('Geeta कपूर', '+919800000092', '1990-01-01', 'female'), ('Geeta Joshi', '+919800000093', '1990-01-01', 'female')`);
  });
  after(() => t?.drop());

  it("finds exactly the names with a Hindi letter, up to the limit, for the front desk only", async () => {
    const service = createPatientsService({ repo: createDrizzlePatientsRepository(t.db as never), clock: () => new Date(), timeZone: "Asia/Kolkata" });
    const reception = { userId: IDS.users.reception, role: "receptionist" as const };
    assert.deepEqual((await service.withHindiName(reception, 10)).map((p) => p.fullName).sort(), ["Geeta कपूर", "गीता जोशी"]);
    assert.equal((await service.withHindiName(reception, 1)).length, 1);
    for (const role of ["doctor", "patient"] as const) await assert.rejects(service.withHindiName({ userId: IDS.users.patientA, role }, 10), AppError);
  });
});
