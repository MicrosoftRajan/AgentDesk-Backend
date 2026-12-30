/* Plan 70d: the only way the assistant reads clinic records (docs/09 §8 stages 7–11).

A narrow, read-only port over the existing services, built per request for one verified caller, so
every service-level role and ownership check still applies (defence in depth on top of the tool
allow-list). It returns IDs, names, dates and statuses only: never phone numbers, emails, dates of
birth beyond what an age needs, addresses, notes or visit reasons. Nothing here writes. */
import { AppError } from "../../../common/http";
import type { AppointmentStatus, UserRole } from "../../../models/enums";
import type { AppointmentsService } from "../../appointments/appointments.service";
import type { AppointmentView } from "../../appointments/appointments.types";
import type { DoctorsService } from "../../doctors/doctors.service";
import type { PatientsService } from "../../patients/patients.service";
import { clinicNow } from "../../../utils/clinic-time";

export type PatientRow = { id: string; fullName: string; dateOfBirth: string | null };
export type DoctorRow = { id: string; fullName: string; specialization: string; isActive: boolean };
export type AppointmentRow = {
  id: string;
  date: string;
  startTime: string;
  status: AppointmentStatus;
  doctorId: string;
  doctorName: string;
  patientId: string | null;
  patientName: string | null;
  /* Plan 70g: the visit this one replaced (a reschedule writes a new row). Server only: never sent to the model. */
  rescheduledFrom: string | null;
};

export type ClinicReader = {
  /* The clinic's today in its own time zone, and minutes since midnight. */
  now(): { date: string; minutes: number };
  /* Front desk only. */
  searchPatients(query: string): Promise<PatientRow[]>;
  /* Plan 98: the caller's own full name, for a patient who writes it. Null when they have no patient record.
  Compared on the server, never shown to a model. */
  ownName(): Promise<string | null>;
  /* Front desk only (plan 94): patients stored in Hindi letters, which a search in Latin letters can't find.
  Null when there are more than MAX_HINDI_NAMES, so they weren't all compared. */
  patientsInHindi(): Promise<PatientRow[] | null>;
  /* Active doctors only. */
  listDoctors(): Promise<DoctorRow[]>;
  /* Free start times for one doctor and date (computeFreeSlots, the same rules as booking). */
  freeSlots(doctorId: string, date: string): Promise<string[]>;
  /* pastOnly (plan 103): visits that have started, newest first, without cancelled and moved ones. */
  listAppointments(filter: { patientId?: string; date?: string; upcomingOnly?: boolean; pastOnly?: boolean }): Promise<AppointmentRow[]>;
  /* Appointment counts by status for one date. */
  daySummary(date: string): Promise<{ total: number; byStatus: Partial<Record<AppointmentStatus, number>> }>;
  patients(ids: string[]): Promise<PatientRow[]>;
  doctors(ids: string[]): Promise<DoctorRow[]>;
  appointments(ids: string[]): Promise<AppointmentRow[]>;
};

export const MAX_ROWS = 10;
export const MAX_HINDI_NAMES = 500;
const DAY_SUMMARY_PAGE = 100;
/* More than is shown, because cancelled and moved visits are left out afterwards. */
const PAST_PAGE = 100;

/* Text from the database that reaches the model or a reply: no control characters, capped. */
export const cleanName = (text: string) => text.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80);

const toRow = (a: AppointmentView): AppointmentRow => ({
  id: a.id,
  date: a.date,
  startTime: a.startTime.slice(0, 5),
  status: a.status,
  doctorId: a.doctor.id,
  doctorName: cleanName(a.doctor.fullName),
  patientId: a.patient?.id ?? null,
  patientName: a.patient ? cleanName(a.patient.fullName) : null,
  rescheduledFrom: a.rescheduledFrom ?? null,
});

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const isPastVisit = (a: Pick<AppointmentRow, "date" | "startTime" | "status">, now: { date: string; minutes: number }): boolean =>
  a.status !== "cancelled" && a.status !== "rescheduled" && (a.date < now.date || (a.date === now.date && minutesOf(a.startTime) <= now.minutes));

/* Lookups by ID that may legitimately miss (deleted, or not visible to this caller) drop the row. */
async function each<T>(ids: string[], read: (id: string) => Promise<T>): Promise<T[]> {
  const rows = await Promise.all([...new Set(ids)].map((id) => read(id).then((row) => row, () => null)));
  return rows.filter((row): row is Awaited<T> => row !== null);
}

export function createServiceClinicReader(deps: {
  caller: { userId: string; role: UserRole };
  patients: PatientsService;
  doctors: DoctorsService;
  appointments: AppointmentsService;
  clock: () => Date;
  timeZone: string;
}): ClinicReader {
  const { caller } = deps;
  const now = () => clinicNow(deps.clock(), deps.timeZone);

  return {
    now,

    async searchPatients(query) {
      /* The tool list keeps patients away from this. The service has no caller of its own, so check here too. */
      if (caller.role !== "admin" && caller.role !== "receptionist") throw new AppError(403, "AUTH_INSUFFICIENT_ROLE", "You don't have access to this");
      const { patients } = await deps.patients.search({ q: query, page: 1, pageSize: MAX_ROWS, sort: "name", order: "asc" });
      return patients.map((p) => ({ id: p.id, fullName: cleanName(p.fullName), dateOfBirth: p.dateOfBirth }));
    },

    async ownName() {
      if (caller.role !== "patient") return null;
      try {
        return cleanName((await deps.patients.getOwn(caller)).fullName);
      } catch (error) {
        if (error instanceof AppError && error.status === 404) return null;
        throw error;
      }
    },

    async patientsInHindi() {
      const rows = await deps.patients.withHindiName(caller, MAX_HINDI_NAMES + 1);
      return rows.length > MAX_HINDI_NAMES ? null : rows.map((p) => ({ id: p.id, fullName: cleanName(p.fullName), dateOfBirth: p.dateOfBirth }));
    },

    async listDoctors() {
      const { doctors } = await deps.doctors.list({ page: 1, pageSize: 100, sort: "name", order: "asc" });
      return doctors
        .filter((d) => d.isActive)
        .map((d) => ({ id: d.id, fullName: cleanName(d.fullName), specialization: cleanName(d.specialization), isActive: d.isActive }));
    },

    async freeSlots(doctorId, date) {
      const { slots } = await deps.doctors.availability(doctorId, date, caller.role);
      return slots.map((s) => s.startTime.slice(0, 5));
    },

    async listAppointments(filter) {
      const today = now().date;
      if (filter.pastOnly) {
        const { appointments } = await deps.appointments.list(caller, { page: 1, pageSize: PAST_PAGE, order: "desc", patientId: filter.patientId, to: today });
        return appointments.map(toRow).filter((a) => isPastVisit(a, now())).slice(0, MAX_ROWS);
      }
      const { appointments } = await deps.appointments.list(caller, {
        page: 1,
        pageSize: MAX_ROWS,
        order: "asc",
        patientId: filter.patientId,
        ...(filter.date ? { from: filter.date, to: filter.date } : {}),
        ...(filter.upcomingOnly ? { from: filter.date && filter.date > today ? filter.date : today, status: "scheduled" as const } : {}),
      });
      return appointments.map(toRow);
    },

    async daySummary(date) {
      const { appointments, pagination } = await deps.appointments.list(caller, {
        page: 1,
        pageSize: DAY_SUMMARY_PAGE,
        order: "asc",
        from: date,
        to: date,
      });
      const byStatus: Partial<Record<AppointmentStatus, number>> = {};
      for (const a of appointments) byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
      return { total: pagination.total, byStatus };
    },

    patients: (ids) =>
      each(ids, async (id) => {
        const p = await deps.patients.get(caller, id);
        return { id: p.id, fullName: cleanName(p.fullName), dateOfBirth: p.dateOfBirth };
      }),

    doctors: (ids) =>
      each(ids, async (id) => {
        const d = await deps.doctors.get(id, caller.role);
        return { id: d.id, fullName: cleanName(d.fullName), specialization: cleanName(d.specialization), isActive: d.isActive };
      }),

    appointments: (ids) => each(ids, async (id) => toRow(await deps.appointments.get(caller, id))),
  };
}
