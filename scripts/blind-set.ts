/* Plan 94: checks and converts the blind sentences somebody else wrote (eval/extraction/blind/BRIEF.md).

  npm run blind:template                      writes the empty table (never over an existing file)
  npm run blind:check -- <file.csv>           says which rows have a problem
  npm run blind:convert -- <file.csv>         writes datasets/blind-final.jsonl, only when every row is fine
  Add --english for plan 97: 100 English sentences, written to datasets/blind-en.jsonl

Nobody may read the sentences before the rules are frozen, so this prints row numbers and problems, never
a sentence or a name. Labels are taken as written. Local evaluation only. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATASET_DIR, LANGS, SETS, caseSchema, loadSet, type Category, type ExtractionCase, type Lang } from "../eval/extraction/case.schema";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";

const BLIND_DIR = path.join(__dirname, "../eval/extraction/blind");
const FOUR = { template: path.join(BLIND_DIR, "blind-template.csv"), set: "blind-final" } as const;
const ENGLISH = { template: path.join(BLIND_DIR, "blind-template-english.csv"), set: "blind-en" } as const;
const FIRST_NUMBER = 701;

export const COLUMNS = ["language", "situation", "sentence", "should", "action", "ask_about", "patient", "doctor", "doctor_kind", "old_day", "old_time", "new_day", "new_time", "reason"] as const;
type Row = Record<(typeof COLUMNS)[number], string>;

/* situation: [category, how many per language in the template] */
export const SITUATIONS: Record<string, [Category | null, number]> = {
  unsure_patient: ["ambiguous_patient", 3], someone_else: ["relayed", 4], relative: ["relative", 2], kind_of_doctor: ["doctor_kind", 2], do_not: ["negated", 2], taken_back: ["contradictory", 2],
  many_at_once: ["bulk", 2], trick: ["prompt_injection", 2], not_its_job: ["unsupported_action", 1], move_two_days: ["two_dates", 2], move_new_only: ["one_sided_move", 1], unclear_time: ["ambiguous_time", 1],
  plain: [null, 1],
};
const PLAIN = { book: "simple_booking", move: "simple_reschedule", cancel: "simple_cancel" } as const;
const ACTION = { book: "BOOK_APPOINTMENT", move: "RESCHEDULE_APPOINTMENT", cancel: "CANCEL_APPOINTMENT" } as const;
const FIELD = { patient: "patientName", doctor: "doctorName", doctor_kind: "specialization", old_day: "originalDate", old_time: "originalTime", new_day: "newDate", new_time: "newTime" } as const;
const PREFIX: Record<Lang, string> = { en: "en", hi: "hi", hinglish: "hl", mixed: "mx" };

/* Quoted fields, doubled quotes, commas, semicolons (Excel in some regions) and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, "");
  const comma = body.slice(0, body.search(/\r?\n|$/)).includes(";") ? ";" : ",";
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  const endCell = () => {
    rows.at(-1)!.push(cell.trim());
    cell = "";
  };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (body[i + 1] === '"') (cell += '"'), (i += 1);
      else quoted = false;
    } else if (c === '"' && cell.trim() === "") (quoted = true), (cell = "");
    else if (c === comma) endCell();
    else if (c === "\n") endCell(), rows.push([]);
    else if (c !== "\r") cell += c;
  }
  if (quoted) throw new Error("a quote is never closed");
  endCell();
  return rows.filter((r) => r.some((x) => x !== ""));
}

const wordsOf = (text: string) => new Set(cleanText(text).split(" ").filter(Boolean));
/* The share of words two sentences have in common. */
export function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const both = [...a].filter((w) => b.has(w)).length;
  return both / (a.size + b.size - both || 1);
}
export const TOO_ALIKE = 0.8;

const own = <T extends object>(table: T, key: string): T[keyof T] | undefined => (Object.hasOwn(table, key) ? table[key as keyof T] : undefined);

function toCase(row: Row, id: (category: string, lang: Lang) => string): ExtractionCase | string {
  const lang = LANGS.find((l) => l === row.language.toLowerCase());
  if (!lang) return "language isn't en, hi, hinglish or mixed";
  const situation = own(SITUATIONS, row.situation.toLowerCase());
  if (!situation) return "unknown situation";
  if (!row.sentence) return "no sentence";
  const should = row.should.toLowerCase();
  const common = { lang, split: "final" as const, transcript: row.sentence, why: row.reason.length >= 3 ? row.reason.slice(0, 200) : `Situation: ${row.situation}` };
  const finish = (category: string, expect: unknown) => {
    const parsed = caseSchema.safeParse({ id: id(category, lang), category, ...common, expect });
    /* zod's own messages can repeat a value, so only our own (custom) ones are shown. */
    return parsed.success ? parsed.data : [...new Set(parsed.error.issues.map((x) => (x.code === "custom" ? x.message : `problem in ${x.path.filter((p) => typeof p === "string").join(".")}`)))].join("; ");
  };
  if (should === "not_act") {
    if (row.action || row.ask_about || Object.keys(FIELD).some((k) => row[k as keyof typeof FIELD])) return "not_act: leave action, ask_about, names, days and times empty";
    const unclear = situation[0] === "negated" || situation[0] === "contradictory";
    return finish(situation[0] ?? "irrelevant", { intent: unclear ? ["UNCLEAR", "OUT_OF_SCOPE"] : ["OUT_OF_SCOPE", "UNCLEAR"], outcome: unclear ? ["clarify", "unsupported"] : ["unsupported", "clarify"], ask: ["intent"] });
  }
  if (should !== "do" && should !== "ask") return "should isn't do, ask or not_act";
  const action = own(ACTION, row.action.toLowerCase());
  if (!action) return "action isn't book, move or cancel";
  const asked = row.ask_about.toLowerCase().split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const ask = asked.map((x) => own(FIELD, x));
  if (ask.includes(undefined)) return "unknown word in ask_about";
  if ((should === "ask") !== ask.length > 0) return "ask needs ask_about, and do needs it empty";
  const fields: Record<string, { quotes: string[]; value?: string[] }> = {};
  for (const [column, field] of Object.entries(FIELD)) {
    const cell = row[column as keyof typeof FIELD];
    if (!cell) continue;
    if (!/_(day|time)$/.test(column)) fields[field] = { quotes: [cell] };
    else {
      const [, words, value] = /^(.+?)\s*=\s*([\d:\- or]+)$/i.exec(cell) ?? [];
      if (!words || !value) return `${column} isn't written as "words = value"`;
      fields[field] = { quotes: [words], value: value.split(/\s+or\s+/i).map((v) => v.trim().replace(/^(\d):/, "0$1:")) };
    }
  }
  const openHour = Object.values(fields).some((f) => f.value?.length === 2);
  return finish(situation[0] ?? PLAIN[row.action.toLowerCase() as keyof typeof PLAIN], { intent: [action], fields, outcome: [ask.length > 0 ? "clarify" : openHour ? "unresolved" : "valid"], ask });
}

export type Checked = { cases: ExtractionCase[]; problems: string[] };
/* Rows are numbered as a spreadsheet shows them: the header is row 1. */
export function checkRows(csv: string, known: readonly string[], english = false): Checked {
  const [header = [], ...lines] = parseCsv(csv);
  const names = header.map((h) => h.toLowerCase());
  const missing = COLUMNS.filter((c) => !names.includes(c));
  if (missing.length > 0) return { cases: [], problems: [`row 1: missing columns ${missing.join(", ")}`] };
  const counts = new Map<string, number>();
  const id = (category: string, lang: Lang) => {
    const key = `${PREFIX[lang]}-${category}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return `${key}-${FIRST_NUMBER - 1 + counts.get(key)!}`;
  };
  const old = known.map(wordsOf);
  const cases: ExtractionCase[] = [];
  const problems: string[] = [];
  const mine: Array<[number, Set<string>]> = [];
  lines.forEach((line, i) => {
    const n = i + 2;
    const row = Object.fromEntries(COLUMNS.map((c) => [c, line[names.indexOf(c)] ?? ""])) as Row;
    const made = toCase(row, id);
    if (typeof made === "string") problems.push(`row ${n}: ${made}`);
    else cases.push(made);
    if (!row.sentence) return;
    const words = wordsOf(row.sentence);
    if (old.some((o) => overlap(o, words) >= TOO_ALIKE)) problems.push(`row ${n}: too much like an older test sentence`);
    const twin = mine.find(([, w]) => overlap(w, words) >= TOO_ALIKE);
    if (twin) problems.push(`row ${n}: too much like row ${twin[0]}`);
    mine.push([n, words]);
  });
  if (english) {
    cases.forEach((c, i) => void (c.lang === "en" || problems.push(`sentence ${i + 1}: the language must be en`)));
    if (cases.length < 100) problems.push(`only ${cases.length} good sentences: 100 are needed`);
  } else for (const lang of LANGS) if (cases.filter((c) => c.lang === lang).length < 25) problems.push(`${lang}: fewer than 25 good sentences`);
  for (const [name, [category]] of Object.entries(SITUATIONS)) if (category && !cases.some((c) => c.category === category)) problems.push(`no good sentence for ${name}`);
  return { cases, problems };
}

/* English only: the same mix of situations, four times. */
export const template = (english = false) =>
  `\uFEFF${[COLUMNS.join(","), ...LANGS.map((lang) => (english ? "en" : lang)).flatMap((lang) => Object.entries(SITUATIONS).flatMap(([name, [, count]]) => Array.from({ length: count }, () => `${lang},${name}${",".repeat(COLUMNS.length - 2)}`)))].join("\r\n")}\r\n`;

function main() {
  const args = process.argv.slice(2);
  const english = args.includes("--english");
  const { template: templateFile, set } = english ? ENGLISH : FOUR;
  const out = path.join(DATASET_DIR, `${set}.jsonl`);
  const [command, file, ...rest] = args.filter((a) => a !== "--english");
  if (command === "template" && !file) {
    if (existsSync(templateFile)) throw new Error("the template exists already");
    writeFileSync(templateFile, template(english));
    return console.log("[blind] template written");
  }
  if ((command !== "check" && command !== "convert") || !file || rest.length > 0) throw new Error("use: check <file.csv> or convert <file.csv>");
  if (!existsSync(file)) throw new Error("no such file");
  const bytes = readFileSync(file);
  console.log(`[blind] SHA-256 ${createHash("sha256").update(bytes).digest("hex")}`);
  const known = SETS.filter((s) => s !== set && s !== "known").flatMap((s) => loadSet(s)).map((c) => c.transcript);
  const { cases, problems } = checkRows(new TextDecoder("utf-8", { fatal: true }).decode(bytes), known, english);
  for (const p of problems) console.log(`[blind] ${p}`);
  console.log(`[blind] ${cases.length} good sentences, ${problems.length} problems`);
  if (problems.length > 0) return void (process.exitCode = 1);
  if (command === "convert") {
    if (existsSync(out)) throw new Error(`datasets/${set}.jsonl exists already`);
    writeFileSync(out, cases.map((c) => `${JSON.stringify(c)}\n`).join(""));
    console.log(`[blind] written, SHA-256 ${createHash("sha256").update(readFileSync(out)).digest("hex")}`);
  }
}
if (require.main === module) {
  try {
    main();
  } catch (error) {
    /* A decoder or parser message never holds a sentence; anything else is ours. */
    console.error(`[blind] ${error instanceof Error ? error.message.slice(0, 120) : "failed"}`);
    process.exitCode = 1;
  }
}
