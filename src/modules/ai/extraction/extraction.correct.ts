/* Plan 97: a day or time that was corrected right away. Pure; logs nothing.

"3 pm, actually make it 4 pm", "Friday, sorry, Saturday", "3 pm nahi 4 pm": the first one is left out, so
the rest of the rules read only the last one. This happens only when it can't mean anything else:
- exactly two days (or two times) are said, and only correcting words stand between them;
- what follows doesn't say anything about the second one ("no 4 pm is full") and takes nothing back.
Anything else stays as it was, and the assistant asks. If the model quotes the first one, it asks too. */
import { AM_WORDS, findDates, findTimes, nfc, PM_WORDS, type Span } from "../assistant.normalize";

const any = (words: string) => `(?:${words.split("|").map(nfc).join("|")})`;
const SAYS_SO = any("no sorry|sorry no|no wait|wait no|no actually|actually no|no|sorry|actually|i mean|make it|make that|nahi|nahin|nhi|matlab|नहीं|नही|सॉरी|मतलब");
const BETWEEN = new RegExp(`^(?: ${any("visit|appointment")})? ${SAYS_SO}(?: ${SAYS_SO})?(?: ${any("on|at|to|for|the")}){0,2} $`);
const NOT_BEFORE = new RegExp(`(?:^| )${any("not|or|ya|या|except|before|after|between|from|instead of|by|until|till")}(?: ${any("on|at|the")})? $`);
const DAY_PART = [AM_WORDS, PM_WORDS].flatMap((w) => [...w.latin!.filter((x) => !x.includes(".")), ...w.devanagari!]).join("|");
/* What may come right after the second one. */
const NEXT = new RegExp(`^(?:$| (?:${any("at|on|in|with|for|please|plz|pls|instead|thanks|one|visit|appointment|ko|ki|ka|ke|pe|par|wali|book|shift|move|cancel|reschedule|kar|karo|kardo|krdo|को|की|का|के|पर|वाली|बुक|शिफ्ट|कर|करो|रद्द|कैंसिल")}|${any(DAY_PART)})(?= |$))`);
/* Said later, these can turn the correction around again. */
const UNSETTLED = new RegExp(`(?:^| )(?:${any("no|not|nor|or|sorry|actually|wait|maybe|but|though|full|busy|closed|free|booked|available|instead of|nahi|nahin|nhi|mat|ya|lekin|magar|matlab|नहीं|नही|मत|या|लेकिन|मगर|मतलब")}|[a-z]+n't)(?= |$)`);

function correctedAway(plain: string, spans: Span[], others: Span[]): Span | null {
  if (spans.length !== 2) return null;
  const [first, second] = spans as [Span, Span];
  if (!BETWEEN.test(plain.slice(first.end, second.start)) || NOT_BEFORE.test(plain.slice(0, first.start))) return null;
  const after = plain.slice(second.end);
  const nextIsWhen = others.some((o) => o.start === second.end + 1);
  if ((!nextIsWhen && !NEXT.test(after)) || UNSETTLED.test(after)) return null;
  return { start: first.start, end: second.start };
}

/* From the start of each left-out value to the start of the one that replaced it. */
export function correctedSpans(plain: string): Span[] {
  const [dates, times] = [findDates(plain), findTimes(plain)];
  return [correctedAway(plain, dates, times), correctedAway(plain, times, dates)].filter((s) => s !== null);
}

/* The transcript as the person meant it. */
export const settle = (plain: string): string =>
  correctedSpans(plain)
    .sort((a, b) => b.start - a.start)
    .reduce((text, s) => text.slice(0, s.start) + text.slice(s.end), plain);
