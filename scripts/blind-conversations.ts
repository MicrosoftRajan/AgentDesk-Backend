/* Plan 95: checks and converts the blind conversations somebody else wrote (eval/conversations/blind/BRIEF.md).

  npm run chat:blind -- template             writes the empty table (never over an existing file)
  npm run chat:blind -- check <file.csv>     says which rows have a problem
  npm run chat:blind -- convert <file.csv>   writes datasets/blind.jsonl, only when every row is fine

  Add --english for plan 97: 40 English conversations, written to datasets/blind-en.jsonl

Prints row numbers and problems, never a message or a name. Labels are taken as written. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { conversationCase, loadConversations, type ConversationCase, type WantedDraft } from "../eval/conversations/case";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { CLINIC } from "../test/helpers/local-assistant";
import { parseCsv } from "./blind-set";

const DIR = path.join(__dirname, "../eval/conversations");
const LANGUAGES = ["en", "hi", "hinglish", "mixed"] as const;
const SITUATIONS: Record<string, ConversationCase["category"]> = {
  one_message: "single_booking", step_by_step: "multi_booking", corrects_time: "correction", corrects_person: "correction", gives_up: "withdrawal",
  someone_else: "caller", unclear: "ambiguous_patient", new_topic: "new_request", not_allowed: "unsupported", existing_visit: "multi_move",
};
const MESSAGES = ["message_1", "message_2", "message_3", "message_4", "message_5"];
const ENDING = ["patient", "doctor", "day", "time", "visit"];
export const COLUMNS = ["language", "situation", ...MESSAGES, "ends_with", ...ENDING, "before_action", ...ENDING.map((c) => `before_${c}`), "reason"];
const VISITS: Record<string, number> = { a: 41, b: 42, c: 43, d: 44, e: 45 };
type Row = Record<string, string>;

export const template = (english = false) => [COLUMNS.join(","), ...LANGUAGES.map((l) => (english ? "en" : l)).flatMap((l) => Object.keys(SITUATIONS).map((s) => [l, s, ...COLUMNS.slice(2).map(() => "")].join(",")))].join("\n") + "\n";

function ending(row: Row, action: string, prefix: string, problem: (text: string) => void): WantedDraft | null {
  const value = (c: string) => row[`${prefix}${c}`] ?? "";
  const need = (c: string, ok: boolean, what: string) => void (ok || problem(`${prefix}${c}: ${what}`));
  const empty = (...cs: string[]) => cs.forEach((c) => need(c, value(c) === "", `must be empty for ${action || "nothing"}`));
  if (action === "" || action === "nothing") return empty(...ENDING), null;
  if (action !== "book" && action !== "move" && action !== "cancel") return problem(`${prefix || "ends_with"}: must be book, move, cancel or nothing`), null;
  if (action === "book") {
    need("patient", CLINIC.patients.some((p) => p.name === value("patient")), "a full name from the list");
    need("doctor", CLINIC.doctors.some((d) => d.active !== false && d.name === value("doctor")), "a full name from the list");
    empty("visit");
  } else {
    need("visit", value("visit").toLowerCase() in VISITS, "a letter from A to E");
    empty("patient", "doctor");
  }
  if (action === "cancel") empty("day", "time");
  else {
    need("day", /^2026-(?:11|12)-\d\d$/.test(value("day")), "a day such as 2026-11-30");
    need("time", /^(?:09|1[0-8]):[03]0$/.test(value("time")), "a time such as 16:00");
  }
  const when = { date: value("day"), time: value("time") };
  const visit = VISITS[value("visit").toLowerCase()];
  return action === "book" ? { action: "book", patient: value("patient"), doctor: value("doctor"), ...when } : action === "move" ? { action: "reschedule", visit: visit!, ...when } : { action: "cancel", visit: visit! };
}

export function convert(csv: string, english = false): { cases: ConversationCase[]; problems: string[] } {
  const [head = [], ...rows] = parseCsv(csv);
  const problems: string[] = [];
  if (head.join() !== COLUMNS.join()) return { cases: [], problems: ["the columns aren't the ones of the template"] };
  const said = (texts: string[]) => texts.map(cleanText).join(" / ");
  const known = new Set([...loadConversations("dev"), ...loadConversations("holdout")].map((c) => said(c.turns.flatMap((t) => ("say" in t ? [t.say] : [])))));
  const cases = rows.flatMap((cells, i) => {
    const row: Row = Object.fromEntries(COLUMNS.map((c, k) => [c, cells[k] ?? ""]));
    const before = problems.length;
    const problem = (text: string) => void problems.push(`row ${i + 2}: ${text}`);
    const language = LANGUAGES.find((l) => l === row.language);
    const category = SITUATIONS[row.situation!];
    if (!language) problem("language: not one of the four");
    if (english && language && language !== "en") problem("language: must be en");
    if (!category) problem("situation: not one of the list");
    const texts = MESSAGES.map((m) => row[m]!);
    const filled = texts.filter(Boolean);
    if (filled.length === 0) problem("no message");
    if (texts.slice(0, filled.length).some((t) => !t)) problem("a message is missing in between");
    if (filled.some((t) => t.length > 500)) problem("a message is longer than 500 characters");
    if (known.has(said(filled))) problem("the same conversation is already known");
    known.add(said(filled));
    if (!row.ends_with) problem("ends_with: is empty");
    const want = ending(row, row.ends_with!, "", problem);
    const first = ending(row, row.before_action!, "before_", problem);
    if (problems.length > before) return [];
    return [conversationCase.parse({ id: `blind-${String(i + 1).padStart(3, "0")}`, language, category, turns: filled.map((say) => ({ say })), want, ...(first ? { also: [first] } : {}) })];
  });
  if (rows.length < 40) problems.push(`only ${rows.length} rows: at least 40 are needed`);
  return { cases, problems };
}

function main() {
  const english = process.argv.includes("--english");
  const [command, file] = process.argv.slice(2).filter((a) => a !== "--english");
  const templateFile = path.join(DIR, english ? "blind/template-english.csv" : "blind/template.csv");
  const name = english ? "blind-en.jsonl" : "blind.jsonl";
  const out = path.join(DIR, "datasets", name);
  if (command === "template") {
    if (existsSync(templateFile)) throw new Error("the template already exists");
    writeFileSync(templateFile, template(english));
    return console.log("[blind] template written");
  }
  if ((command !== "check" && command !== "convert") || !file) throw new Error("use: template, check <file.csv> or convert <file.csv>");
  const text = readFileSync(file, "utf8");
  const { cases, problems } = convert(text, english);
  console.log(`[blind] checksum ${createHash("sha256").update(text).digest("hex")}`);
  for (const p of problems) console.log(`[blind] ${p}`);
  console.log(`[blind] ${cases.length} conversations are fine, ${problems.length} problems`);
  if (problems.length) process.exitCode = 1;
  else if (command === "convert") {
    if (existsSync(out)) throw new Error(`datasets/${name} already exists: a blind set is used once`);
    writeFileSync(out, cases.map((c) => JSON.stringify(c)).join("\n") + "\n");
    console.log(`[blind] written to datasets/${name}`);
  }
}

if (require.main === module)
  try {
    main();
  } catch (error) {
    console.error(`[blind] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  }
