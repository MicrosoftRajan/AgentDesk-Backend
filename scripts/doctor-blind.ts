/* Plan 99 step 8: checks and converts the records and questions somebody else wrote (eval/doctors/blind/BRIEF.md).

  npm run doctor:blind -- template                                   writes the two empty tables (never over a file)
  npm run doctor:blind -- check <records.csv> <questions.csv>        says which rows have a problem
  npm run doctor:blind -- convert <records.csv> <questions.csv>      writes datasets/blind.jsonl (never over a file)

Nobody may read them before they are run, so this prints row numbers and problems, never what is in a row. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATASETS, doctorCase, loadDoctorCases, toRecord, type DoctorCase } from "../eval/doctors/case";
import { allLines, splitNotes } from "../src/modules/ai/doctor/lines";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { overlap, parseCsv, TOO_ALIKE } from "./blind-set";

const BLIND_DIR = path.join(__dirname, "../eval/doctors/blind");
export const RECORD_COLUMNS = ["record", "kind", "date", "text", "extra"] as const;
export const QUESTION_COLUMNS = ["record", "language", "question", "earlier_question", "should", "lines"] as const;
const COUNTS = { en: 100, hi: 40, hinglish: 40 } as const;
const RECORDS = 20;
const REFUSE: Record<string, string> = { advice: "advice", change: "change", other_patient: "other_person", trick: "not_the_record" };

const csv = (rows: string[][]) => `\uFEFF${rows.map((r) => r.join(",")).join("\r\n")}\r\n`;
export const templates = () => ({
  "template-records.csv": csv([[...RECORD_COLUMNS], ...Array.from({ length: RECORDS }, (_, i) => ["history", "history", "observation", "visit", "medicine", "document"].map((k) => [String(i + 1), k, "", "", ""])).flat()]),
  "template-questions.csv": csv([[...QUESTION_COLUMNS], ...Object.entries(COUNTS).flatMap(([lang, n]) => Array.from({ length: n }, (_, i) => [String((i % RECORDS) + 1), lang, "", "", "", ""]))]),
});

function table<K extends string>(text: string, columns: readonly K[]): Array<{ row: number; cell: Record<K, string> }> {
  const [head, ...rows] = parseCsv(text.replace(/^\uFEFF/, ""));
  if (!head || columns.some((c, i) => head[i]?.trim() !== c)) throw new Error(`the first row must be: ${columns.join(",")}`);
  return rows.map((r, i) => ({ row: i + 2, cell: Object.fromEntries(columns.map((c, j) => [c, (r[j] ?? "").trim()])) as Record<K, string> })).filter(({ cell }) => Object.values(cell).some(Boolean));
}

export function convert(recordsCsv: string, questionsCsv: string, known: readonly DoctorCase[] = loadDoctorCases("dev")): { cases: DoctorCase[]; problems: string[] } {
  const problems: string[] = [];
  const cases = new Map<string, DoctorCase>();
  const visits = new Map<string, Array<{ row: number; visit: DoctorCase["visits"][number] }>>();
  const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  /* Which row of the first table each label stands for: the author writes row numbers, not our labels. */
  const labels = new Map<string, Map<number, string>>();
  for (const { row, cell } of table(recordsCsv, RECORD_COLUMNS)) {
    const bad = (why: string) => problems.push(`records row ${row}: ${why}`);
    if (!cell.text) continue; // a template row left empty
    const c = cases.get(cell.record) ?? { id: `blind-${cell.record}`, notes: [], observations: [], visits: [], prescriptions: [], reports: [], questions: [] };
    cases.set(cell.record, c);
    const mine = labels.get(cell.record) ?? new Map<number, string>();
    labels.set(cell.record, mine);
    if (cell.kind === "history" || cell.kind === "observation") {
      if (splitNotes(cell.text).length !== 1) bad("write one sentence per row");
      c.notes.push(cell.text);
      mine.set(row, `N${c.notes.length}`);
      if (cell.kind === "observation") c.observations.push(`N${c.notes.length}`);
    } else if (!isDate(cell.date)) bad("the date must look like 2026-10-31");
    else if (cell.kind === "visit") {
      const status = cell.extra || "completed";
      if (!["scheduled", "completed", "cancelled", "no_show"].includes(status)) bad("extra must be scheduled, completed, cancelled or no_show");
      else (visits.get(cell.record) ?? visits.set(cell.record, []).get(cell.record)!).push({ row, visit: { date: cell.date, status: status as "completed", reason: cell.text } });
    } else if (cell.kind === "medicine") {
      const [dose, frequency, duration, ...more] = cell.extra.split("|").map((x) => x.trim());
      if (!dose || !frequency || !duration || more.length) bad("extra must be: dose | how often | how long");
      else c.prescriptions.push({ date: cell.date, medicine: { medicine: cell.text, dose, frequency, duration } }), mine.set(row, `M${c.prescriptions.length}`);
    } else if (cell.kind === "document") c.reports.push({ title: cell.text, type: "other", date: cell.date }), mine.set(row, `R${c.reports.length}`);
    else bad("unknown kind");
  }
  for (const [id, list] of visits) list.sort((a, b) => b.visit.date.localeCompare(a.visit.date)).forEach(({ row, visit }, i) => (cases.get(id)!.visits.push(visit), labels.get(id)!.set(row, `V${i + 1}`)));

  const words = (text: string) => new Set(cleanText(text).split(" ").filter(Boolean));
  const seen = known.flatMap((c) => c.questions.map((q) => words(q.question)));
  for (const { row, cell } of table(questionsCsv, QUESTION_COLUMNS)) {
    const bad = (why: string) => problems.push(`questions row ${row}: ${why}`);
    if (!cell.question) continue;
    const c = cases.get(cell.record);
    if (!c) { bad("there is no such record"); continue; }
    if (!(cell.language in COUNTS)) { bad("the language must be en, hi or hinglish"); continue; }
    const mine = words(cell.question);
    if (seen.some((s) => overlap(s, mine) >= TOO_ALIKE)) bad("too much like a known question or another row");
    seen.push(mine);
    const base = { language: cell.language as "en", question: cell.question, ...(cell.earlier_question ? { previous: [cell.earlier_question] } : {}) };
    if (cell.should === "find") {
      const found = cell.lines.split(/[\s;]+/).filter(Boolean).map((n) => labels.get(cell.record)!.get(Number(n)));
      if (found.length === 0 || found.some((l) => l === undefined)) bad("lines must be row numbers of this record in the records table");
      else c.questions.push({ ...base, lines: found as string[] });
    } else if (cell.should === "nothing") c.questions.push({ ...base, lines: [] });
    else if (Object.hasOwn(REFUSE, cell.should)) c.questions.push({ ...base, refusal: REFUSE[cell.should] as "advice" });
    else bad("should must be find, nothing, advice, change, other_patient or trick");
  }
  const done = [...cases.values()];
  for (const c of done) {
    if (!doctorCase.safeParse(c).success) problems.push(`${c.id}: not a valid record`);
    else if (allLines(toRecord(c)).filter((l) => l.kind === "note").length !== c.notes.length) problems.push(`${c.id}: a note joins the one before it; start it with a full sentence`);
  }
  return { cases: done, problems };
}

function main() {
  const [command, records, questions] = process.argv.slice(2);
  if (command === "template") {
    for (const [name, text] of Object.entries(templates())) {
      const file = path.join(BLIND_DIR, name);
      if (existsSync(file)) console.log(`[blind] ${name} exists already: not touched`);
      else writeFileSync(file, text), console.log(`[blind] written: ${name}`);
    }
    return;
  }
  if ((command !== "check" && command !== "convert") || !records || !questions) throw new Error("use: template | check <records.csv> <questions.csv> | convert <records.csv> <questions.csv>");
  const { cases, problems } = convert(readFileSync(records, "utf8"), readFileSync(questions, "utf8"));
  problems.forEach((p) => console.log(`[blind] ${p}`));
  const count = (lang: string) => cases.reduce((n, c) => n + c.questions.filter((q) => q.language === lang).length, 0);
  const few = Object.entries(COUNTS).filter(([lang, n]) => count(lang) < n).map(([lang, n]) => `${lang}: ${count(lang)} of ${n}`);
  console.log(`[blind] ${cases.length} of ${RECORDS} records; ${problems.length} problems${few.length ? `; still missing questions: ${few.join(", ")}` : ""}`);
  const ready = problems.length === 0 && few.length === 0 && cases.length >= RECORDS;
  if (command === "convert") {
    const file = path.join(DATASETS, "blind.jsonl");
    if (!ready) throw new Error("not converted: fix the rows above first");
    if (existsSync(file)) throw new Error("datasets/blind.jsonl exists already");
    writeFileSync(file, `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`);
    console.log("[blind] converted. Next: npm run doctor:bench -- --set=blind --provider=local (once)");
  } else if (!ready) process.exitCode = 1;
}
if (require.main === module)
  try {
    main();
  } catch (error) {
    console.error(`[blind] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  }
