/* Plan 70d: handles and the read tools (docs/09 §8). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConversationState, type ConversationStateValue } from "../src/modules/ai/conversation.state";
import { assignHandle, MAX_HANDLES, resolveHandle } from "../src/modules/ai/tools/handles";
import { matchesName, matchesSpecialization, resolveDate, runReadTool, ToolNotFound, type ToolContext } from "../src/modules/ai/tools/registry";
import { FakeClinicReader, IDS, PHONE, READER_TODAY, TOMORROW } from "./helpers/fake-clinic-reader";

const empty = (): ConversationStateValue => ({ handles: {}, entities: {}, turns: [] });
const uuid = (n: number) => `9${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;

function ctx(reader = new FakeClinicReader(), state = empty(), role: ToolContext["role"] = "receptionist"): ToolContext {
  return { role, reader, state, today: READER_TODAY, messageDate: null, lastRead: null };
}

describe("handles", () => {
  it("are numbered per type and reused for the same record", () => {
    const s = empty();
    assert.equal(assignHandle(s, { type: "patient", id: IDS.asha }), "P1");
    assert.equal(assignHandle(s, { type: "doctor", id: IDS.rao }), "D1");
    assert.equal(assignHandle(s, { type: "patient", id: IDS.bina }), "P2");
    assert.equal(assignHandle(s, { type: "patient", id: IDS.asha }), "P1");
    assert.equal(assignHandle(s, { type: "slot", doctorId: IDS.rao, date: TOMORROW, startTime: "10:00" }), "S1");
    assert.equal(assignHandle(s, { type: "slot", doctorId: IDS.rao, date: TOMORROW, startTime: "10:00" }), "S1");
    assert.equal(assignHandle(s, { type: "slot", doctorId: IDS.rao, date: TOMORROW, startTime: "10:30" }), "S2");
  });

  it("resolve only to a handed-out handle of the asked type", () => {
    const s = empty();
    assignHandle(s, { type: "patient", id: IDS.asha });
    assert.deepEqual(resolveHandle(s, "P1", "patient"), { type: "patient", id: IDS.asha });
    assert.equal(resolveHandle(s, "P2", "patient"), null);
    assert.equal(resolveHandle(s, "P1", "doctor"), null);
    assert.equal(resolveHandle(s, undefined, "patient"), null);
    assert.equal(resolveHandle(s, "__proto__", "patient"), null);
  });

  it("stay within 40, dropping the oldest unreferenced first, and the state still parses", () => {
    const s = empty();
    for (let i = 1; i <= 30; i++) assignHandle(s, { type: "patient", id: uuid(i) });
    s.entities.patient = "P1"; // in use: never dropped
    for (let i = 31; i <= 60; i++) assignHandle(s, { type: "patient", id: uuid(i) });
    assert.equal(Object.keys(s.handles).length, MAX_HANDLES);
    assert.ok(s.handles.P1, "a referenced handle is kept");
    assert.equal(s.handles.P2, undefined, "the oldest unreferenced handle went first");
    assert.deepEqual(resolveHandle(s, "P1", "patient"), { type: "patient", id: uuid(1) });
    assert.doesNotThrow(() => ConversationState.parse(s));
  });
});

describe("matching", () => {
  it("names by word prefix, ignoring titles", () => {
    assert.ok(matchesName("Anita Rao", "Dr Rao"));
    assert.ok(matchesName("Anita Rao", "anita"));
    assert.ok(matchesName("Anita Rao", "डॉ rao"));
    assert.ok(!matchesName("Anita Rao", "Kumar"));
    assert.ok(!matchesName("Anita Rao", "dr"));
  });

  it("specializations with English, Hinglish and Hindi synonyms", () => {
    assert.ok(matchesSpecialization("Cardiology", "heart"));
    assert.ok(matchesSpecialization("Cardiology", "dil"));
    assert.ok(matchesSpecialization("Cardiology", "cardiologist"));
    assert.ok(matchesSpecialization("Dermatology", "त्वचा"));
    assert.ok(!matchesSpecialization("Dermatology", "heart"));
  });

  it("resolveDate: the user's own words win, then the hint, then ISO, then remembered; outside the window is reported", () => {
    const c = ctx();
    c.messageDate = { kind: "date", date: TOMORROW };
    assert.deepEqual(resolveDate(c, { date: "2026-12-01", dateHint: "parso" }, false), { date: TOMORROW });
    c.messageDate = null;
    assert.deepEqual(resolveDate(c, { date: "2026-12-01", dateHint: "parso" }, false), { date: "2026-11-28" });
    assert.deepEqual(resolveDate(c, { date: "2026-12-01" }, false), { date: "2026-12-01" });
    assert.deepEqual(resolveDate(c, { date: "2027-06-01" }, false), { outside: "2027-06-01" });
    assert.deepEqual(resolveDate(c, { dateHint: "20 nov" }, false), { outside: "2026-11-20" });
    assert.equal(resolveDate(c, {}, false), null);
    assert.deepEqual(resolveDate(c, {}, true), { date: READER_TODAY });
  });
});

describe("read tools", () => {
  it("find_patient: handles, name and age only (no IDs, phone or date of birth)", async () => {
    const c = ctx();
    const result = await runReadTool(c, "find_patient", { query: "ash" });
    assert.deepEqual(result, { patients: [{ handle: "P1", name: "Asha Verma", age: 36 }, { handle: "P2", name: "Ashok Mehta" }] });
    const text = JSON.stringify(result);
    for (const secret of [IDS.asha, PHONE, "1990-04-12"]) assert.ok(!text.includes(secret), secret);
    assert.deepEqual(c.lastRead, { tool: "find_patient", handles: ["P1", "P2"] });
  });

  it("search_doctors: active doctors by name or specialization; none → the list of specializations", async () => {
    const c = ctx();
    assert.deepEqual(await runReadTool(c, "search_doctors", { specialization: "dil" }), { doctors: [{ handle: "D1", name: "Anita Rao", specialization: "Cardiology" }] });
    assert.deepEqual(await runReadTool(c, "search_doctors", { name: "Sen" }), { doctors: [], specializations: ["Cardiology", "Dermatology"] });
  });

  it("check_free_times: slot handles, and the doctor and date remembered", async () => {
    const c = ctx();
    await runReadTool(c, "search_doctors", { name: "Rao" });
    const result = (await runReadTool(c, "check_free_times", { doctor: "D1", dateHint: "kal" })) as { slots: { handle: string; start: string }[] };
    assert.deepEqual(result.slots.map((s) => s.handle), ["S1", "S2", "S3", "S4"]);
    assert.equal(c.state.entities.doctor, "D1");
    assert.equal(c.state.entities.date, TOMORROW);
    assert.deepEqual(resolveHandle(c.state, "S4", "slot"), { type: "slot", doctorId: IDS.rao, date: TOMORROW, startTime: "16:00" });
  });

  it("check_free_times: outside the window is reported, not read; an unknown doctor handle → ToolNotFound", async () => {
    const reader = new FakeClinicReader();
    const c = ctx(reader);
    await runReadTool(c, "search_doctors", { name: "Rao" });
    const result = await runReadTool(c, "check_free_times", { doctor: "D1", date: "2027-06-01" });
    assert.equal((result as { problem: string }).problem, "date_outside_booking_window");
    assert.ok(!reader.calls.includes("freeSlots"));
    await assert.rejects(runReadTool(c, "check_free_times", { doctor: "D9" }), ToolNotFound);
  });

  it("list_appointments for a patient: upcoming only, with A and D handles; no IDs or patient names", async () => {
    const c = ctx();
    await runReadTool(c, "find_patient", { query: "asha" });
    const result = await runReadTool(c, "list_appointments", { patient: "P1" });
    assert.deepEqual(result, { appointments: [{ handle: "A1", date: TOMORROW, start: "10:00", doctor: "D1", status: "scheduled" }] });
  });

  it("day_summary: counts only", async () => {
    const c = ctx();
    assert.deepEqual(await runReadTool(c, "day_summary", { dateHint: "tomorrow" }), { date: TOMORROW, total: 2, byStatus: { scheduled: 2 } });
  });
});

describe("search_doctors across scripts (plan 83)", () => {
  const doctor = (n: number, fullName: string, specialization = "Cardiology") => ({ id: uuid(n), fullName, specialization, isActive: true });

  it("finds a doctor in the other script, with the same reply fields and the one read as before", async () => {
    const c = ctx();
    const result = await runReadTool(c, "search_doctors", { name: "डॉक्टर राव" });
    assert.deepEqual(result, { doctors: [{ handle: "D1", name: "Anita Rao", specialization: "Cardiology" }] });
    assert.deepEqual((c.reader as FakeClinicReader).calls, ["listDoctors"]);
  });

  it("two doctors with the name are both returned; the specialization narrows them", async () => {
    const reader = new FakeClinicReader();
    reader.doctorRows = [doctor(1, "Dr. Sharma"), doctor(2, "डॉ. शर्मा", "Dermatology"), doctor(3, "Ravindra Jain"), doctor(4, "Ravi Kumar", "Dermatology")];
    const names = async (args: Record<string, string>) => ((await runReadTool(ctx(reader), "search_doctors", args)) as { doctors: { name: string }[] }).doctors.map((d) => d.name);
    assert.deepEqual(await names({ name: "शर्मा" }), ["डॉ. शर्मा", "Dr. Sharma"]);
    assert.deepEqual(await names({ name: "Sharma", specialization: "skin" }), ["डॉ. शर्मा"]);
    assert.deepEqual(await names({ name: "Ravi" }), ["Ravi Kumar"]);
    assert.deepEqual(await names({ name: "Ravi", specialization: "heart" }), ["Ravindra Jain"]);
  });

  it("an inactive doctor is not found in either script", async () => {
    assert.deepEqual(((await runReadTool(ctx(), "search_doctors", { name: "चित्रा सेन" })) as { doctors: unknown[] }).doctors, []);
  });
});
