/* Plan 99 step 2: the doctor's AI against real PostgreSQL, as agentdesk_app (npm run test:pg). The replies are
scripted; the reads, the care rule and the audit rows are the production ones. Rao sees A and B; Mehta sees A. */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createDoctorQuestionService } from "../../src/modules/ai/doctor/question.service";
import { readDoctorRecord } from "../../src/modules/ai/doctor/record";
import { createPatientSummaryService } from "../../src/modules/ai/patient-summary.service";
import { createDrizzleSummaryAuditRepository } from "../../src/modules/ai/summary-audit.repository";
import { createDrizzleMedicalRecordsRepository } from "../../src/modules/medical-records/medical-records.repository";
import { createDrizzlePatientsRepository } from "../../src/modules/patients/patients.repository";
import { createPatientsService } from "../../src/modules/patients/patients.service";
import { createDrizzlePrescriptionsRepository } from "../../src/modules/prescriptions/prescriptions.repository";
import { FakeLlmProvider } from "../helpers/fake-llm-provider";
import { createTestDatabase, IDS, RESET_VISITS, testDatabaseUrl, type TestDatabase } from "./harness";

const URL_ = testDatabaseUrl();
const NOW = new Date("2026-11-26T05:20:00.000Z");
const rao = { userId: IDS.users.rao, role: "doctor" as const };
const mehta = { userId: IDS.users.mehta, role: "doctor" as const };
const isNotFound = (e: unknown) => (e as { code?: string }).code === "PATIENT_NOT_FOUND";

describe("the doctor's AI on PostgreSQL (plan 99)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let pg: TestDatabase;
  let model: FakeLlmProvider;
  const build = () => {
    const db = pg.db as never;
    const clock = () => NOW;
    model = new FakeLlmProvider();
    const deps = {
      patients: createPatientsService({ repo: createDrizzlePatientsRepository(db), clock, timeZone: "Asia/Kolkata" }),
      prescriptions: createDrizzlePrescriptionsRepository(db), reports: createDrizzleMedicalRecordsRepository(db),
      audit: createDrizzleSummaryAuditRepository(db), summarizer: undefined, model: "none", clock, local: { provider: model, maxTokens: 400, temperature: 0 },
    };
    return { deps, summary: createPatientSummaryService(deps), questions: createDoctorQuestionService(deps) };
  };
  const visit = (n: number, patient: string, doctor: string, date: string, status: string) =>
    `insert into public.appointments (id, patient_id, doctor_id, appointment_date, start_time, end_time, status, reason, booked_by) values ('5${String(n).padStart(7, "0")}-0000-4000-8000-000000000000', '${patient}', '${doctor}', '${date}', '11:00', '11:30', '${status}', 'Reason ${n}', '${IDS.users.reception}');`;
  const prescribe = (n: number, medicine: string) =>
    `with p as (insert into public.prescriptions (appointment_id) values ('5${String(n).padStart(7, "0")}-0000-4000-8000-000000000000') returning id) insert into public.prescription_items (prescription_id, position, medicine, dose, frequency, duration) select id, 0, '${medicine}', '1', 'daily', '5 days' from p;`;
  const upload = (patient: string, title: string, status: string, key: string) =>
    `insert into public.medical_records (patient_id, uploaded_by, title, record_type, file_name, mime_type, size_bytes, storage_key, status) values ('${patient}', '${patient === IDS.patients.a ? IDS.users.patientA : IDS.users.patientB}', '${title}', 'blood_test', 'f.pdf', 'application/pdf', 10, '${key}', '${status}');`;

  before(async () => void (pg = await createTestDatabase(URL_!)));
  after(async () => void (await pg?.drop()));
  beforeEach(async () => {
    await pg.admin("truncate public.ai_summary_requests, public.medical_records, public.prescriptions cascade");
    await pg.admin(RESET_VISITS);
    await pg.admin(`update public.patients set medical_notes = case id when '${IDS.patients.a}' then 'A is allergic to sulfa.' else 'B secret note.' end;`);
    await pg.admin([
      visit(1, IDS.patients.a, IDS.doctors.rao, "2026-06-10", "completed"), prescribe(1, "Raocillin"),
      visit(2, IDS.patients.a, IDS.doctors.mehta, "2026-07-10", "completed"), prescribe(2, "Mehtacillin"),
      visit(3, IDS.patients.b, IDS.doctors.rao, "2026-06-11", "completed"), prescribe(3, "Bcillin"),
      visit(4, IDS.patients.b, IDS.doctors.mehta, "2026-08-01", "cancelled"), // no care
      visit(5, IDS.patients.b, IDS.doctors.mehta, "2025-11-25", "completed"), prescribe(5, "Oldcillin"), // a day too old
      upload(IDS.patients.a, "A report", "ready", "a/1"), upload(IDS.patients.a, "A pending", "pending", "a/2"), upload(IDS.patients.b, "B report", "ready", "b/1"),
    ].join("\n"));
  });

  it("two doctors with the same patient: shared notes and files, only their own visits and prescriptions", async () => {
    const { deps } = build();
    const [r, m] = [JSON.stringify(await readDoctorRecord(deps, rao, IDS.patients.a)), JSON.stringify(await readDoctorRecord(deps, mehta, IDS.patients.a))];
    for (const both of [r, m]) {
      assert.match(both, /sulfa/);
      assert.match(both, /A report/);
      assert.doesNotMatch(both, /A pending|B report|secret|Bcillin/);
    }
    assert.match(r, /Raocillin.*/);
    assert.doesNotMatch(r, /Mehtacillin|Reason 2/);
    assert.match(m, /Mehtacillin/);
    assert.doesNotMatch(m, /Raocillin|Reason 1/);
  });
  it("a cancelled or year-old visit gives no access: no model, no audit row", async () => {
    const { summary, questions, deps } = build();
    await assert.rejects(summary.summarize(mehta, IDS.patients.b), isNotFound);
    await assert.rejects(questions.ask(mehta, IDS.patients.b, { question: "Any allergies?" }), isNotFound);
    assert.equal(model.calls, 0);
    assert.equal((await pg.admin("select 1 from public.ai_summary_requests")).rows.length, 0);
    const care = { doctorProfileId: IDS.users.mehta, since: "2025-11-26" };
    assert.deepEqual(await deps.reports.listReadyForDoctor(IDS.patients.b, care, 20), { rows: [], total: 0 });
    assert.equal((await deps.reports.listReadyForDoctor(IDS.patients.b, { ...care, since: "2025-11-25" }, 20)).total, 1);
  });
  it("summary and question write one audit row each, without content, and change nothing else", async () => {
    const { summary, questions } = build();
    const counts = async () => (await pg.admin("select (select count(*) from public.appointments) a, (select count(*) from public.prescription_items) p, (select count(*) from public.action_history) h, (select md5(string_agg(medical_notes, '' order by id)) from public.patients) n")).rows;
    const before = await counts();
    model.push({ kind: "json", value: { observations: [] } }, { kind: "json", value: { kind: "found", lines: ["N1"] } });
    const s = await summary.summarize(rao, IDS.patients.a);
    assert.match(JSON.stringify(s), /Raocillin/);
    const q = await questions.ask(rao, IDS.patients.a, { question: "Any allergies?" });
    assert.match(q.answer.items[0]!.text, /sulfa/);
    assert.deepEqual(await counts(), before);
    const rows = (await pg.admin("select * from public.ai_summary_requests order by created_at")).rows;
    assert.deepEqual(rows.map((r) => [r.requested_by, r.patient_id, r.status, r.model]), [[rao.userId, IDS.patients.a, "ok", "fake-model doctor-summary-1"], [rao.userId, IDS.patients.a, "ok", "fake-model doctor-question-2"]]);
    assert.doesNotMatch(JSON.stringify(rows), /sulfa|allerg/i);
  });
});
