/* Plan 70d: an in-memory ClinicReader for the assistant's unit tests. Records every call (method names
only) and can be told to fail. Dates are relative to a fixed clinic today. */
import { isPastVisit, type AppointmentRow, type ClinicReader, type DoctorRow, type PatientRow } from "../../src/modules/ai/tools/clinic";

export const READER_TODAY = "2026-11-26"; // Thursday
export const TOMORROW = "2026-11-27";

export const IDS = {
  asha: "1a000000-0000-4000-8000-000000000001",
  ashok: "1a000000-0000-4000-8000-000000000002",
  bina: "1b000000-0000-4000-8000-000000000003",
  rao: "2a000000-0000-4000-8000-000000000001",
  kumar: "2b000000-0000-4000-8000-000000000002",
  sen: "2c000000-0000-4000-8000-000000000003",
  ashaRao: "3a000000-0000-4000-8000-000000000001",
  binaKumar: "3b000000-0000-4000-8000-000000000002",
  ashaPast: "3c000000-0000-4000-8000-000000000003",
} as const;

export const PHONE = "+919800000001";

export class FakeClinicReader implements ClinicReader {
  calls: string[] = [];
  failing = new Set<string>();
  patientRows: PatientRow[] = [
    { id: IDS.asha, fullName: "Asha Verma", dateOfBirth: "1990-04-12" },
    { id: IDS.ashok, fullName: "Ashok Mehta", dateOfBirth: null },
    { id: IDS.bina, fullName: "Bina Shah", dateOfBirth: "1985-01-30" },
  ];
  doctorRows: DoctorRow[] = [
    { id: IDS.rao, fullName: "Anita Rao", specialization: "Cardiology", isActive: true },
    { id: IDS.kumar, fullName: "Bharat Kumar", specialization: "Dermatology", isActive: true },
    { id: IDS.sen, fullName: "Chitra Sen", specialization: "ENT", isActive: false },
  ];
  appointmentRows: AppointmentRow[] = [
    { id: IDS.ashaRao, date: TOMORROW, startTime: "10:00", status: "scheduled", doctorId: IDS.rao, doctorName: "Anita Rao", patientId: IDS.asha, patientName: "Asha Verma", rescheduledFrom: null },
    { id: IDS.binaKumar, date: TOMORROW, startTime: "09:00", status: "scheduled", doctorId: IDS.kumar, doctorName: "Bharat Kumar", patientId: IDS.bina, patientName: "Bina Shah", rescheduledFrom: null },
    { id: IDS.ashaPast, date: "2026-11-19", startTime: "09:00", status: "completed", doctorId: IDS.rao, doctorName: "Anita Rao", patientId: IDS.asha, patientName: "Asha Verma", rescheduledFrom: null },
  ];
  /* doctorId|date → free start times. Missing → the default day. */
  free = new Map<string, string[]>();
  defaultFree = ["09:00", "09:30", "10:30", "16:00"];

  private hit(name: string) {
    this.calls.push(name);
    if (this.failing.has(name)) throw new Error("database is down");
  }

  now() {
    return { date: READER_TODAY, minutes: 650 };
  }
  async searchPatients(query: string) {
    this.hit("searchPatients");
    const q = query.toLowerCase();
    return this.patientRows.filter((p) => p.fullName.toLowerCase().split(" ").some((w) => w.startsWith(q)) || p.fullName.toLowerCase().startsWith(q));
  }
  /* The patient who is signed in. */
  own: string | null = "Asha Verma";
  async ownName() {
    this.hit("ownName");
    return this.own;
  }
  /* More than can be compared, when set. */
  tooManyInHindi = false;
  async patientsInHindi() {
    this.hit("patientsInHindi");
    return this.tooManyInHindi ? null : this.patientRows.filter((p) => /[\u0900-\u097F]/.test(p.fullName));
  }
  async listDoctors() {
    this.hit("listDoctors");
    return this.doctorRows.filter((d) => d.isActive);
  }
  async freeSlots(doctorId: string, date: string) {
    this.hit("freeSlots");
    return [...(this.free.get(`${doctorId}|${date}`) ?? this.defaultFree)];
  }
  async listAppointments(filter: { patientId?: string; date?: string; upcomingOnly?: boolean; pastOnly?: boolean }) {
    this.hit("listAppointments");
    if (filter.pastOnly)
      return this.appointmentRows
        .filter((a) => (!filter.patientId || a.patientId === filter.patientId) && isPastVisit(a, this.now()))
        .sort((a, b) => `${b.date}${b.startTime}`.localeCompare(`${a.date}${a.startTime}`));
    return this.appointmentRows.filter(
      (a) =>
        (!filter.patientId || a.patientId === filter.patientId) &&
        (!filter.date || a.date === filter.date) &&
        (!filter.upcomingOnly || (a.status === "scheduled" && a.date >= READER_TODAY)),
    );
  }
  async daySummary(date: string) {
    this.hit("daySummary");
    const rows = this.appointmentRows.filter((a) => a.date === date);
    const byStatus: Record<string, number> = {};
    for (const a of rows) byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
    return { total: rows.length, byStatus };
  }
  async patients(ids: string[]) {
    this.hit("patients");
    return this.patientRows.filter((p) => ids.includes(p.id));
  }
  async doctors(ids: string[]) {
    this.hit("doctors");
    return this.doctorRows.filter((d) => ids.includes(d.id));
  }
  async appointments(ids: string[]) {
    this.hit("appointments");
    return this.appointmentRows.filter((a) => ids.includes(a.id));
  }
}
