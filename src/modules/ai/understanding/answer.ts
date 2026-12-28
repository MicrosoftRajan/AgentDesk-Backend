/* Plan 93: a short answer to the server's own question, read without a model ("kal 4 baje", "Dr Sharma").

It counts only when the whole message is that answer. An action word, a refusal, a question or any word that
isn't expected makes it null, and the message is then read like any other. Pure; logs nothing. */
import { findDates, findTimes, nfc, parseDate, parseTime, timeOptions } from "../assistant.normalize";
import { checkName, cleanText } from "../extraction/extraction.evidence";
import { asksForMany, asksForOther, readAction } from "../extraction/extraction.intent";
import type { ReplyTemplateKey } from "../reply-descriptor";

export type When = { kind: "when"; date?: string; times: string[] };
export type Answer = { kind: "patient"; name: string } | { kind: "doctor"; name: string } | When;

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(" ").map(nfc));
/* May stand around an answer without changing it. Never a "no", an "or" or a limit such as "after". */
const FILLER = setOf(
  "it's its it is the on at for with to please pls ok okay yes yeah ji haan han hai ko ke ka ki pe par saath sath wala wali mr mrs ms dr doctor patient name naam mera " +
    "जी हाँ हां है को के का की पर साथ वाला वाली डॉ डॉक्टर मरीज मरीज़ पेशेंट नाम",
);
const MAX_WORDS = 8;
const MAX_NAME_WORDS = 3;

export function readWhen(plain: string, today: string): When | null {
  const [dates, times] = [findDates(plain), findTimes(plain)];
  if (dates.length > 1 || times.length > 1 || dates.length + times.length === 0) return null;
  let rest = plain;
  for (const span of [...dates, ...times]) rest = rest.slice(0, span.start) + " ".repeat(span.end - span.start) + rest.slice(span.end);
  /* "subah", "shaam" beside a time belong to it; parseTime reads them. */
  const partOfDay = setOf("morning afternoon evening subah dopahar shaam raat baje सुबह दोपहर शाम रात बजे");
  if (rest.split(" ").some((w) => w && !FILLER.has(w) && !(times.length > 0 && partOfDay.has(w)))) return null;
  const date = dates.length ? parseDate(plain, today) : null;
  const options = times.length ? timeOptions(parseTime(plain)) : [];
  if (dates.length > 0 && date?.kind !== "date") return null;
  if (times.length > 0 && options.length === 0) return null;
  return { kind: "when", ...(date?.kind === "date" ? { date: date.date } : {}), times: options };
}

export function readName(plain: string, role: "patient" | "doctor"): Answer | null {
  const words = plain.split(" ").filter((w) => !FILLER.has(w));
  if (words.length === 0 || words.length > MAX_NAME_WORDS || !plain.includes(words.join(" "))) return null;
  const checked = checkName(plain, words.join(" "), role);
  if (!("problem" in checked)) return { kind: role, name: checked.name };
  /* A name on its own is no proof in a request, but here it was just asked for (plan 94). */
  if (checked.problem !== (role === "patient" ? "unconfirmed" : "wrong_role")) return null;
  const answered = checkName(role === "patient" ? `${words.join(" ")} ki visit` : `dr ${words.join(" ")}`, words.join(" "), role);
  return "problem" in answered ? null : { kind: role, name: answered.name };
}

export function readAnswer(asked: ReplyTemplateKey | undefined, text: string, today: string): Answer | null {
  const plain = cleanText(text);
  if (!plain || plain.split(" ").length > MAX_WORDS || text.includes("?")) return null;
  const action = readAction(plain);
  if (!("problem" in action) || action.problem !== "missing" || asksForMany(plain) || asksForOther(plain)) return null;
  switch (asked) {
    case "question.which_patient":
      return readName(plain, "patient");
    case "question.which_doctor":
      return readName(plain, "doctor");
    case "question.which_date":
    case "question.which_slot":
    case "question.which_appointment":
      return readWhen(plain, today);
    default:
      return null;
  }
}
