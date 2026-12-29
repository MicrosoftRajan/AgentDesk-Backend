/* Plan 94: the time a user asks for is compared with every free time of the day. The flow used to look at the first 12 only: a free 4 pm
was called taken, and "8 baje" became 08:00 without asking although 20:00 was free too. */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { nearestTimes } from "../src/modules/ai/assistant.decision";
import { says, startLocalAssistant, type HarnessOptions } from "./helpers/local-assistant";

type Json = Record<string, any>;
let h: Awaited<ReturnType<typeof startLocalAssistant>>;
afterEach(() => h?.close());

const day = (from: number, count: number) => Array.from({ length: count }, (_, i) => `${String(from + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
const options = (newTime: string): HarnessOptions => ({ steps: [says({ intent: "BOOK_APPOINTMENT", patientName: "Rohan", doctorName: "Dr Rao", newDate: "Monday", newTime })] });
const ask = async (options: HarnessOptions, free: string[], text: string): Promise<Json> => {
  h = await startLocalAssistant(options);
  h.reader.defaultFree = free;
  return (await h.talk()).say(text);
};
const shown = (r: Json): string[] => (r.choices ?? []).map((c: Json) => c.label);

describe("free times (plan 94)", () => {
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

describe("free times: tapped, and listed (plan 94)", () => {
  it("a tapped time stays", async () => {
    h = await startLocalAssistant(options("8 baje"));
    h.reader.defaultFree = day(8, 25);
    const c = await h.talk();
    assert.equal((await c.tap(await c.say("Rohan ko Dr Rao ke saath Monday 8 baje book karo"), "20:00")).draft?.startTime, "20:00");
  });
  it("asked whether a doctor is free at a time, the list is around that time", async () => {
    const r = await ask({ steps: [says({ intent: "CHECK_AVAILABILITY", doctorName: "Dr Rao", newDate: "Monday", newTime: "4 pm" })] }, day(9, 20), "Is Dr Rao free on Monday at 4 pm?");
    assert.equal(shown(r).length, 10);
    assert.ok(shown(r).includes("16:00"));
  });
  it("nearest times", () => {
    assert.deepEqual(nearestTimes(["09:00", "10:00", "11:00", "12:00"], [], 2), ["09:00", "10:00"]);
    assert.deepEqual(nearestTimes(["09:00", "10:00", "11:00", "12:00"], ["12:30"], 2), ["11:00", "12:00"]);
    assert.deepEqual(nearestTimes(["08:30", "12:00", "19:30"], ["08:00", "20:00"], 2), ["08:30", "19:30"]);
    assert.deepEqual(nearestTimes([], ["08:00"], 2), []);
  });
});
