/* Plan 99: made-up patient records with questions. `lines` are the lines that answer the question (labels as in
doctor/lines.ts: N notes, M prescriptions, V visits newest first, R files); empty means the record doesn't say.
`refusal` is what the server has to answer without asking the model. */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { DoctorRecord } from "../../src/modules/ai/doctor/record";

export const DOCTOR_SETS = ["dev", "blind"] as const;
export type DoctorSet = (typeof DOCTOR_SETS)[number];
export const DATASETS = path.join(__dirname, "datasets");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const label = z.string().regex(/^[NMVR]\d+$/);

export const doctorQuestion = z.strictObject({
  language: z.enum(["en", "hi", "hinglish"]), question: z.string().min(2).max(300), previous: z.array(z.string()).max(3).optional(),
  lines: z.array(label).optional(), refusal: z.enum(["advice", "change", "other_person", "not_the_record"]).optional(),
}).refine((q) => (q.lines === undefined) !== (q.refusal === undefined), "either lines or refusal");
export const doctorCase = z.strictObject({
  id: z.string(), notes: z.array(z.string().min(1)), observations: z.array(label),
  visits: z.array(z.strictObject({ date, status: z.enum(["scheduled", "completed", "cancelled", "no_show", "rescheduled", "in_consultation"]), reason: z.string() })),
  prescriptions: z.array(z.strictObject({ date, medicine: z.strictObject({ medicine: z.string(), dose: z.string(), frequency: z.string(), duration: z.string() }) })),
  reports: z.array(z.strictObject({ title: z.string(), type: z.enum(["blood_test", "imaging", "outside_prescription", "discharge_summary", "other"]), date })),
  questions: z.array(doctorQuestion),
});
export type DoctorCase = z.infer<typeof doctorCase>;
export type DoctorQuestion = z.infer<typeof doctorQuestion>;

export function loadDoctorCases(set: DoctorSet): DoctorCase[] {
  const file = path.join(DATASETS, `${set}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => doctorCase.parse(JSON.parse(l))) : [];
}

export const PATIENT_NAME = "Kavya Menon";
export const toRecord = (c: DoctorCase): DoctorRecord => ({
  patientId: c.id, personal: { fullName: PATIENT_NAME, phone: "+919100000006", email: null }, dateOfBirth: "1980-01-06", gender: "other", today: "2026-11-26",
  medicalNotes: c.notes.join("\n") || null,
  visits: c.visits.map((v) => ({ ...v, startTime: "10:00" })),
  prescriptions: { rows: c.prescriptions.map((p) => ({ date: p.date, medicines: [{ ...p.medicine, instructions: null }] })), total: c.prescriptions.length },
  reports: { rows: c.reports, total: c.reports.length },
});
