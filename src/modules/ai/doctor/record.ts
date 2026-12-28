/* Plan 99: everything the doctor's AI may know about one patient, read in one place.

Every read carries the doctor's scope in its own SQL: the patient and the uploaded files need the care rule,
visits and prescriptions are only this doctor's own. The caller comes from the token and the patient from the
path; nothing here comes from a model or a question.

It also holds what the server says about the record by itself (origin "record"): no model writes these. */
import type { AppointmentStatus, Gender, MedicalRecordType } from "../../../models/enums";
import type { MedicalRecordsRepository } from "../../medical-records/medical-records.repository";
import type { PatientsService } from "../../patients/patients.service";
import type { Caller } from "../../patients/patients.types";
import type { PrescriptionsRepository } from "../../prescriptions/prescriptions.repository";
import type { Medicine } from "../../prescriptions/prescriptions.types";
import type { SummaryItem } from "../patient-summary";
import type { Personal } from "./mask";

export const PRESCRIPTIONS_SHOWN = 10;
export const REPORTS_SHOWN = 20;
export const CONSULTATIONS_SHOWN = 12;

export type RecordVisit = { date: string; startTime: string; status: AppointmentStatus; reason: string | null };
export type DoctorRecord = {
  patientId: string;
  /* Only for taking it out of free text. Never sent to a model. */
  personal: Personal;
  dateOfBirth: string;
  gender: Gender;
  medicalNotes: string | null;
  /* This doctor's own visits, newest first. */
  visits: RecordVisit[];
  /* From this doctor's own visits, newest first. */
  prescriptions: { rows: Array<{ date: string; medicines: Medicine[] }>; total: number };
  /* Titles only: files are never opened. */
  reports: { rows: Array<{ title: string; type: MedicalRecordType; date: string | null }>; total: number };
  today: string;
};

export type DoctorRecordReads = {
  patients: Pick<PatientsService, "summarySource">;
  prescriptions: Pick<PrescriptionsRepository, "list">;
  reports: Pick<MedicalRecordsRepository, "listReadyForDoctor">;
};

/* 404 PATIENT_NOT_FOUND unless this doctor cares for the patient; nothing else is read then. */
export async function readDoctorRecord(reads: DoctorRecordReads, caller: Caller, patientId: string): Promise<DoctorRecord> {
  const { record, visits, today, care } = await reads.patients.summarySource(caller, patientId);
  const [prescriptions, reports] = await Promise.all([
    reads.prescriptions.list({ scope: { kind: "doctor", profileId: caller.userId }, patientId: record.id, limit: PRESCRIPTIONS_SHOWN, offset: 0 }),
    reads.reports.listReadyForDoctor(record.id, care, REPORTS_SHOWN),
  ]);
  return {
    patientId: record.id,
    personal: { fullName: record.fullName, phone: record.phone, email: record.email },
    dateOfBirth: record.dateOfBirth,
    gender: record.gender,
    medicalNotes: record.medicalNotes?.trim() || null,
    visits: visits.map((v) => ({ date: v.date, startTime: v.startTime.slice(0, 5), status: v.status, reason: v.reason })),
    prescriptions: { rows: prescriptions.rows.map((p) => ({ date: p.visit.date, medicines: p.medicines })), total: prescriptions.total },
    reports: { rows: reports.rows.map((r) => ({ title: r.title, type: r.recordType, date: r.recordDate })), total: reports.total },
    today,
  };
}

/* ---- What the server says itself ------------------------------------------------------------------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function shortDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1] ?? ""} ${y}`;
}

const STATUS_WORDS: Record<AppointmentStatus, string> = {
  scheduled: "scheduled", completed: "completed", cancelled: "cancelled", no_show: "no-show", rescheduled: "moved to another time", in_consultation: "in consultation",
};
const REPORT_WORDS: Record<MedicalRecordType, string> = {
  blood_test: "blood test", imaging: "imaging", outside_prescription: "prescription from elsewhere", discharge_summary: "discharge summary", other: "other document",
};

export const fromRecord = (text: string): SummaryItem => ({ text, sources: [], origin: "record" });

export const visitText = (v: RecordVisit, today: string): string => {
  const what = `${v.reason ?? "no reason recorded"} (${STATUS_WORDS[v.status]})`;
  return v.status === "scheduled" && v.date >= today ? `Upcoming, ${shortDate(v.date)} ${v.startTime}: ${what}` : `${shortDate(v.date)}: ${what}`;
};
export const prescriptionText = (date: string, m: Medicine): string =>
  `${shortDate(date)}: ${[m.medicine, m.dose, m.frequency, m.duration, m.instructions].filter(Boolean).join(", ")}`;
export const reportText = (r: DoctorRecord["reports"]["rows"][number]): string =>
  `Uploaded ${REPORT_WORDS[r.type]}: ${r.title}${r.date ? ` (${shortDate(r.date)})` : ""}. The file wasn't read.`;

export function prescriptionItems({ prescriptions }: DoctorRecord): SummaryItem[] {
  if (prescriptions.total === 0) return [fromRecord("No prescriptions are saved from your visits. Other doctors' prescriptions aren't shown here.")];
  const items = prescriptions.rows.flatMap((p) => p.medicines.map((m) => fromRecord(prescriptionText(p.date, m))));
  const more = prescriptions.total - prescriptions.rows.length;
  if (more > 0) items.push(fromRecord(`${more} older prescription${more === 1 ? " isn't" : "s aren't"} listed here.`));
  return items;
}

export function reportItems({ reports }: DoctorRecord): SummaryItem[] {
  const items = reports.rows.map((r) => fromRecord(reportText(r)));
  const more = reports.total - reports.rows.length;
  if (more > 0) items.push(fromRecord(`${more} older uploaded document${more === 1 ? " isn't" : "s aren't"} listed here.`));
  return items;
}

export function consultationItems({ visits, today }: DoctorRecord): SummaryItem[] {
  const items = visits.slice(0, CONSULTATIONS_SHOWN).map((v) => fromRecord(visitText(v, today)));
  if (visits.length > CONSULTATIONS_SHOWN) items.push(fromRecord("Older visits aren't listed here."));
  return items;
}

/* What is missing or still open, from dates, statuses and counts only. "Not recorded" never means "doesn't have". */
export function gapItems(record: DoctorRecord): SummaryItem[] {
  const { visits, today } = record;
  const gaps: string[] = [];
  if (!record.medicalNotes) gaps.push("No medical notes are recorded for this patient.");
  if (visits.length === 0) gaps.push("You have no visits with this patient on record.");
  gaps.push("AgentDesk has no separate fields for allergies, diagnoses or test results. If they aren't in the medical notes, ask the patient.");
  const live = visits.filter((v) => v.status !== "cancelled" && v.status !== "rescheduled");
  for (const v of live) if (v.status === "scheduled" && v.date < today) gaps.push(`The visit on ${shortDate(v.date)} is over but still marked as scheduled.`);
  const latest = live[0]; // newest first
  if (latest?.status === "no_show") gaps.push(`The patient didn't come on ${shortDate(latest.date)} and has no later visit with you.`);
  return gaps.map(fromRecord);
}
