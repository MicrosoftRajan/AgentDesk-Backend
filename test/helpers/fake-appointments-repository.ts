import type { AppointmentStatus } from "../../src/models/enums";
import { RELEASED_STATUSES } from "../../src/modules/doctors/doctors.repository";
import {
  SlotTakenError,
  type AppointmentsRepository,
  type AppointmentsTx,
  type HistoryEntry,
  type ListFilter,
  type NewNotification,
  type ReadScope,
} from "../../src/modules/appointments/appointments.repository";
import type { AppointmentState, AppointmentView, PendingChange } from "../../src/modules/appointments/appointments.types";
import {
  ChangeRequestExistsError,
  SlotHeldError,
  type ChangeRequestRow,
  type NewChangeRequestEvent,
} from "../../src/modules/change-requests/change-requests.repository";

export type DoctorFake = { id: string; profileId: string; fullName: string; specialization: string; isActive: boolean };
export type PatientFake = { id: string; profileId: string | null; fullName: string; phone: string; dateOfBirth?: string };
export type ScheduleFake = { doctorId: string; dayOfWeek: number; startTime: string; endTime: string; slotDurationMinutes: number };
export type DayOffFake = { doctorId: string; startDate: string; endDate: string };
export type AppointmentFake = AppointmentState & { reason: string | null; bookedBy: string };

/* Where a transaction can be made to fail. "deadlock" throws a 40P01-coded error at commit. */
export type FailPoint = "insert" | "setStatus" | "history" | "notification" | "commit" | "deadlock" | "request" | "event";

const OPEN_STATUSES = ["pending", "under_review", "awaiting_patient_confirmation"];

const released = (status: AppointmentStatus) => (RELEASED_STATUSES as readonly string[]).includes(status);
/* Lets other requests run between steps, as a real database round trip would. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/* An in-memory stand-in that keeps the database rules the API depends on:
- the partial unique index on (doctor, date, start) for active rows,
- all-or-nothing transactions (an undo log, so one rollback never touches another's commit),
- transaction-level doctor-day locks that wait for each other and are released at commit/rollback. */
export class FakeAppointmentsRepository implements AppointmentsRepository {
  readonly doctors = new Map<string, DoctorFake>();
  readonly patients = new Map<string, PatientFake>();
  readonly schedules: ScheduleFake[] = [];
  readonly daysOff: DayOffFake[] = [];
  readonly appointments: AppointmentFake[] = [];
  readonly history: HistoryEntry[] = [];
  /* Plan 39b: notifications saved inside appointment transactions. */
  readonly notifications: NewNotification[] = [];
  /* Plan 48b: visits that have a saved prescription with at least one medicine. */
  readonly prescribed = new Set<string>();
  /* Plan 55b: change requests and their events, with the same unique rules as the database
  (one_open_change_request, change_request_slot_hold). */
  readonly changeRequests: ChangeRequestRow[] = [];
  readonly events: NewChangeRequestEvent[] = [];
  /* profiles.id of every admin. */
  readonly admins: string[] = [];
  /* Plan 70d-2: approval cards, shared with the in-memory actions repository so an approval flips the
  same card the API reads. */
  aiCards = new Map<string, { status: string; expiresAt: Date; decidedBy: string | null; decidedAt: Date | null; updatedAt: Date }>();
  /* Every doctor-day lock acquired, in order. */
  readonly locks: string[] = [];
  /* How many transactions were started, committed and rolled back. */
  readonly stats = { started: 0, committed: 0, rolledBack: 0 };
  /* Fail points and how many more times each should fire. */
  readonly failures = new Map<FailPoint, number>();
  private readonly lockTails = new Map<string, Promise<void>>();
  private seq = 0;

  failNext(point: FailPoint, times = 1) {
    this.failures.set(point, times);
  }

  private maybeFail(point: FailPoint) {
    const left = this.failures.get(point) ?? 0;
    if (left <= 0) return;
    this.failures.set(point, left - 1);
    if (point === "deadlock") throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    throw new Error(`${point} failed`);
  }

  /* Takes a doctor-day lock outside any transaction (for tests); returns its release. */
  async hold(key: string): Promise<() => void> {
    const previous = this.lockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    this.lockTails.set(key, previous.then(() => mine));
    await previous;
    return release;
  }

  private view(row: AppointmentFake): AppointmentView {
    const doctor = this.doctors.get(row.doctorId)!;
    const patient = this.patients.get(row.patientId)!;
    return {
      id: row.appointmentId,
      date: row.date,
      startTime: row.startTime,
      endTime: row.endTime,
      status: row.status,
      reason: row.reason,
      rescheduledFrom: row.rescheduledFrom,
      doctor: { id: doctor.id, fullName: doctor.fullName, specialization: doctor.specialization },
      patient: { id: patient.id, fullName: patient.fullName },
    };
  }

  private inScope(row: AppointmentFake, scope: ReadScope) {
    if (scope.kind === "doctor") return this.doctors.get(row.doctorId)?.profileId === scope.profileId;
    if (scope.kind === "patient") return this.patients.get(row.patientId)?.profileId === scope.profileId;
    return true;
  }

  async list(filter: ListFilter) {
    const sign = filter.order === "asc" ? 1 : -1;
    const rows = this.appointments
      .filter((a) => this.inScope(a, filter.scope))
      .filter((a) => !filter.doctorId || a.doctorId === filter.doctorId)
      .filter((a) => !filter.patientId || a.patientId === filter.patientId)
      .filter((a) => !filter.status || a.status === filter.status)
      .filter((a) => !filter.from || a.date >= filter.from)
      .filter((a) => !filter.to || a.date <= filter.to)
      .sort((a, b) => (`${a.date} ${a.startTime}` < `${b.date} ${b.startTime}` ? -sign : sign));
    return { rows: rows.slice(filter.offset, filter.offset + filter.limit).map((r) => this.view(r)), total: rows.length };
  }

  async findById(id: string, scope: ReadScope) {
    const row = this.appointments.find((a) => a.appointmentId === id && this.inScope(a, scope));
    return row ? this.view(row) : undefined;
  }

  async findPatientIdByProfile(profileId: string) {
    return [...this.patients.values()].find((p) => p.profileId === profileId)?.id;
  }

  /* Taken times on a doctor-day: active appointments plus held proposals (plan 55b). */
  booked(doctorId: string, date: string, options: { ignoreRequestId?: string; ignoreAppointmentId?: string } = {}) {
    return [
      ...this.appointments
        .filter((a) => a.doctorId === doctorId && a.date === date && !released(a.status) && a.appointmentId !== options.ignoreAppointmentId)
        .map((a) => ({ startTime: a.startTime, endTime: a.endTime })),
      ...this.changeRequests
        .filter((r) => r.status === "awaiting_patient_confirmation" && r.proposal?.doctorId === doctorId && r.proposal.date === date && r.id !== options.ignoreRequestId)
        .map((r) => ({ startTime: r.proposal!.startTime, endTime: r.proposal!.endTime })),
    ];
  }

  async pendingChanges(appointmentIds: string[]) {
    const result = new Map<string, PendingChange>();
    for (const r of this.changeRequests) {
      if (!appointmentIds.includes(r.appointmentId) || !OPEN_STATUSES.includes(r.status)) continue;
      const appointment = this.appointments.find((a) => a.appointmentId === r.appointmentId)!;
      const doctor = r.proposal ? this.doctors.get(r.proposal.doctorId) : undefined;
      const proposed =
        r.proposal && doctor
          ? { doctorName: doctor.fullName, specialization: doctor.specialization, date: r.proposal.date, startTime: r.proposal.startTime, endTime: r.proposal.endTime }
          : null;
      result.set(r.appointmentId, {
        requestId: r.id,
        status: r.status,
        proposed,
        changesDoctor: r.proposal ? r.proposal.doctorId !== r.doctorId : false,
        changesTime: r.proposal ? r.proposal.date !== appointment.date || r.proposal.startTime !== appointment.startTime : false,
      });
    }
    return result;
  }

  async transaction<T>(fn: (tx: AppointmentsTx) => Promise<T>): Promise<T> {
    this.stats.started += 1;
    const undo: Array<() => void> = [];
    const releases: Array<() => void> = [];
    try {
      const result = await fn(this.tx(undo, releases));
      await tick();
      this.maybeFail("deadlock");
      this.maybeFail("commit");
      this.stats.committed += 1;
      return result;
    } catch (error) {
      for (const step of undo.reverse()) step();
      this.stats.rolledBack += 1;
      throw error;
    } finally {
      for (const release of releases) release();
    }
  }

  private tx(undo: Array<() => void>, releases: Array<() => void>): AppointmentsTx {
    const find = (id: string, owner?: string) =>
      this.appointments.find((a) => a.appointmentId === id && (!owner || a.patientId === owner));
    const state = ({ reason: _r, bookedBy: _b, ...s }: AppointmentFake): AppointmentState => ({ ...s });
    return {
      lockDoctorDay: async (doctorId, date) => {
        const key = `${doctorId}:${date}`;
        releases.push(await this.hold(key));
        this.locks.push(key);
      },
      peek: async (id, owner) => {
        await tick();
        const row = find(id, owner);
        return row ? state(row) : undefined;
      },
      findForUpdate: async (id, owner) => {
        const row = find(id, owner);
        return row ? { ...state(row), reason: row.reason } : undefined;
      },
      findDoctor: async (id) => {
        const d = this.doctors.get(id);
        return d ? { isActive: d.isActive, profileId: d.profileId } : undefined;
      },
      findPatient: async (id) => {
        const p = this.patients.get(id);
        return p ? { profileId: p.profileId } : undefined;
      },
      findPatientIdByProfile: (profileId) => this.findPatientIdByProfile(profileId),
      listSchedules: async (doctorId, dayOfWeek) =>
        this.schedules
          .filter((s) => s.doctorId === doctorId && (dayOfWeek === undefined || s.dayOfWeek === dayOfWeek))
          .map(({ doctorId: _d, ...s }) => s),
      isOnDayOff: async (doctorId, date) => this.daysOff.some((d) => d.doctorId === doctorId && d.startDate <= date && date <= d.endDate),
      listBooked: async (doctorId, date, options) => {
        await tick();
        return this.booked(doctorId, date, options);
      },
      insertAppointment: async (row) => {
        await tick();
        this.maybeFail("insert");
        const clash = this.appointments.some(
          (a) => a.doctorId === row.doctorId && a.date === row.date && a.startTime === row.startTime && !released(a.status),
        );
        if (clash) throw new SlotTakenError();
        this.seq += 1;
        const created: AppointmentFake = {
          appointmentId: `9${String(this.seq).padStart(7, "0")}-0000-4000-8000-000000000000`,
          patientId: row.patientId,
          doctorId: row.doctorId,
          date: row.date,
          startTime: row.startTime,
          endTime: row.endTime,
          status: "scheduled",
          rescheduledFrom: row.rescheduledFrom,
          reason: row.reason,
          bookedBy: row.bookedBy,
        };
        this.appointments.push(created);
        undo.push(() => this.appointments.splice(this.appointments.indexOf(created), 1));
        return state(created);
      },
      setStatus: async (id, status) => {
        this.maybeFail("setStatus");
        const row = find(id)!;
        const previous = row.status;
        row.status = status;
        undo.push(() => (row.status = previous));
        return state(row);
      },
      insertHistory: async (entry) => {
        this.maybeFail("history");
        const copy = structuredClone(entry);
        this.history.push(copy);
        undo.push(() => this.history.splice(this.history.indexOf(copy), 1));
      },
      insertNotification: async (entry) => {
        this.maybeFail("notification");
        const copy = structuredClone(entry);
        this.notifications.push(copy);
        undo.push(() => this.notifications.splice(this.notifications.indexOf(copy), 1));
      },
      hasPrescribedMedicines: async (appointmentId) => this.prescribed.has(appointmentId),
      peekRequest: async (id) => {
        await tick();
        const row = this.changeRequests.find((r) => r.id === id);
        return row ? structuredClone(row) : undefined;
      },
      findRequestForUpdate: async (id) => {
        const row = this.changeRequests.find((r) => r.id === id);
        return row ? structuredClone(row) : undefined;
      },
      findOpenRequestsForUpdate: async (appointmentId) =>
        this.changeRequests.filter((r) => r.appointmentId === appointmentId && OPEN_STATUSES.includes(r.status)).map((r) => structuredClone(r)),
      insertRequest: async (row) => {
        await tick();
        this.maybeFail("request");
        if (this.changeRequests.some((r) => r.appointmentId === row.appointmentId && OPEN_STATUSES.includes(r.status))) {
          throw new ChangeRequestExistsError();
        }
        this.seq += 1;
        const created: ChangeRequestRow = {
          id: `c${String(this.seq).padStart(7, "0")}-0000-4000-8000-000000000000`,
          ...row,
          status: "pending",
          reviewerId: null,
          reviewStartedAt: null,
          proposal: null,
          patientResponseBy: null,
          patientResponseAt: null,
          confirmationMethod: null,
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
          resultAppointmentId: null,
          createdAt: new Date(),
        };
        this.changeRequests.push(created);
        undo.push(() => this.changeRequests.splice(this.changeRequests.indexOf(created), 1));
        return structuredClone(created);
      },
      updateRequest: async (id, patch) => {
        await tick();
        this.maybeFail("request");
        const row = this.changeRequests.find((r) => r.id === id)!;
        const next: ChangeRequestRow = { ...row, ...patch, proposal: patch.proposal === undefined ? row.proposal : patch.proposal };
        if (
          next.status === "awaiting_patient_confirmation" &&
          next.proposal &&
          this.changeRequests.some(
            (r) =>
              r.id !== id &&
              r.status === "awaiting_patient_confirmation" &&
              r.proposal?.doctorId === next.proposal!.doctorId &&
              r.proposal.date === next.proposal!.date &&
              r.proposal.startTime === next.proposal!.startTime,
          )
        ) {
          throw new SlotHeldError();
        }
        /* The table's checks: a proposal exists exactly while awaiting or approved; the response
        columns exactly when approved; approved needs a result row; decided_at exactly when final. */
        const final = ["approved", "rejected", "withdrawn"].includes(next.status);
        if ((next.proposal !== null) !== ["awaiting_patient_confirmation", "approved"].includes(next.status)) throw new Error("change_requests_proposal_status_check");
        if ((next.patientResponseAt !== null) !== (next.status === "approved")) throw new Error("change_requests_response_status_check");
        if (next.status === "approved" && !next.resultAppointmentId) throw new Error("change_requests_approved_check");
        if ((next.decidedAt !== null) !== final) throw new Error("change_requests_decided_check");
        const previous = structuredClone(row);
        Object.assign(row, next);
        undo.push(() => Object.assign(row, previous));
        return structuredClone(row);
      },
      insertEvent: async (event) => {
        this.maybeFail("event");
        const copy = structuredClone(event);
        this.events.push(copy);
        undo.push(() => this.events.splice(this.events.indexOf(copy), 1));
      },
      listAdminProfileIds: async () => [...this.admins].sort(),
      decideAiAction: async (id, decidedBy, now) => {
        await tick();
        const card = this.aiCards.get(id);
        if (!card || card.status !== "pending" || card.expiresAt.getTime() <= now.getTime()) return false;
        const previous = { ...card };
        Object.assign(card, { status: "approved", decidedBy, decidedAt: now, updatedAt: now });
        undo.push(() => Object.assign(card, previous));
        return true;
      },
      findDoctorCard: async (id) => {
        const d = this.doctors.get(id);
        return d ? { id: d.id, profileId: d.profileId, isActive: d.isActive, fullName: d.fullName, specialization: d.specialization } : undefined;
      },
      view: async (id) => {
        const row = find(id);
        return row ? this.view(row) : undefined;
      },
    };
  }
}
