/* Plan 94: the time a user asks for is compared with every free time of the day, in the assistant that runs
today (Cohere, scripted) and with the local model. The flow used to look at the first 12 only: a free 4 pm
was called taken, and "8 baje" became 08:00 without asking although 20:00 was free too. */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { nearestTimes } from "../src/modules/ai/assistant.decision";
import type { Step } from "./helpers/fake-llm-provider";
import { says, startLocalAssistant, type HarnessOptions } from "./helpers/local-assistant";

type Json = Record<string, any>;
let h: Awaited<ReturnType<typeof startLocalAssistant>>;
afterEach(() => h?.close());

const day = (from: number, count: number) => Array.from({ length: count }, (_, i) => `${String(from + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
const planned = (next: Json, intent = "BOOK_APPOINTMENT"): Step => ({ kind: "json", value: { intent, language: "en", entities: {}, next } });
const tool = (name: string, args: Json, intent?: string) => planned({ type: "tool", name, args }, intent);
const FIND = [tool("find_patient", { query: "Rohan" }), tool("search_doctors", { name: "Rao" })];

const paths: Array<[string, (time: string) => HarnessOptions]> = [
  ["Cohere", () => ({ provider: "cohere", cohereSteps: [...FIND, planned({ type: "answer" })] })],
  ["local model", (newTime) => ({ steps: [says({ intent: "BOOK_APPOINTMENT", patientName: "Rohan", doctorName: "Dr Rao", newDate: "Monday", newTime })] })],
];
const ask = async (options: HarnessOptions, free: string[], text: string): Promise<Json> => {
  h = await startLocalAssistant(options);
  h.reader.defaultFree = free;
  return (await h.talk()).say(text);
};
const shown = (r: Json): string[] => (r.choices ?? []).map((c: Json) => c.label);

for (const [name, options] of paths)
  describe(`free times: ${name} (plan 94)`, () => {
    it("a time late in an open day is found", async () => {
      const r = await ask(options("4 pm"), day(9, 20), "Book Rohan with Dr Rao on Monday at 4 pm");
      assert.equal(r.draft?.startTime, "16:00");
    });
    it("morning and evening both free: offers exactly those two", async () => {
      const r = await ask(options("8 baje"), day(8, 25), "Rohan ko Dr Rao ke saath Monday 8 baje book karo");
      assert.equal(r.kind, "question");
      assert.deepEqual(shown(r), ["08:00", "20:00"]);
    });
    it("only the evening one free: takes it", async () => {
      const r = await ask(options("8 baje"), day(9, 23), "Rohan ko Dr Rao ke saath Monday 8 baje book karo");
      assert.equal(r.draft?.startTime, "20:00");
    });
    it("a taken time: offers the nearest ones, in order", async () => {
      const r = await ask(options("4 pm"), day(9, 20).filter((t) => t !== "16:00"), "Book Rohan with Dr Rao on Monday at 4 pm");
      assert.equal(r.kind, "question");
      assert.deepEqual(shown(r), ["13:30", "14:00", "14:30", "15:00", "15:30", "16:30", "17:00", "17:30", "18:00", "18:30"]);
    });
  });

describe("free times: what the model picks, and lists (plan 94)", () => {
  it("a slot the model picked at another time or day than the user said is dropped", async () => {
    const pick = [...FIND, tool("check_free_times", { doctor: "D1", dateHint: "Monday" }), tool("propose_booking", { patient: "P1", doctor: "D1", slot: "S2" })];
    const r = await ask({ provider: "cohere", cohereSteps: pick }, day(9, 20), "Book Rohan with Dr Rao on Monday at 4 pm");
    assert.equal(r.draft?.startTime, "16:00");
  });
  it("without a time in the message, the model's pick and a tapped time stay", async () => {
    const pick = [...FIND, tool("check_free_times", { doctor: "D1", dateHint: "Monday" }), tool("propose_booking", { patient: "P1", doctor: "D1", slot: "S2" })];
    assert.equal((await ask({ provider: "cohere", cohereSteps: pick }, day(9, 20), "Book Rohan with Dr Rao on Monday")).draft?.startTime, "09:30");
    await h.close();
    h = await startLocalAssistant({ provider: "cohere", cohereSteps: [...FIND, planned({ type: "answer" })] });
    h.reader.defaultFree = day(8, 25);
    const c = await h.talk();
    assert.equal((await c.tap(await c.say("Rohan ko Dr Rao ke saath Monday 8 baje book karo"), "20:00")).draft?.startTime, "20:00");
  });
  it("asked whether a doctor is free at a time, the list is around that time", async () => {
    const read = tool("check_free_times", { doctor: "D1", dateHint: "Monday" }, "CHECK_AVAILABILITY");
    for (const middle of [[], [read]]) {
      const cohereSteps = [tool("search_doctors", { name: "Rao" }, "CHECK_AVAILABILITY"), ...middle, planned({ type: "answer" }, "CHECK_AVAILABILITY")];
      const r = await ask({ provider: "cohere", cohereSteps }, day(9, 20), "Is Dr Rao free on Monday at 4 pm?");
      assert.equal(shown(r).length, 10);
      assert.ok(shown(r).includes("16:00"));
      await h.close();
    }
    h = await startLocalAssistant();
  });
  it("nearest times", () => {
    assert.deepEqual(nearestTimes(["09:00", "10:00", "11:00", "12:00"], [], 2), ["09:00", "10:00"]);
    assert.deepEqual(nearestTimes(["09:00", "10:00", "11:00", "12:00"], ["12:30"], 2), ["11:00", "12:00"]);
    assert.deepEqual(nearestTimes(["08:30", "12:00", "19:30"], ["08:00", "20:00"], 2), ["08:30", "19:30"]);
    assert.deepEqual(nearestTimes([], ["08:00"], 2), []);
  });
});
