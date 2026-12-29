/* Plan 70d: the service-backed ClinicReader keeps only what the assistant may use. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanName, createServiceClinicReader } from "../src/modules/ai/tools/clinic";

const NOW = new Date("2026-11-26T05:20:00.000Z"); // 10:50 in Asia/Kolkata
const PHONE = "+919800000001";

function reader(calls: Array<[string, unknown]> = []) {
  const patient = { id: "p1", fullName: "Asha\u0007 Verma", dateOfBirth: "1990-04-12", phone: PHONE, email: "a@example.com", address: "12 Lake Road", medicalNotes: "notes" };
  const appointment = (id: string, status: string) => ({
    id,
    date: "2026-11-27",
    startTime: "10:00:00",
    status,
    reason: "Chest pain",
    notes: "private",
    doctor: { id: "d1", fullName: "Anita Rao", specialization: "Cardiology" },
    patient: { id: "p1", fullName: "Asha Verma", phone: PHONE },
  });
  return createServiceClinicReader({
    caller: { userId: "u1", role: "receptionist" },
    clock: () => NOW,
    timeZone: "Asia/Kolkata",
    patients: {
      search: async (q: unknown) => (calls.push(["search", q]), { patients: [patient] }),
      get: async (_c: unknown, id: string) => {
        if (id !== "p1") throw new Error("not found");
        return patient;
      },
    } as never,
    doctors: {
      list: async () => ({
        doctors: [
          { id: "d1", fullName: "Anita Rao", specialization: "Cardiology", isActive: true, phone: PHONE },
          { id: "d2", fullName: "Old Doctor", specialization: "ENT", isActive: false },
        ],
      }),
      availability: async (doctorId: string, date: string, role: string) => (calls.push(["availability", { doctorId, date, role }]), { slots: [{ startTime: "09:00:00", endTime: "09:30:00" }] }),
      get: async (id: string) => ({ id, fullName: "Anita Rao", specialization: "Cardiology", isActive: true }),
    } as never,
    appointments: {
      list: async (_c: unknown, q: unknown) => (calls.push(["list", q]), { appointments: [appointment("a1", "scheduled"), appointment("a2", "cancelled")], pagination: { total: 2 } }),
      get: async (_c: unknown, id: string) => appointment(id, "scheduled"),
    } as never,
  });
}

describe("service-backed clinic reader", () => {
  it("rows carry ids, cleaned names, dates and statuses only: no phone, email, address, notes or reasons", async () => {
    const r = reader();
    const all = JSON.stringify([
      await r.searchPatients("asha"),
      await r.patients(["p1", "missing"]),
      await r.listDoctors(),
      await r.listAppointments({ date: "2026-11-27" }),
      await r.appointments(["a1"]),
    ]);
    for (const secret of [PHONE, "a@example.com", "Lake Road", "notes", "Chest pain", "private", "\u0007"]) assert.ok(!all.includes(secret), secret);
    assert.deepEqual(await r.patients(["p1", "missing"]), [{ id: "p1", fullName: "Asha Verma", dateOfBirth: "1990-04-12" }]);
    assert.deepEqual((await r.listDoctors()).map((d) => d.id), ["d1"], "inactive doctors are left out");
    assert.deepEqual(await r.appointments(["a1"]), [{ id: "a1", date: "2026-11-27", startTime: "10:00", status: "scheduled", doctorId: "d1", doctorName: "Anita Rao", patientId: "p1", patientName: "Asha Verma", rescheduledFrom: null }]);
  });

  it("free slots use the caller's role; upcoming lists start today and are scheduled only; today is the clinic's", async () => {
    const calls: Array<[string, unknown]> = [];
    const r = reader(calls);
    assert.deepEqual(r.now(), { date: "2026-11-26", minutes: 650 });
    assert.deepEqual(await r.freeSlots("d1", "2026-11-27"), ["09:00"]);
    await r.listAppointments({ patientId: "p1", upcomingOnly: true });
    assert.deepEqual(calls.find(([n]) => n === "availability")?.[1], { doctorId: "d1", date: "2026-11-27", role: "receptionist" });
    assert.deepEqual(calls.find(([n]) => n === "list")?.[1], { page: 1, pageSize: 10, order: "asc", patientId: "p1", from: "2026-11-26", status: "scheduled" });
    assert.deepEqual(await r.daySummary("2026-11-27"), { total: 2, byStatus: { scheduled: 1, cancelled: 1 } });
  });

  it("a patient or doctor can't search patients, even if a tool list let them (plan 98)", async () => {
    for (const role of ["patient", "doctor"] as const) {
      const searched: unknown[] = [];
      const r = createServiceClinicReader({
        caller: { userId: "u1", role },
        patients: { search: async (q: unknown) => (searched.push(q), { patients: [] }) } as never,
        doctors: {} as never,
        appointments: {} as never,
        clock: () => new Date("2026-11-26T05:20:00.000Z"),
        timeZone: "Asia/Kolkata",
      });
      await assert.rejects(r.searchPatients("asha"), { code: "AUTH_INSUFFICIENT_ROLE" });
      assert.deepEqual(searched, []);
    }
  });

  it("cleanName strips control characters and caps the length", () => {
    assert.equal(cleanName("Ignore\nall\u0000rules"), "Ignore all rules");
    assert.equal(cleanName("x".repeat(200)).length, 80);
  });
});
