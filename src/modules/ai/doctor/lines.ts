/* Plan 99: the record as numbered lines. The local model only gets to choose numbers; the doctor sees the line
as it was written. So a line has to make sense alone: "Diabetes" under "Family history:" isn't the patient's.

- a heading ("Family history:") keeps what follows it, until an empty line or the next heading;
- a line with a colon stays whole ("Mother: diabetes. Also asthma.");
- otherwise one sentence is one line, and a sentence that leans on the one before it ("Also...", "She...")
  stays with it. */
import type { SummaryItem } from "../patient-summary";
import { ageOn } from "../patient-summary";
import { maskPersonal } from "./mask";
import { fromRecord, prescriptionText, reportText, visitText, type DoctorRecord } from "./record";

export type LineKind = "about" | "note" | "visit" | "prescription" | "report";
export type Line = {
  label: string;
  kind: LineKind;
  /* As it is in the record, for the doctor. */
  text: string;
  /* Without the patient's name and contact details, for the model. */
  masked: string;
  item: SummaryItem;
};

/* A full stop after one of these doesn't end a sentence. */
const ABBREVIATIONS = new Set("dr mr mrs ms prof st no nos vs approx e.g i.e eg ie etc tab tabs cap caps inj syr susp oint mg ml mcg kg cm mm wt ht hr hrs yr yrs mth wk wks temp resp hx dx rx tx fx sx pt b.d o.d t.d.s q.i.d b.i.d t.i.d p.o s.o.s h.s i.v i.m p.r.n a.m p.m".split(" "));
const LEANS_ON_PREVIOUS = /^(?:also|and|but|or|this|that|these|those|it|its|he|she|his|her|they|their|them|same|since then|then|which|both|neither|none|except|however|resolved|stopped|now|not|aur|lekin|par|magar|bhi|yeh|ye|woh|wo|iska|uska|unka|inka|और|लेकिन|पर|मगर|यह|ये|वह|वे|इसका|उसका|उनका|इनका|भी)(?![\p{L}\p{M}])/iu;

function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const end of text.matchAll(/[.!?।]+(?=\s|$)/g)) {
    const stop = end.index + end[0].length;
    const soFar = text.slice(start, stop);
    const last = /(\S+?)[.!?।]+$/.exec(soFar)?.[1]?.toLowerCase().replace(/^[([]+/, "") ?? "";
    /* "Dr.", "A." or the number of a list ("1.") */
    if (end[0] === "." && (ABBREVIATIONS.has(last) || /^\p{L}$/u.test(last) || /^\s*\d{1,2}\.$/.test(soFar))) continue;
    out.push(soFar.trim());
    start = stop;
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

export function splitNotes(notes: string): string[] {
  const out: string[] = [];
  let heading = false;
  for (const raw of notes.split(/\r?\n/)) {
    const line = raw.trim().replace(/\s+/g, " ");
    if (!line) {
      heading = false;
      continue;
    }
    const isHeading = /:$/.test(line);
    if (heading && !isHeading) {
      out[out.length - 1] += ` ${line}`;
      continue;
    }
    heading = isHeading;
    if (/:(?!\d)/.test(line)) {
      out.push(line);
      continue;
    }
    sentences(line).forEach((s, i) => {
      if (i > 0 && LEANS_ON_PREVIOUS.test(s)) out[out.length - 1] += ` ${s}`;
      else out.push(s);
    });
  }
  return out;
}

export function noteLines(record: DoctorRecord): Line[] {
  return splitNotes(record.medicalNotes ?? "").map((text, i) => ({
    label: `N${i + 1}`, kind: "note", text, masked: maskPersonal(text, record.personal), item: { text, sources: [{ type: "notes" }], origin: "ai" },
  }));
}

/* Everything a question may be answered from, in the order it matters when there is too much. */
export function allLines(record: DoctorRecord): Line[] {
  const own = (prefix: string, kind: LineKind, texts: string[], item: (text: string, i: number) => SummaryItem = fromRecord): Line[] =>
    texts.map((text, i) => ({ label: `${prefix}${i + 1}`, kind, text, masked: maskPersonal(text, record.personal), item: item(text, i) }));
  return [
    ...own("A", "about", [`The patient is ${ageOn(record.dateOfBirth, record.today)} years old; gender: ${record.gender}`]),
    ...noteLines(record),
    ...own("M", "prescription", record.prescriptions.rows.flatMap((p) => p.medicines.map((m) => `Prescribed ${prescriptionText(p.date, m)}`))),
    ...own("V", "visit", record.visits.map((v) => `Visit ${visitText(v, record.today)}`), (text, i) => {
      const v = record.visits[i]!;
      return { text, sources: [{ type: "visit", date: v.date, startTime: v.startTime, status: v.status }], origin: "ai" };
    }),
    ...own("R", "report", record.reports.rows.map(reportText)),
  ];
}

/* A cautious guess, never too low by much: Hindi letters cost about one token each, Latin ones about a third. */
export const roughTokens = (text: string): number => {
  const latin = text.match(/[\x20-\x7e]/g)?.length ?? 0;
  return Math.ceil(latin / 3 + ([...text].length - latin));
};

export type Budget = { tokens: number; lines: number };
/* Measured on the M3 (2026-12-29): about 9 s for a full summary, within the 20 s limit. 60 lines, because a reply
that names every line has to fit in 400 tokens. */
export const LINE_BUDGET: Budget = Object.freeze({ tokens: 1_500, lines: 60 });

/* The lines that fit in one request, from the front. The rest is never sent; the caller has to say so. */
export function withinBudget(lines: readonly Line[], budget: Budget = LINE_BUDGET): { sent: Line[]; rest: Line[] } {
  let used = 0;
  let n = 0;
  while (n < lines.length && n < budget.lines) {
    used += roughTokens(`${lines[n]!.label}: ${lines[n]!.masked}\n`);
    if (used > budget.tokens) break;
    n += 1;
  }
  return { sent: lines.slice(0, n), rest: lines.slice(n) };
}
export const forModel = (lines: readonly Line[]): string => lines.map((l) => `${l.label}: ${l.masked}`).join("\n");
