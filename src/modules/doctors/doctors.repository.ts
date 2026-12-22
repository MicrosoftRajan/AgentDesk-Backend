import { and, asc, count, desc, eq, gte, lte, ne, notInArray, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../config/database";
import { appointmentChangeRequests, appointments, doctorAvailable, doctors, doctorSchedules, doctorUnavailability, profiles } from "../../models";
import type { DoctorView } from "./doctors.types";
import type { DoctorSort } from "./doctors.validation";

export type ListDoctorsFilter = {
  specialization?: string;
  sort: DoctorSort;
  order: "asc" | "desc";
  limit: number;
  offset: number;
};

export type DoctorPatch = Partial<{
  specialization: string;
  qualification: string;
  experienceYears: number;
  consultationFee: number;
  isActive: boolean;
}>;

export type ScheduleRow = { dayOfWeek: number; startTime: string; endTime: string; slotDurationMinutes: number };
export type BookedRow = { startTime: string; endTime: string };
export type DatedBookedRow = BookedRow & { date: string };
export type DayOffRange = { startDate: string; endDate: string };
/* Plan 55b. What a slot check may leave out of "booked": the change request whose own hold is being
used (accept), or the appointment that is moving (a same-doctor proposal). */
export type BookedQueryOptions = { ignoreRequestId?: string; ignoreAppointmentId?: string };

export interface DoctorsRepository {
  /* Active doctors only. */
  listDoctors(filter: ListDoctorsFilter): Promise<{ rows: DoctorView[]; total: number }>;
  /* Includes inactive doctors; the service decides who may see them. */
  findDoctor(id: string): Promise<DoctorView | undefined>;
  /* The doctor row linked to a login (profiles.id = users' id), active or not. Used only by /doctors/me. */
  findDoctorByProfile(profileId: string): Promise<DoctorView | undefined>;
  /* Active weekly-hours blocks, optionally for one weekday. */
  listSchedules(doctorId: string, dayOfWeek?: number): Promise<ScheduleRow[]>;
  isOnDayOff(doctorId: string, date: string): Promise<boolean>;
  /* Times that are taken on that date: appointments that still hold their time, plus slots held by a
  change-request proposal awaiting the patient (plan 55b). */
  listBooked(doctorId: string, date: string, options?: BookedQueryOptions): Promise<BookedRow[]>;
  /* Day-off ranges that overlap [from, to]. Used by the month view (one query per month, not per day). */
  listDaysOffInRange(doctorId: string, from: string, to: string): Promise<DayOffRange[]>;
  /* The same taken times (appointments and held proposals) between from and to, inclusive. */
  listBookedInRange(doctorId: string, from: string, to: string): Promise<DatedBookedRow[]>;
  updateDoctor(id: string, patch: DoctorPatch): Promise<DoctorView | undefined>;
}

/* Statuses that free the slot again. Mirrors the partial unique index unique_active_doctor_slot. */
export const RELEASED_STATUSES = ["cancelled", "rescheduled"] as const;

/* Plan 55b. A proposal holds its slot exactly while it waits for the patient. Mirrors the partial
unique index change_request_slot_hold. */
export const HOLDING_STATUS = "awaiting_patient_confirmation" as const;

type Db = Database["db"];

/* Anything that can run a SELECT: the pool-backed db, or a transaction handle from
db.transaction(). The appointment writer runs these same queries inside its transaction. */
export type SlotReader = Pick<Db, "select">;

/* The three reads the free-slot calculation needs. Shared by the availability route and the
appointment writer, so both see a doctor's day the same way. */
export function createSlotQueries(db: SlotReader): Pick<DoctorsRepository, "listSchedules" | "isOnDayOff" | "listBooked"> {
  return {
    async listSchedules(doctorId, dayOfWeek) {
      const conditions = [eq(doctorSchedules.doctorId, doctorId), eq(doctorSchedules.isActive, true)];
      if (dayOfWeek !== undefined) conditions.push(eq(doctorSchedules.dayOfWeek, dayOfWeek));
      return db
        .select({
          dayOfWeek: doctorSchedules.dayOfWeek,
          startTime: doctorSchedules.startTime,
          endTime: doctorSchedules.endTime,
          slotDurationMinutes: doctorSchedules.slotDurationMinutes,
        })
        .from(doctorSchedules)
        .where(and(...conditions))
        .orderBy(asc(doctorSchedules.dayOfWeek), asc(doctorSchedules.startTime));
    },

    async isOnDayOff(doctorId, date) {
      const [row] = await db
        .select({ id: doctorUnavailability.id })
        .from(doctorUnavailability)
        .where(
          and(
            eq(doctorUnavailability.doctorId, doctorId),
            lte(doctorUnavailability.startDate, date),
            gte(doctorUnavailability.endDate, date),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    /* Appointments plus held proposals, in one statement (UNION ALL). Every free-time reader goes
    through here or listBookedInRange: the availability route, the month view and the writer. */
    async listBooked(doctorId, date, options = {}) {
      const booked = db
        .select({ startTime: appointments.startTime, endTime: appointments.endTime })
        .from(appointments)
        .where(
          and(
            eq(appointments.doctorId, doctorId),
            eq(appointments.appointmentDate, date),
            notInArray(appointments.status, [...RELEASED_STATUSES]),
            options.ignoreAppointmentId ? ne(appointments.id, options.ignoreAppointmentId) : undefined,
          ),
        );
      const held = db
        .select({ startTime: sql<string>`${appointmentChangeRequests.proposedStartTime}`, endTime: sql<string>`${appointmentChangeRequests.proposedEndTime}` })
        .from(appointmentChangeRequests)
        .where(
          and(
            eq(appointmentChangeRequests.proposedDoctorId, doctorId),
            eq(appointmentChangeRequests.proposedDate, date),
            eq(appointmentChangeRequests.status, HOLDING_STATUS),
            options.ignoreRequestId ? ne(appointmentChangeRequests.id, options.ignoreRequestId) : undefined,
          ),
        );
      return booked.unionAll(held);
    },
  };
}

const doctorColumns = {
  id: doctors.id,
  fullName: profiles.fullName,
  specialization: doctors.specialization,
  qualification: doctors.qualification,
  experienceYears: doctors.experienceYears,
  consultationFee: doctors.consultationFee,
  isActive: doctorAvailable,
  avatarUrl: profiles.avatarUrl,
};

/* Fixed map from the allowed sort names to columns. */
const SORT_COLUMNS = {
  name: profiles.fullName,
  fee: doctors.consultationFee,
  experience: doctors.experienceYears,
} as const;

type DoctorRow = Omit<DoctorView, "consultationFee"> & { consultationFee: string };
const toView = (row: DoctorRow): DoctorView => ({ ...row, consultationFee: Number(row.consultationFee) });

export function createDrizzleDoctorsRepository(db: Db): DoctorsRepository {
  const findDoctor = async (id: string): Promise<DoctorView | undefined> => {
    const [row] = await db
      .select(doctorColumns)
      .from(doctors)
      .innerJoin(profiles, eq(profiles.id, doctors.profileId))
      .where(eq(doctors.id, id))
      .limit(1);
    return row ? toView(row) : undefined;
  };

  return {
    findDoctor,

    async findDoctorByProfile(profileId) {
      const [row] = await db
        .select(doctorColumns)
        .from(doctors)
        .innerJoin(profiles, eq(profiles.id, doctors.profileId))
        .where(eq(doctors.profileId, profileId))
        .limit(1);
      return row ? toView(row) : undefined;
    },

    async listDoctors(filter) {
      const conditions: SQL[] = [doctorAvailable];
      if (filter.specialization) {
        conditions.push(sql`lower(${doctors.specialization}) = lower(${filter.specialization})`);
      }
      const where = and(...conditions);
      const direction = filter.order === "desc" ? desc : asc;

      const [rows, totals] = await Promise.all([
        db
          .select(doctorColumns)
          .from(doctors)
          .innerJoin(profiles, eq(profiles.id, doctors.profileId))
          .where(where)
          .orderBy(direction(SORT_COLUMNS[filter.sort]), asc(doctors.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db.select({ total: count() }).from(doctors).where(where),
      ]);
      return { rows: rows.map(toView), total: totals[0]?.total ?? 0 };
    },

    ...createSlotQueries(db),

    async listDaysOffInRange(doctorId, from, to) {
      return db
        .select({ startDate: doctorUnavailability.startDate, endDate: doctorUnavailability.endDate })
        .from(doctorUnavailability)
        .where(
          and(
            eq(doctorUnavailability.doctorId, doctorId),
            lte(doctorUnavailability.startDate, to),
            gte(doctorUnavailability.endDate, from),
          ),
        );
    },

    async listBookedInRange(doctorId, from, to) {
      const booked = db
        .select({ date: appointments.appointmentDate, startTime: appointments.startTime, endTime: appointments.endTime })
        .from(appointments)
        .where(
          and(
            eq(appointments.doctorId, doctorId),
            gte(appointments.appointmentDate, from),
            lte(appointments.appointmentDate, to),
            notInArray(appointments.status, [...RELEASED_STATUSES]),
          ),
        );
      const held = db
        .select({
          date: sql<string>`${appointmentChangeRequests.proposedDate}`,
          startTime: sql<string>`${appointmentChangeRequests.proposedStartTime}`,
          endTime: sql<string>`${appointmentChangeRequests.proposedEndTime}`,
        })
        .from(appointmentChangeRequests)
        .where(
          and(
            eq(appointmentChangeRequests.proposedDoctorId, doctorId),
            gte(appointmentChangeRequests.proposedDate, from),
            lte(appointmentChangeRequests.proposedDate, to),
            eq(appointmentChangeRequests.status, HOLDING_STATUS),
          ),
        );
      return booked.unionAll(held);
    },

    async updateDoctor(id, patch) {
      const { consultationFee, ...rest } = patch;
      const values = {
        ...rest,
        ...(consultationFee === undefined ? {} : { consultationFee: consultationFee.toFixed(2) }),
      };
      const [updated] = await db.update(doctors).set(values).where(eq(doctors.id, id)).returning({ id: doctors.id });
      return updated ? findDoctor(updated.id) : undefined;
    },
  };
}
