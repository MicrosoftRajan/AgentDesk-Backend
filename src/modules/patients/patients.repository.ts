import { and, asc, count, desc, eq, exists, gte, ilike, inArray, like, lte, or, sql, type SQL } from "drizzle-orm";
import { uniqueViolation } from "../../common/db-errors";
import type { Database } from "../../config/database";
import { appointments, doctors, patients, profiles } from "../../models";
import type { AppointmentStatus, Gender } from "../../models/enums";
import type { PatientAppointmentView, PatientRecord, PatientSummary } from "./patients.types";
import type { PatientSort } from "./patients.validation";

/* Appointment statuses that make a doctor "related" to a patient. `cancelled` never does.
`rescheduled` rows are superseded; the replacement appointment carries the relationship. */
export const CARE_STATUSES = ["scheduled", "in_consultation", "completed", "no_show"] as const satisfies readonly AppointmentStatus[];

/* A doctor's access window: the caller's own profile ID (from the token) and the earliest
appointment date that still counts. Upcoming appointments always count. */
export type CareScope = { doctorProfileId: string; since: string };

export type Demographics = {
  fullName: string;
  phone: string;
  dateOfBirth: string;
  gender: Gender;
  email: string | null;
  address: string | null;
};
export type DemographicPatch = Partial<Demographics>;

/* profileId is set by the service: the caller's own ID for patient self-registration,
null for a walk-in. It never comes from the request body. */
export type NewPatientInput = Demographics & { profileId: string | null };

export type SearchFilter = { q?: string; sort: PatientSort; order: "asc" | "desc"; limit: number; offset: number };

export type AppointmentFilter = {
  patientId: string;
  /* When set, only this doctor's appointments are returned. */
  doctorProfileId?: string;
  status?: AppointmentStatus;
  from?: string;
  to?: string;
  order: "asc" | "desc";
  limit: number;
  offset: number;
};

export class DuplicatePatientError extends Error {
  constructor() {
    super("Patient record already exists for this login");
    this.name = "DuplicatePatientError";
  }
}

export interface PatientsRepository {
  findById(id: string): Promise<PatientRecord | undefined>;
  /* The record linked to a login (patients.profile_id). */
  findByProfile(profileId: string): Promise<PatientRecord | undefined>;
  /* Only if the doctor has a qualifying appointment with the patient inside the care window. */
  findByIdForDoctor(id: string, care: CareScope): Promise<PatientRecord | undefined>;
  /* Throws DuplicatePatientError if the login already has a record. */
  create(input: NewPatientInput): Promise<PatientRecord>;
  updateById(id: string, patch: DemographicPatch): Promise<PatientRecord | undefined>;
  updateByProfile(profileId: string, patch: DemographicPatch): Promise<PatientRecord | undefined>;
  /* Updates medical notes only, and only inside the same care check as findByIdForDoctor. */
  updateNotesForDoctor(id: string, care: CareScope, medicalNotes: string | null): Promise<PatientRecord | undefined>;
  search(filter: SearchFilter): Promise<{ rows: PatientSummary[]; total: number }>;
  /* Patients whose stored name has Hindi letters (plan 94). Only for comparing a name across alphabets. */
  withHindiName(limit: number): Promise<PatientSummary[]>;
  listAppointments(filter: AppointmentFilter): Promise<{ rows: PatientAppointmentView[]; total: number }>;
}

/* The only columns an update may touch. Anything else in the patch object is dropped, even if a
caller bypassed validation. */
const DEMOGRAPHIC_FIELDS = ["fullName", "phone", "dateOfBirth", "gender", "email", "address"] as const;

export function pickDemographics(patch: DemographicPatch): DemographicPatch {
  const values: Record<string, unknown> = {};
  for (const field of DEMOGRAPHIC_FIELDS) {
    if (patch[field] !== undefined) values[field] = patch[field];
  }
  return values as DemographicPatch;
}

type Db = Database["db"];

const patientColumns = {
  id: patients.id,
  fullName: patients.fullName,
  phone: patients.phone,
  email: patients.email,
  dateOfBirth: patients.dateOfBirth,
  gender: patients.gender,
  address: patients.address,
  hasLogin: sql<boolean>`${patients.profileId} is not null`.mapWith(Boolean),
  medicalNotes: patients.medicalNotes,
  createdAt: patients.createdAt,
  updatedAt: patients.updatedAt,
};

const SORT_COLUMNS = { name: patients.fullName, createdAt: patients.createdAt } as const;

/* LIKE wildcards in user input are matched literally (Postgres' default escape is backslash). */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

export function createDrizzlePatientsRepository(db: Db): PatientsRepository {
  /* Correlated EXISTS on patients.id, so the care check is part of the same statement. */
  const hasCare = (care: CareScope) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(appointments)
        .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
        .where(
          and(
            eq(appointments.patientId, patients.id),
            eq(doctors.profileId, care.doctorProfileId),
            inArray(appointments.status, [...CARE_STATUSES]),
            gte(appointments.appointmentDate, care.since),
          ),
        ),
    );

  const findOne = async (where: SQL | undefined) => {
    const [row] = await db.select(patientColumns).from(patients).where(where).limit(1);
    return row;
  };

  const updateWhere = async (where: SQL | undefined, values: Record<string, unknown>) => {
    if (Object.keys(values).length === 0) return findOne(where);
    const [row] = await db.update(patients).set(values).where(where).returning(patientColumns);
    return row;
  };

  return {
    findById: (id) => findOne(eq(patients.id, id)),

    findByProfile: (profileId) => findOne(eq(patients.profileId, profileId)),

    findByIdForDoctor: (id, care) => findOne(and(eq(patients.id, id), hasCare(care))),

    async create(input) {
      try {
        const [row] = await db
          .insert(patients)
          .values({ ...pickDemographics(input), profileId: input.profileId } as typeof patients.$inferInsert)
          .returning(patientColumns);
        return row!;
      } catch (error) {
        if (uniqueViolation(error) === "patients_profile_id_unique") throw new DuplicatePatientError();
        throw error;
      }
    },

    updateById: (id, patch) => updateWhere(eq(patients.id, id), pickDemographics(patch)),

    updateByProfile: (profileId, patch) => updateWhere(eq(patients.profileId, profileId), pickDemographics(patch)),

    updateNotesForDoctor: (id, care, medicalNotes) =>
      updateWhere(and(eq(patients.id, id), hasCare(care)), { medicalNotes }),

    async search(filter) {
      let where: SQL | undefined;
      if (filter.q) {
        const term = escapeLike(filter.q);
        where = or(ilike(patients.fullName, `%${term}%`), like(patients.phone, `${term}%`));
      }
      const direction = filter.order === "desc" ? desc : asc;
      const [rows, totals] = await Promise.all([
        db
          .select({ id: patients.id, fullName: patients.fullName, phone: patients.phone, dateOfBirth: patients.dateOfBirth })
          .from(patients)
          .where(where)
          .orderBy(direction(SORT_COLUMNS[filter.sort]), asc(patients.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db.select({ total: count() }).from(patients).where(where),
      ]);
      return { rows, total: totals[0]?.total ?? 0 };
    },

    withHindiName: (limit) =>
      db
        .select({ id: patients.id, fullName: patients.fullName, phone: patients.phone, dateOfBirth: patients.dateOfBirth })
        .from(patients)
        .where(sql`${patients.fullName} ~ '[\u0900-\u097F]'`)
        .orderBy(asc(patients.id))
        .limit(limit),

    async listAppointments(filter) {
      const conditions: SQL[] = [eq(appointments.patientId, filter.patientId)];
      if (filter.doctorProfileId) conditions.push(eq(doctors.profileId, filter.doctorProfileId));
      if (filter.status) conditions.push(eq(appointments.status, filter.status));
      if (filter.from) conditions.push(gte(appointments.appointmentDate, filter.from));
      if (filter.to) conditions.push(lte(appointments.appointmentDate, filter.to));
      const where = and(...conditions);
      const direction = filter.order === "asc" ? asc : desc;

      const [rows, totals] = await Promise.all([
        db
          .select({
            id: appointments.id,
            date: appointments.appointmentDate,
            startTime: appointments.startTime,
            endTime: appointments.endTime,
            status: appointments.status,
            reason: appointments.reason,
            doctorId: doctors.id,
            doctorName: profiles.fullName,
            specialization: doctors.specialization,
          })
          .from(appointments)
          .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
          .innerJoin(profiles, eq(profiles.id, doctors.profileId))
          .where(where)
          .orderBy(direction(appointments.appointmentDate), direction(appointments.startTime), asc(appointments.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: count() })
          .from(appointments)
          .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
          .where(where),
      ]);

      return {
        rows: rows.map(({ doctorId, doctorName, specialization, startTime, endTime, ...rest }) => ({
          ...rest,
          startTime: startTime.slice(0, 5),
          endTime: endTime.slice(0, 5),
          doctor: { id: doctorId, fullName: doctorName, specialization },
        })),
        total: totals[0]?.total ?? 0,
      };
    },
  };
}
