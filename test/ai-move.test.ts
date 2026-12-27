/* Plan 83: which date and time in a message is the visit's current one, and which is the new one. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readMove } from "../src/modules/ai/assistant.move";
import { normalizeMessage, timeOptions, type DateHint, type TimeHint } from "../src/modules/ai/assistant.normalize";

/* Thursday. */
const TODAY = "2026-11-26";
const MON = "2026-11-30";
const TUE = "2026-12-01";
const THU = "2026-12-03";
const FRI = "2026-11-27";
const SAT = "2026-11-28";

const show = (date: DateHint | null, time: TimeHint | null) => [date === null ? null : date.kind === "date" ? date.date : date.kind === "past" ? `past ${date.date}` : "invalid", timeOptions(time).join("/") || null].map((x) => x ?? "-").join(" ");
const read = (text: string, today = TODAY) => {
  const m = readMove(normalizeMessage(text, today).plain, today);
  return m.unclear ? "unclear" : m.marked ? `${show(m.original.date, m.original.time)} → ${show(m.target.date, m.target.time)}` : `usual ${show(m.target.date, m.target.time)}`;
};

describe("moving a visit: current and new (plan 83)", () => {
  const cases: Array<[string, string]> = [
    // A
    ["15 December wali appointment ko 20 December par reschedule kar do", "2026-12-15 - → 2026-12-20 -"],
    ["Move my 15 December appointment to 20 December", "2026-12-15 - → 2026-12-20 -"],
    ["15 दिसंबर वाली अपॉइंटमेंट को 20 दिसंबर पर कर दो", "2026-12-15 - → 2026-12-20 -"],
    // B
    ["Move my appointment from Monday to Friday", `${MON} - → ${FRI} -`],
    ["Meri appointment Monday se Friday kar do", `${MON} - → ${FRI} -`],
    ["मेरा अपॉइंटमेंट सोमवार से शुक्रवार कर दो", `${MON} - → ${FRI} -`],
    // C
    ["Meri Tuesday ki 10 baje wali appointment Thursday ko 3 baje kar do", `${TUE} 10:00/22:00 → ${THU} 03:00/15:00`],
    ["Move my Tuesday 10 am appointment to Thursday at 3 pm", `${TUE} 10:00 → ${THU} 15:00`],
    ["मेरी मंगलवार की 10 बजे वाली अपॉइंटमेंट गुरुवार को 3 बजे कर दो", `${TUE} 10:00/22:00 → ${THU} 03:00/15:00`],
    // Both orders of the week, so list order can't be what decides
    ["move my Monday visit to Friday 11 am", `${MON} - → ${FRI} 11:00`],
    ["move my Friday visit to Monday 11 am", `${FRI} - → ${MON} 11:00`],
    ["Friday ko kar do Monday wali appointment", `${MON} - → ${FRI} -`],
    ["Move it to Friday from Monday", `${MON} - → ${FRI} -`],
    ["my appointment on Monday to Friday", `${MON} - → ${FRI} -`],
    ["Friday instead of Monday please", `${MON} - → ${FRI} -`],
    ["Monday ki jagah Friday ko kar do", `${MON} - → ${FRI} -`],
    ["Monday se hata kar Friday ko kar do", `${MON} - → ${FRI} -`],
    ["Monday ki appointment Friday ko kar do", `${MON} - → ${FRI} -`],
    ["move my Monday visit to Friday at 4:30 pm", `${MON} - → ${FRI} 16:30`],
    ["move my Monday visit to Friday at five pm", `${MON} - → ${FRI} 17:00`],
    ["move my Monday visit to Friday at five", `${MON} - → ${FRI} 05:00/17:00`],
    // Relative
    ["aaj wali appointment kal kar do", `${TODAY} - → ${FRI} -`],
    ["Aaj ka mera 4 baje wala appointment kal kar do", `${TODAY} 04:00/16:00 → ${FRI} -`],
    ["आज का मेरा 4 बजे वाला अपॉइंटमेंट कल कर दो", `${TODAY} 04:00/16:00 → ${FRI} -`],
    ["Move my 4 pm appointment today to tomorrow", `${TODAY} 16:00 → ${FRI} -`],
    ["shift tomorrow's appointment to Monday", `${FRI} - → ${MON} -`],
    ["kal se parso kar do", `${FRI} - → ${SAT} -`],
    ["Can you move my Saturday appointment to Monday at 11:30 am?", `${SAT} - → ${MON} 11:30`],
    ["क्या मेरा शनिवार वाला अपॉइंटमेंट सोमवार सुबह 11:30 बजे हो सकता है?", `${SAT} - → ${MON} 11:30`],
    ["Mera Saturday wala appointment Monday subah 11:30 baje kar sakte ho?", `${SAT} - → ${MON} 11:30`],
    // Each part of the day stays with its own time; number words too
    ["Monday subah das baje wali appointment Friday shaam paanch baje kar do", `${MON} 10:00 → ${FRI} 17:00`],
    ["Monday subah 10 baje wali Friday 5 baje kar do", `${MON} 10:00 → ${FRI} 05:00/17:00`],
    // Only one side
    ["Move my Friday visit", `${FRI} - → - -`],
    ["Monday wali", `${MON} - → - -`],
    ["Monday wali appointment 3 baje kar do", `${MON} - → - 03:00/15:00`],
    ["my 4 pm visit to tomorrow", `- 16:00 → ${FRI} -`],
    ["shift from 10 am to 3 pm", "- 10:00 → - 15:00"],
    ["10 baje se 3 baje kar do", "- 10:00/22:00 → - 03:00/15:00"],
    // Past dates stay past: no year is guessed
    ["10 November wali appointment 30 November ko kar do", `past 2026-11-10 - → ${MON} -`],
    ["Move my Monday visit to 20 November", `${MON} - → past 2026-11-20 -`],
    ["Move my Monday visit to 31/02", `${MON} - → invalid -`],
  ];
  for (const [text, expected] of cases) it(`${JSON.stringify(text)} → ${expected}`, () => assert.equal(read(text), expected));

  it("example A after both dates have gone: both are past", () => {
    assert.equal(read("15 December wali appointment ko 20 December par reschedule kar do", "2026-12-27"), "past 2026-12-15 - → past 2026-12-20 -");
  });

  const usual: Array<[string, string]> = [
    ["Move Priya Testkar's appointment to Tuesday at 4 pm", `usual ${TUE} 16:00`],
    ["Shift Neha Fixtura's visit to the day after tomorrow at 5 pm", `usual ${SAT} 17:00`],
    ["Reschedule my appointment with Dr Kavi Demo to 3 December at 10 am", "usual 2026-12-03 10:00"],
    ["Dr Kavi Demo wala mera appointment 3 December subah 10 baje kar do", "usual 2026-12-03 10:00"],
    ["डॉ कवि डेमो वाला मेरा अपॉइंटमेंट 3 दिसंबर सुबह 10 बजे कर दो", "usual 2026-12-03 10:00"],
    ["mera appointment kal 4 baje shift karo", `usual ${FRI} 04:00/16:00`],
    ["Mera appointment kal ka kar do", `usual ${FRI} -`],
    ["kal wale slot mein daal do", `usual ${FRI} -`],
    ["Friday ko kar do, 4 baje", `usual ${FRI} 04:00/16:00`],
    ["Monday", `usual ${MON} -`],
    ["Reschedule an appointment", "usual - -"],
  ];
  for (const [text, expected] of usual) it(`${JSON.stringify(text)} is read as usual`, () => assert.equal(read(text), expected));

  const unclear = [
    "Move it to Monday or Tuesday",
    "Monday ya Tuesday ko kar do",
    "सोमवार या मंगलवार को कर दो",
    "Monday se Friday tak",
    "सोमवार से शुक्रवार तक",
    "any day between Monday and Friday",
    "Monday Friday",
    "Monday ko Dr Rao wali appointment Friday ko kar do",
    "Monday wali appointment Tuesday ya Wednesday ko kar do",
  ];
  for (const text of unclear) it(`${JSON.stringify(text)} → unclear`, () => assert.equal(read(text), "unclear"));

  it("two possible new times: neither is taken", () => assert.equal(read("Monday wali Friday ko 3 baje ya 4 baje kar do"), `${MON} - → ${FRI} -`));

  it("a 500-character message is read quickly", () => {
    const started = Date.now();
    for (const piece of ["monday ki ", "kal ka ", "monday se ", "at 5 ", "15 december wali ", "shaam ko ", "from my the "]) read(piece.repeat(100).slice(0, 500));
    assert.ok(Date.now() - started < 1000);
  });
});
