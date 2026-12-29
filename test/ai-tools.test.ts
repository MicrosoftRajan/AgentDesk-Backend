/* Plan 70d: handles, names, kinds of doctor and dates (docs/09 §8). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConversationState, type ConversationStateValue } from "../src/modules/ai/conversation.state";
import { assignHandle, MAX_HANDLES, resolveHandle } from "../src/modules/ai/tools/handles";
import { matchesName, matchesSpecialization, resolveDate, type ToolContext } from "../src/modules/ai/tools/registry";
import { FakeClinicReader, IDS, READER_TODAY, TOMORROW } from "./helpers/fake-clinic-reader";

const empty = (): ConversationStateValue => ({ handles: {}, entities: {}, turns: [] });
const uuid = (n: number) => `9${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;

function ctx(reader = new FakeClinicReader(), state = empty(), role: ToolContext["role"] = "receptionist"): ToolContext {
  return { role, reader, state, today: READER_TODAY, messageDate: null };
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

  it("resolveDate: the user's own words win, then the remembered date; outside the window is reported", () => {
    const c = ctx();
    assert.equal(resolveDate(c, false), null);
    assert.deepEqual(resolveDate(c, true), { date: READER_TODAY });
    c.state.entities.date = "2026-12-01";
    assert.deepEqual(resolveDate(c, true), { date: "2026-12-01" });
    c.messageDate = { kind: "date", date: TOMORROW };
    assert.deepEqual(resolveDate(c, false), { date: TOMORROW });
    c.messageDate = { kind: "date", date: "2027-06-01" };
    assert.deepEqual(resolveDate(c, false), { outside: "2027-06-01" });
    c.messageDate = { kind: "past", date: "2026-11-20" };
    assert.deepEqual(resolveDate(c, false), { outside: "2026-11-20" });
  });
});
