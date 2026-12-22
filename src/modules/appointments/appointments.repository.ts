import { and, asc, count, desc, eq, gt, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { uniqueViolation } from "../../common/db-errors";
import type { Database } from "../../config/database";
import { actionHistory, aiActions, appointmentChangeRequests, appointments, doctorAvailable, doctors, notifications, patients, prescriptionItems, prescriptions, profiles } from "../../models";
import type { ActionType, AppointmentStatus, NotificationType } from "../../models/enums";
import { createChangeRequestsTx, type ChangeRequestsTx } from "../change-requests/change-requests.repository";
import { createSlotQueries, HOLDING_STATUS, type DoctorsRepository } from "../doctors/doctors.repository";
import type { AppointmentState, AppointmentView, PendingChange } from "./appointments.types";

/* Who a read is limited to. The limit is part of the SQL statement itself, never a check after it. */
export type ReadScope =
  | { kind: "all" }
  /* doctors.profile_id = the caller's login */
  | { kind: "doctor"; profileId: string }
  /* patients.profile_id = the caller's login */
  | { kind: "patient"; profileId: string };

export type ListFilter = {
  scope: ReadScope;
  doctorId?: string;
  patientId?: string;
  status?: AppointmentStatus;
  from?: string;
  to?: string;
  order: "asc" | "desc";
  limit: number;
  offset: number;
};

export type NewAppointment = {
  patientId: string;
  doctorId: string;
  date: string;
  startTime: string;
  endTime: string;
  reason: string | null;
  bookedBy: string;
  rescheduledFrom: string | null;
};

export type HistoryEntry = {
  actionType: ActionType;
  performedBy: string;
  approvedBy: string | null;
  aiActionId: string | null;
  appointmentId: string;
  beforeState: AppointmentState | null;
  afterState: AppointmentState;
  description: string;
  /* Plan 55b: the change request whose acceptance made this change (unique per request). */
  changeRequestId?: string | null;
};

/* Plan 39b: an in-app notification saved in the same transaction as the change it reports. */
export type NewNotification = {
  /* profiles.id of the person it's for. */
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  relatedAppointmentId: string;
  /* Plan 55b: tapping it opens this change request. */
  relatedChangeRequestId?: string | null;
};

/* A row locked for change. The reason is carried over on reschedule but never written to history. */
export type LockedAppointment = AppointmentState & { reason: string | null };

/* The insert hit unique_active_doctor_slot: someone holds that start time already. */
export class SlotTakenError extends Error {
  constructor() {
    super("Slot already booked");
    this.name = "SlotTakenError";
  }
}

/* Everything the writer may do inside one transaction. Plan 55b: includes the change-request steps,
built on the same transaction, so a request's state, its events, the appointment rows, history and
notifications always commit together. */
export interface AppointmentsTx extends Pick<DoctorsRepository, "listSchedules" | "isOnDayOff" | "listBooked">, ChangeRequestsTx {
  /* Holds a lock on this doctor's day until commit or rollback. */
  lockDoctorDay(doctorId: string, date: string): Promise<void>;
  /* An appointment's current state without locking, to learn which day to lock. Limited to one
  patient when ownerPatientId is given. */
  peek(id: string, ownerPatientId?: string): Promise<AppointmentState | undefined>;
  /* The same row, locked (SELECT … FOR UPDATE) until commit. */
  findForUpdate(id: string, ownerPatientId?: string): Promise<LockedAppointment | undefined>;
  findDoctor(id: string): Promise<{ isActive: boolean; profileId: string } | undefined>;
  findPatient(id: string): Promise<{ profileId: string | null } | undefined>;
  findPatientIdByProfile(profileId: string): Promise<string | undefined>;
  /* Throws SlotTakenError on unique_active_doctor_slot. */
  insertAppointment(row: NewAppointment): Promise<AppointmentState>;
  setStatus(id: string, status: AppointmentStatus): Promise<AppointmentState>;
  insertHistory(entry: HistoryEntry): Promise<void>;
  insertNotification(entry: NewNotification): Promise<void>;
  /* Plan 48b: the visit has a saved prescription with at least one medicine. */
  hasPrescribedMedicines(appointmentId: string): Promise<boolean>;
  /* The response shape, read inside the transaction so nothing after commit can fail the request. */
  view(id: string): Promise<AppointmentView | undefined>;
  /* Plan 70d-2: approves a pending, unexpired approval card (ai_actions) in this transaction. False
  when it is no longer pending or has expired: the caller then throws, so nothing is saved. */
  decideAiAction(id: string, decidedBy: string, now: Date): Promise<boolean>;
}

export interface AppointmentsRepository {
  list(filter: ListFilter): Promise<{ rows: AppointmentView[]; total: number }>;
  findById(id: string, scope: ReadScope): Promise<AppointmentView | undefined>;
  /* The patient record linked to a login. */
  findPatientIdByProfile(profileId: string): Promise<string | undefined>;
  /* Plan 55b: the open change request (if any) of each appointment, without the doctor's reason. */
  pendingChanges(appointmentIds: string[]): Promise<Map<string, PendingChange>>;
  /* Runs fn in one database transaction: every write commits together or none does. */
  transaction<T>(fn: (tx: AppointmentsTx) => Promise<T>): Promise<T>;
}

type Db = Database["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const hhmm = (time: string) => time.slice(0, 5);

const stateColumns = {
  appointmentId: appointments.id,
  patientId: appointments.patientId,
  doctorId: appointments.doctorId,
  date: appointments.appointmentDate,
  startTime: appointments.startTime,
  endTime: appointments.endTime,
  status: appointments.status,
  rescheduledFrom: appointments.rescheduledFrom,
};

const toState = <T extends AppointmentState>(row: T): T => ({
  ...row,
  startTime: hhmm(row.startTime),
  endTime: hhmm(row.endTime),
});

const viewColumns = {
  id: appointments.id,
  date: appointments.appointmentDate,
  startTime: appointments.startTime,
  endTime: appointments.endTime,
  status: appointments.status,
  reason: appointments.reason,
  rescheduledFrom: appointments.rescheduledFrom,
  doctorId: doctors.id,
  doctorName: profiles.fullName,
  specialization: doctors.specialization,
  patientId: patients.id,
  patientName: patients.fullName,
};

type ViewRow = {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  reason: string | null;
  rescheduledFrom: string | null;
  doctorId: string;
  doctorName: string;
  specialization: string;
  patientId: string;
  patientName: string;
};

const toView = ({ doctorId, doctorName, specialization, patientId, patientName, ...row }: ViewRow): AppointmentView => ({
  ...row,
  startTime: hhmm(row.startTime),
  endTime: hhmm(row.endTime),
  doctor: { id: doctorId, fullName: doctorName, specialization },
  patient: { id: patientId, fullName: patientName },
});

function scopeCondition(scope: ReadScope): SQL | undefined {
  switch (scope.kind) {
    case "all":
      return undefined;
    case "doctor":
      return eq(doctors.profileId, scope.profileId);
    case "patient":
      return eq(patients.profileId, scope.profileId);
  }
}

/* The joined read behind every AppointmentView, on whichever connection is given. */
const viewQuery = (db: Pick<Db, "select">) =>
  db
    .select(viewColumns)
    .from(appointments)
    .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
    .innerJoin(profiles, eq(profiles.id, doctors.profileId))
    .innerJoin(patients, eq(patients.id, appointments.patientId));

function createTx(tx: Tx): AppointmentsTx {
  const byId = (id: string, ownerPatientId?: string) =>
    and(eq(appointments.id, id), ownerPatientId ? eq(appointments.patientId, ownerPatientId) : undefined);

  return {
    ...createSlotQueries(tx),
    ...createChangeRequestsTx(tx),

    async lockDoctorDay(doctorId, date) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${doctorId}:${date}`}, 0))`);
    },

    async peek(id, ownerPatientId) {
      const [row] = await tx.select(stateColumns).from(appointments).where(byId(id, ownerPatientId)).limit(1);
      return row ? toState(row) : undefined;
    },

    async findForUpdate(id, ownerPatientId) {
      const [row] = await tx
        .select({ ...stateColumns, reason: appointments.reason })
        .from(appointments)
        .where(byId(id, ownerPatientId))
        .limit(1)
        .for("update");
      return row ? { ...toState(row), reason: row.reason } : undefined;
    },

    async findDoctor(id) {
      const [row] = await tx
        .select({ isActive: doctorAvailable, profileId: doctors.profileId })
        .from(doctors)
        .where(eq(doctors.id, id))
        .limit(1);
      return row;
    },

    async findPatient(id) {
      const [row] = await tx.select({ profileId: patients.profileId }).from(patients).where(eq(patients.id, id)).limit(1);
      return row;
    },

    async findPatientIdByProfile(profileId) {
      const [row] = await tx.select({ id: patients.id }).from(patients).where(eq(patients.profileId, profileId)).limit(1);
      return row?.id;
    },

    async insertAppointment(row) {
      try {
        const [created] = await tx
          .insert(appointments)
          .values({
            patientId: row.patientId,
            doctorId: row.doctorId,
            appointmentDate: row.date,
            startTime: row.startTime,
            endTime: row.endTime,
            status: "scheduled",
            reason: row.reason,
            bookedBy: row.bookedBy,
            rescheduledFrom: row.rescheduledFrom,
          })
          .returning(stateColumns);
        return toState(created!);
      } catch (error) {
        if (uniqueViolation(error) === "unique_active_doctor_slot") throw new SlotTakenError();
        throw error;
      }
    },

    async setStatus(id, status) {
      const [updated] = await tx
        .update(appointments)
        .set({ status, updatedAt: new Date() })
        .where(eq(appointments.id, id))
        .returning(stateColumns);
      return toState(updated!);
    },

    async insertHistory(entry) {
      await tx.insert(actionHistory).values({
        actionType: entry.actionType,
        performedBy: entry.performedBy,
        approvedBy: entry.approvedBy,
        aiActionId: entry.aiActionId,
        appointmentId: entry.appointmentId,
        beforeState: entry.beforeState,
        afterState: entry.afterState,
        description: entry.description,
        changeRequestId: entry.changeRequestId ?? null,
      });
    },

    async insertNotification(entry) {
      await tx.insert(notifications).values({
        userId: entry.userId,
        type: entry.type,
        title: entry.title,
        message: entry.message,
        relatedAppointmentId: entry.relatedAppointmentId,
        relatedChangeRequestId: entry.relatedChangeRequestId ?? null,
      });
    },

    async decideAiAction(id, decidedBy, now) {
      const rows = await tx
        .update(aiActions)
        .set({ status: "approved", decidedBy, decidedAt: now, updatedAt: now })
        .where(and(eq(aiActions.id, id), eq(aiActions.status, "pending"), gt(aiActions.expiresAt, now)))
        .returning({ id: aiActions.id });
      return rows.length === 1;
    },

    async hasPrescribedMedicines(appointmentId) {
      const [row] = await tx
        .select({ id: prescriptionItems.id })
        .from(prescriptionItems)
        .innerJoin(prescriptions, eq(prescriptions.id, prescriptionItems.prescriptionId))
        .where(eq(prescriptions.appointmentId, appointmentId))
        .limit(1);
      return row !== undefined;
    },

    async view(id) {
      const [row] = await viewQuery(tx).where(eq(appointments.id, id)).limit(1);
      return row ? toView(row) : undefined;
    },
  };
}

export function createDrizzleAppointmentsRepository(db: Db): AppointmentsRepository {
  return {
    async list(filter) {
      const where = and(
        scopeCondition(filter.scope),
        filter.doctorId ? eq(appointments.doctorId, filter.doctorId) : undefined,
        filter.patientId ? eq(appointments.patientId, filter.patientId) : undefined,
        filter.status ? eq(appointments.status, filter.status) : undefined,
        filter.from ? gte(appointments.appointmentDate, filter.from) : undefined,
        filter.to ? lte(appointments.appointmentDate, filter.to) : undefined,
      );
      const direction = filter.order === "asc" ? asc : desc;

      const [rows, totals] = await Promise.all([
        viewQuery(db)
          .where(where)
          .orderBy(direction(appointments.appointmentDate), direction(appointments.startTime), asc(appointments.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: count() })
          .from(appointments)
          .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
          .innerJoin(patients, eq(patients.id, appointments.patientId))
          .where(where),
      ]);
      return { rows: rows.map(toView), total: totals[0]?.total ?? 0 };
    },

    async findById(id, scope) {
      const [row] = await viewQuery(db)
        .where(and(eq(appointments.id, id), scopeCondition(scope)))
        .limit(1);
      return row ? toView(row) : undefined;
    },

    async findPatientIdByProfile(profileId) {
      const [row] = await db.select({ id: patients.id }).from(patients).where(eq(patients.profileId, profileId)).limit(1);
      return row?.id;
    },

    async pendingChanges(appointmentIds) {
      const result = new Map<string, PendingChange>();
      if (appointmentIds.length === 0) return result;
      const proposedProfiles = profiles;
      const rows = await db
        .select({
          requestId: appointmentChangeRequests.id,
          appointmentId: appointmentChangeRequests.appointmentId,
          status: appointmentChangeRequests.status,
          originalDoctorId: appointmentChangeRequests.doctorId,
          proposedDoctorId: appointmentChangeRequests.proposedDoctorId,
          proposedDate: appointmentChangeRequests.proposedDate,
          proposedStartTime: appointmentChangeRequests.proposedStartTime,
          proposedEndTime: appointmentChangeRequests.proposedEndTime,
          doctorName: proposedProfiles.fullName,
          specialization: doctors.specialization,
          appointmentDate: appointments.appointmentDate,
          appointmentStart: appointments.startTime,
        })
        .from(appointmentChangeRequests)
        .innerJoin(appointments, eq(appointments.id, appointmentChangeRequests.appointmentId))
        .leftJoin(doctors, eq(doctors.id, appointmentChangeRequests.proposedDoctorId))
        .leftJoin(proposedProfiles, eq(proposedProfiles.id, doctors.profileId))
        .where(
          and(
            inArray(appointmentChangeRequests.appointmentId, appointmentIds),
            inArray(appointmentChangeRequests.status, ["pending", "under_review", HOLDING_STATUS]),
          ),
        );
      for (const r of rows) {
        const proposed =
          r.proposedDoctorId && r.proposedDate && r.proposedStartTime && r.proposedEndTime && r.doctorName && r.specialization
            ? { doctorName: r.doctorName, specialization: r.specialization, date: r.proposedDate, startTime: hhmm(r.proposedStartTime), endTime: hhmm(r.proposedEndTime) }
            : null;
        result.set(r.appointmentId, {
          requestId: r.requestId,
          status: r.status,
          proposed,
          changesDoctor: proposed ? r.proposedDoctorId !== r.originalDoctorId : false,
          changesTime: proposed ? r.proposedDate !== r.appointmentDate || hhmm(r.proposedStartTime!) !== hhmm(r.appointmentStart) : false,
        });
      }
      return result;
    },

    transaction: (fn) => db.transaction((tx) => fn(createTx(tx))),
  };
}
