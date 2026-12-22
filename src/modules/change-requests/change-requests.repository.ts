/* Plan 55b. Data access for appointment change requests.

ChangeRequestsTx: the steps that run inside the appointment writer's transaction (the same Drizzle `tx`
as the appointment rows, history and notifications), so a step commits whole or not at all.
ChangeRequestsRepository: reads outside a transaction, for lists and details. */
import { and, asc, count, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { uniqueViolation } from "../../common/db-errors";
import type { Database } from "../../config/database";
import { appointmentChangeRequests, appointments, changeRequestEvents, doctorAvailable, doctors, patients, profiles, users } from "../../models";
import type { AppointmentChangeRequest } from "../../models/appointment-change-requests";
import type { ChangeRequestKind, ChangeRequestStatus, UserRole } from "../../models/enums";

type Db = Database["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/* Anything that can run statements: the pool-backed db or a transaction handle. */
type Runner = Pick<Db, "select" | "insert" | "update">;

const hhmm = (time: string | null) => (time === null ? null : time.slice(0, 5));

export type Proposal = {
  doctorId: string;
  date: string;
  startTime: string;
  endTime: string;
  proposedBy: string;
  proposedAt: string;
};

/* One request as stored. Times are "HH:MM". */
export type ChangeRequestRow = {
  id: string;
  appointmentId: string;
  /* The visit's doctor when the request was made. */
  doctorId: string;
  requestedBy: string;
  kind: ChangeRequestKind;
  isEmergency: boolean;
  reason: string;
  suggestedDate: string | null;
  suggestedStartTime: string | null;
  status: ChangeRequestStatus;
  reviewerId: string | null;
  reviewStartedAt: Date | null;
  proposal: Proposal | null;
  patientResponseBy: string | null;
  patientResponseAt: Date | null;
  confirmationMethod: "in_app" | "phone" | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  resultAppointmentId: string | null;
  createdAt: Date;
};

export type NewChangeRequest = {
  appointmentId: string;
  doctorId: string;
  requestedBy: string;
  kind: ChangeRequestKind;
  isEmergency: boolean;
  reason: string;
  suggestedDate: string | null;
  suggestedStartTime: string | null;
};

/* The columns a transition may set. `proposal: null` clears all six proposal columns (releases the
hold); a Proposal sets them. Leaving a key out keeps the stored value. */
export type ChangeRequestPatch = Partial<{
  status: ChangeRequestStatus;
  reviewerId: string | null;
  reviewStartedAt: Date | null;
  proposal: Proposal | null;
  patientResponseBy: string;
  patientResponseAt: Date;
  confirmationMethod: "in_app" | "phone";
  decidedBy: string;
  decidedAt: Date;
  decisionNote: string | null;
  resultAppointmentId: string;
}>;

/* One audit row. details: IDs, dates, times and the method only; never names or the doctor's reason. */
export type NewChangeRequestEvent = {
  changeRequestId: string;
  actorId: string;
  actorRole: UserRole;
  fromStatus: ChangeRequestStatus | null;
  toStatus: ChangeRequestStatus;
  note: string | null;
  details: Record<string, unknown> | null;
};

export type DoctorCard = { id: string; profileId: string; isActive: boolean; fullName: string; specialization: string };

/* The insert hit one_open_change_request: this visit already has an open request. */
export class ChangeRequestExistsError extends Error {
  constructor() {
    super("Visit already has an open change request");
    this.name = "ChangeRequestExistsError";
  }
}

/* The update hit change_request_slot_hold: another proposal already holds that slot. */
export class SlotHeldError extends Error {
  constructor() {
    super("Slot already held by another proposal");
    this.name = "SlotHeldError";
  }
}

/* Steps that run inside the writer's transaction. */
export interface ChangeRequestsTx {
  /* The request without locking, to learn which days to lock. */
  peekRequest(id: string): Promise<ChangeRequestRow | undefined>;
  /* The same row, locked (SELECT … FOR UPDATE) until commit. */
  findRequestForUpdate(id: string): Promise<ChangeRequestRow | undefined>;
  /* Open requests on one appointment (at most one, by one_open_change_request), locked. */
  findOpenRequestsForUpdate(appointmentId: string): Promise<ChangeRequestRow[]>;
  /* Throws ChangeRequestExistsError on one_open_change_request. */
  insertRequest(row: NewChangeRequest): Promise<ChangeRequestRow>;
  /* Throws SlotHeldError on change_request_slot_hold. */
  updateRequest(id: string, patch: ChangeRequestPatch): Promise<ChangeRequestRow>;
  insertEvent(event: NewChangeRequestEvent): Promise<void>;
  /* profiles.id of every admin (notification recipients). */
  listAdminProfileIds(): Promise<string[]>;
  findDoctorCard(id: string): Promise<DoctorCard | undefined>;
}

const requestColumns = {
  id: appointmentChangeRequests.id,
  appointmentId: appointmentChangeRequests.appointmentId,
  doctorId: appointmentChangeRequests.doctorId,
  requestedBy: appointmentChangeRequests.requestedBy,
  kind: appointmentChangeRequests.kind,
  isEmergency: appointmentChangeRequests.isEmergency,
  reason: appointmentChangeRequests.reason,
  suggestedDate: appointmentChangeRequests.suggestedDate,
  suggestedStartTime: appointmentChangeRequests.suggestedStartTime,
  status: appointmentChangeRequests.status,
  reviewerId: appointmentChangeRequests.reviewerId,
  reviewStartedAt: appointmentChangeRequests.reviewStartedAt,
  proposedDoctorId: appointmentChangeRequests.proposedDoctorId,
  proposedDate: appointmentChangeRequests.proposedDate,
  proposedStartTime: appointmentChangeRequests.proposedStartTime,
  proposedEndTime: appointmentChangeRequests.proposedEndTime,
  proposedBy: appointmentChangeRequests.proposedBy,
  proposedAt: appointmentChangeRequests.proposedAt,
  patientResponseBy: appointmentChangeRequests.patientResponseBy,
  patientResponseAt: appointmentChangeRequests.patientResponseAt,
  confirmationMethod: appointmentChangeRequests.confirmationMethod,
  decidedBy: appointmentChangeRequests.decidedBy,
  decidedAt: appointmentChangeRequests.decidedAt,
  decisionNote: appointmentChangeRequests.decisionNote,
  resultAppointmentId: appointmentChangeRequests.resultAppointmentId,
  createdAt: appointmentChangeRequests.createdAt,
};

type RawRequest = Pick<AppointmentChangeRequest, keyof typeof requestColumns>;

export function toRequest(row: RawRequest): ChangeRequestRow {
  const {
    proposedDoctorId,
    proposedDate,
    proposedStartTime,
    proposedEndTime,
    proposedBy,
    proposedAt,
    suggestedStartTime,
    confirmationMethod,
    ...rest
  } = row;
  return {
    ...rest,
    suggestedStartTime: hhmm(suggestedStartTime),
    confirmationMethod: confirmationMethod as ChangeRequestRow["confirmationMethod"],
    proposal:
      proposedDoctorId && proposedDate && proposedStartTime && proposedEndTime && proposedBy && proposedAt
        ? {
            doctorId: proposedDoctorId,
            date: proposedDate,
            startTime: hhmm(proposedStartTime)!,
            endTime: hhmm(proposedEndTime)!,
            proposedBy,
            proposedAt: proposedAt.toISOString(),
          }
        : null,
  };
}

function patchValues(patch: ChangeRequestPatch) {
  const { proposal, ...rest } = patch;
  const values: Record<string, unknown> = { ...rest, updatedAt: new Date() };
  if (proposal === null) {
    Object.assign(values, {
      proposedDoctorId: null,
      proposedDate: null,
      proposedStartTime: null,
      proposedEndTime: null,
      proposedBy: null,
      proposedAt: null,
    });
  } else if (proposal) {
    Object.assign(values, {
      proposedDoctorId: proposal.doctorId,
      proposedDate: proposal.date,
      proposedStartTime: proposal.startTime,
      proposedEndTime: proposal.endTime,
      proposedBy: proposal.proposedBy,
      proposedAt: new Date(proposal.proposedAt),
    });
  }
  return values;
}

const OPEN: ChangeRequestStatus[] = ["pending", "under_review", "awaiting_patient_confirmation"];

export function createChangeRequestsTx(tx: Tx | Runner): ChangeRequestsTx {
  const db = tx as Runner;
  return {
    async peekRequest(id) {
      const [row] = await db.select(requestColumns).from(appointmentChangeRequests).where(eq(appointmentChangeRequests.id, id)).limit(1);
      return row ? toRequest(row) : undefined;
    },

    async findRequestForUpdate(id) {
      const [row] = await db
        .select(requestColumns)
        .from(appointmentChangeRequests)
        .where(eq(appointmentChangeRequests.id, id))
        .limit(1)
        .for("update");
      return row ? toRequest(row) : undefined;
    },

    async findOpenRequestsForUpdate(appointmentId) {
      const rows = await db
        .select(requestColumns)
        .from(appointmentChangeRequests)
        .where(and(eq(appointmentChangeRequests.appointmentId, appointmentId), inArray(appointmentChangeRequests.status, OPEN)))
        .for("update");
      return rows.map(toRequest);
    },

    async insertRequest(row) {
      try {
        const [created] = await db
          .insert(appointmentChangeRequests)
          .values({ ...row, status: "pending" })
          .returning(requestColumns);
        return toRequest(created!);
      } catch (error) {
        if (uniqueViolation(error) === "one_open_change_request") throw new ChangeRequestExistsError();
        throw error;
      }
    },

    async updateRequest(id, patch) {
      try {
        const [updated] = await db
          .update(appointmentChangeRequests)
          .set(patchValues(patch))
          .where(eq(appointmentChangeRequests.id, id))
          .returning(requestColumns);
        return toRequest(updated!);
      } catch (error) {
        if (uniqueViolation(error) === "change_request_slot_hold") throw new SlotHeldError();
        throw error;
      }
    },

    async insertEvent(event) {
      await db.insert(changeRequestEvents).values({
        changeRequestId: event.changeRequestId,
        actorId: event.actorId,
        actorRole: event.actorRole,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        note: event.note,
        details: event.details,
      });
    },

    async listAdminProfileIds() {
      const rows = await db
        .select({ id: profiles.id })
        .from(profiles)
        .innerJoin(users, and(eq(users.id, profiles.id), isNull(users.disabledAt)))
        .where(eq(profiles.role, "admin"))
        .orderBy(asc(profiles.id));
      return rows.map((r) => r.id);
    },

    async findDoctorCard(id) {
      const [row] = await db
        .select({
          id: doctors.id,
          profileId: doctors.profileId,
          isActive: doctorAvailable,
          fullName: profiles.fullName,
          specialization: doctors.specialization,
        })
        .from(doctors)
        .innerJoin(profiles, eq(profiles.id, doctors.profileId))
        .where(eq(doctors.id, id))
        .limit(1);
      return row;
    },
  };
}

/* ---- Reads outside a transaction ---- */

export type ChangeRequestEventView = {
  actorRole: UserRole;
  fromStatus: string | null;
  toStatus: string;
  note: string | null;
  details: unknown;
  createdAt: string;
};

/* Everything the service needs to build a response. Profile IDs are for access checks only. */
export type ChangeRequestDetail = {
  request: ChangeRequestRow;
  appointment: { id: string; date: string; startTime: string; endTime: string; status: string };
  doctor: { id: string; fullName: string; specialization: string; profileId: string };
  patient: { id: string; fullName: string; dateOfBirth: string; profileId: string | null };
  proposedDoctor: { id: string; fullName: string; specialization: string } | null;
  events: ChangeRequestEventView[];
};

export type ChangeRequestListFilter = {
  /* Limit to one doctor's own requests (doctors.profile_id). */
  doctorProfileId?: string;
  status?: ChangeRequestStatus;
  emergency?: boolean;
  limit: number;
  offset: number;
};

export type ChangeRequestListItem = {
  id: string;
  status: ChangeRequestStatus;
  kind: ChangeRequestKind;
  isEmergency: boolean;
  createdAt: string;
  appointment: { id: string; date: string; startTime: string };
  doctor: { id: string; fullName: string };
  patientName: string;
  proposal: { doctorId: string; date: string; startTime: string; proposedAt: string } | null;
};

export type EligibleDoctor = { id: string; fullName: string; specialization: string };

export interface ChangeRequestsRepository {
  list(filter: ChangeRequestListFilter): Promise<{ rows: ChangeRequestListItem[]; total: number }>;
  findDetail(id: string): Promise<ChangeRequestDetail | undefined>;
  /* Active doctors with the same specialization, compared trimmed and case-insensitive. */
  listEligibleDoctors(specialization: string): Promise<EligibleDoctor[]>;
}

export function createDrizzleChangeRequestsRepository(db: Db): ChangeRequestsRepository {
  const tx = createChangeRequestsTx(db);

  return {
    async list(filter) {
      const conditions: SQL[] = [];
      if (filter.doctorProfileId) conditions.push(eq(doctors.profileId, filter.doctorProfileId));
      if (filter.status) conditions.push(eq(appointmentChangeRequests.status, filter.status));
      if (filter.emergency !== undefined) conditions.push(eq(appointmentChangeRequests.isEmergency, filter.emergency));
      const where = conditions.length ? and(...conditions) : undefined;
      const [rows, totals] = await Promise.all([
        db
          .select({
            id: appointmentChangeRequests.id,
            status: appointmentChangeRequests.status,
            kind: appointmentChangeRequests.kind,
            isEmergency: appointmentChangeRequests.isEmergency,
            createdAt: appointmentChangeRequests.createdAt,
            appointmentId: appointments.id,
            date: appointments.appointmentDate,
            startTime: appointments.startTime,
            doctorId: doctors.id,
            doctorName: profiles.fullName,
            patientName: patients.fullName,
            proposedDoctorId: appointmentChangeRequests.proposedDoctorId,
            proposedDate: appointmentChangeRequests.proposedDate,
            proposedStartTime: appointmentChangeRequests.proposedStartTime,
            proposedAt: appointmentChangeRequests.proposedAt,
          })
          .from(appointmentChangeRequests)
          .innerJoin(appointments, eq(appointments.id, appointmentChangeRequests.appointmentId))
          .innerJoin(doctors, eq(doctors.id, appointmentChangeRequests.doctorId))
          .innerJoin(profiles, eq(profiles.id, doctors.profileId))
          .innerJoin(patients, eq(patients.id, appointments.patientId))
          .where(where)
          /* Urgent open requests first, then newest. */
          .orderBy(
            desc(sql`(${appointmentChangeRequests.isEmergency} and ${appointmentChangeRequests.status} in ('pending','under_review','awaiting_patient_confirmation'))`),
            desc(appointmentChangeRequests.createdAt),
            asc(appointmentChangeRequests.id),
          )
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: count() })
          .from(appointmentChangeRequests)
          .innerJoin(doctors, eq(doctors.id, appointmentChangeRequests.doctorId))
          .where(where),
      ]);
      return {
        rows: rows.map((r) => ({
          id: r.id,
          status: r.status,
          kind: r.kind,
          isEmergency: r.isEmergency,
          createdAt: r.createdAt.toISOString(),
          appointment: { id: r.appointmentId, date: r.date, startTime: hhmm(r.startTime)! },
          doctor: { id: r.doctorId, fullName: r.doctorName },
          patientName: r.patientName,
          proposal:
            r.proposedDoctorId && r.proposedDate && r.proposedStartTime && r.proposedAt
              ? { doctorId: r.proposedDoctorId, date: r.proposedDate, startTime: hhmm(r.proposedStartTime)!, proposedAt: r.proposedAt.toISOString() }
              : null,
        })),
        total: totals[0]?.total ?? 0,
      };
    },

    async findDetail(id) {
      const request = await tx.peekRequest(id);
      if (!request) return undefined;
      const [row] = await db
        .select({
          appointmentId: appointments.id,
          date: appointments.appointmentDate,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          status: appointments.status,
          patientId: patients.id,
          patientName: patients.fullName,
          dateOfBirth: patients.dateOfBirth,
          patientProfileId: patients.profileId,
        })
        .from(appointments)
        .innerJoin(patients, eq(patients.id, appointments.patientId))
        .where(eq(appointments.id, request.appointmentId))
        .limit(1);
      const doctor = await tx.findDoctorCard(request.doctorId);
      if (!row || !doctor) return undefined;
      const proposed = request.proposal ? await tx.findDoctorCard(request.proposal.doctorId) : undefined;
      const events = await db
        .select({
          actorRole: changeRequestEvents.actorRole,
          fromStatus: changeRequestEvents.fromStatus,
          toStatus: changeRequestEvents.toStatus,
          note: changeRequestEvents.note,
          details: changeRequestEvents.details,
          createdAt: changeRequestEvents.createdAt,
        })
        .from(changeRequestEvents)
        .where(eq(changeRequestEvents.changeRequestId, id))
        .orderBy(asc(changeRequestEvents.createdAt), asc(changeRequestEvents.id));
      return {
        request,
        appointment: { id: row.appointmentId, date: row.date, startTime: hhmm(row.startTime)!, endTime: hhmm(row.endTime)!, status: row.status },
        doctor: { id: doctor.id, fullName: doctor.fullName, specialization: doctor.specialization, profileId: doctor.profileId },
        patient: { id: row.patientId, fullName: row.patientName, dateOfBirth: row.dateOfBirth, profileId: row.patientProfileId },
        proposedDoctor: proposed ? { id: proposed.id, fullName: proposed.fullName, specialization: proposed.specialization } : null,
        events: events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
      };
    },

    async listEligibleDoctors(specialization) {
      return db
        .select({ id: doctors.id, fullName: profiles.fullName, specialization: doctors.specialization })
        .from(doctors)
        .innerJoin(profiles, eq(profiles.id, doctors.profileId))
        .where(and(doctorAvailable, sql`lower(trim(${doctors.specialization})) = lower(trim(${specialization}))`))
        .orderBy(asc(profiles.fullName), asc(doctors.id));
    },
  };
}
