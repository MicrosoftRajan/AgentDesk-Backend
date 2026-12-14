/* Book, reschedule and cancel, each as one database transaction:

  1. lock the doctor's day(s) (pg_advisory_xact_lock), in sorted order so two requests can't deadlock
  2. for reschedule/cancel, lock the existing row (SELECT … FOR UPDATE) and check it can still change
  3. recheck the slot with the same code as the availability route (computeFreeSlots)
  4. write the appointment (the unique index is the last guard)
  5. write the action_history row

Either everything commits or nothing does. A deadlock (40P01) rolls the attempt back and the whole
transaction is retried, at most DEADLOCK_ATTEMPTS times; any other error is passed on unchanged. The caller publishes live events and notifies only after
this returns. The approval-card flow (plan 70d-2) reuses this unit on "Approve": it passes approvedBy
and aiActionId, and an inTx hook that flips the card in the same transaction; the slot is rechecked
here exactly as for a direct change.

Plan 55b (change requests): every write that takes or frees a slot, an appointment row or a proposal
hold, goes through lockDays with the same doctor-day key, so a booking and a proposal for one slot
always run one after the other, and the second sees the first through listBooked (which includes
holds). Paths that touch both a change request and an appointment lock the ORIGINAL doctor-day first.
That way they can't interleave, even though cancel locks the appointment before the request and
propose locks the request before the appointment. Day locks are always sorted. */
import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import type { ActionType, AppointmentStatus, UserRole } from "../../models/enums";
import { clinicNow, timeToMinutes, weekdayOf } from "../../utils/clinic-time";
import { notificationDate } from "../../utils/notification-date";
import { computeFreeSlots } from "../doctors/doctors.availability";
import type { BookedQueryOptions } from "../doctors/doctors.repository";
import type { Slot } from "../doctors/doctors.types";
import { decidedNotice } from "../change-requests/change-requests.notices";
import { SlotTakenError, type AppointmentsRepository, type AppointmentsTx, type LockedAppointment } from "./appointments.repository";
import type { AppointmentState, CommittedChange } from "./appointments.types";

/* Who is making the change. performedBy is the caller's login (profiles.id). */
export type Actor = {
  userId: string;
  role: UserRole;
  /* Set for a patient: they may only touch appointments of this patient record. */
  ownerPatientId?: string;
  /* Set by the approval-card flow; null for a direct change. */
  approvedBy?: string | null;
  aiActionId?: string | null;
  /* Plan 55b: set when an accepted change request made this change. */
  changeRequestId?: string | null;
};

/* Plan 39a: the statuses a doctor may set, and the history action each one writes. */
export type VisitStatusTarget = "in_consultation" | "completed" | "no_show";
const STATUS_ACTION: Record<VisitStatusTarget, ActionType> = {
  in_consultation: "start_consultation",
  completed: "complete",
  no_show: "mark_no_show",
};

/* Why a status move is refused, or null when it's allowed. Pure, so the rules are unit-tested.
- Start: a scheduled visit, today (clinic time). It may start early: patients arrive early.
- No-show: a scheduled visit, today, once its start time has passed.
- Complete: a visit in consultation, today or earlier, so a consultation left open overnight can
  still be closed. A scheduled visit can't jump straight to completed. */
export function visitStatusRefusal(
  row: { status: AppointmentStatus; date: string; startTime: string },
  target: VisitStatusTarget,
  now: { date: string; minutes: number },
): string | null {
  if (target === "completed") {
    if (row.status !== "in_consultation") return "Start the consultation before marking it completed";
    if (row.date > now.date) return "This visit is on a later day";
    return null;
  }
  if (row.status !== "scheduled") return "Only a scheduled visit can be started or marked as a no-show";
  if (row.date !== now.date) return "Only today's visits can be started or marked as a no-show";
  if (target === "no_show" && timeToMinutes(row.startTime) > now.minutes) return "A visit can be marked as a no-show only after its start time";
  return null;
}

/* "Thu, 26 Nov 2026" for a clinic date. Moved to utils in plan 55b; re-exported for existing callers. */
export { notificationDate } from "../../utils/notification-date";

/* Plan 39b: what the patient reads when their visit is completed. Stored in the database (their own
notification), never logged. Plan 48b (Q3): when the visit has a saved prescription with at least one
medicine, the message says where to find it. */
export function completedNotice(doctorName: string, date: string, hasPrescription = false) {
  return {
    type: "completed" as const,
    title: "Appointment completed",
    message:
      `Your appointment with ${doctorName} on ${notificationDate(date)} has been successfully completed.` +
      (hasPrescription ? " Your prescription is in the app." : ""),
  };
}

/* Plan 70d-2: runs first, inside the same transaction as the change. The approval-card flow uses it
to flip the card to approved, so the card and the appointment commit together or not at all. Running
first means two approvals of one card queue on the card's row lock, and the second finds it decided. */
export type WriteOptions = { inTx?: (tx: AppointmentsTx) => Promise<void> };

export type BookInput = { patientId: string; doctorId: string; date: string; startTime: string; reason: string | null };
export type RescheduleInput = { date: string; startTime: string };

/* Total tries for a transaction that Postgres aborts as a deadlock victim. */
export const DEADLOCK_ATTEMPTS = 3;

const notFound = () => new AppError(404, "APPOINTMENT_NOT_FOUND", "Appointment not found");
const notChangeable = (message = "Only an upcoming scheduled appointment can be changed") =>
  new AppError(409, "APPOINTMENT_NOT_CHANGEABLE", message);
const slotNotAvailable = (alternatives: Slot[]) =>
  new AppError(409, "SLOT_NOT_AVAILABLE", "That time is not available", undefined, alternatives);

/* Up to two other free times on the same day: the next ones after the requested time, otherwise the
earliest ones. */
function alternativesFor(slots: Slot[], startTime: string): Slot[] {
  const others = slots.filter((s) => s.startTime !== startTime);
  const later = others.filter((s) => s.startTime > startTime);
  return (later.length > 0 ? later : others).slice(0, 2);
}

/* History descriptions are fixed sentences: no names, reasons or free text. */
const VERB: Record<ActionType, string> = {
  book: "Booked",
  reschedule: "Rescheduled",
  cancel: "Cancelled",
  start_consultation: "Consultation started",
  complete: "Completed",
  mark_no_show: "Marked no-show",
  /* Plan 48a: written by the prescriptions writer (48b), not by this one. */
  prescribe: "Prescription saved",
  /* Plan 49a: written by the medical records writer (49b), not by this one. */
  upload_record: "Medical record uploaded",
  delete_record: "Medical record deleted",
  /* Plan 55: an admin-approved change request moved the visit to another doctor (written in 55b). */
  reassign: "Reassigned",
};
const describe = (action: ActionType, actor: Actor) =>
  `${VERB[action]} by ${actor.role}${actor.changeRequestId ? " (clinic change request)" : actor.approvedBy ? " (approved card)" : ""}`;

const stateOf = (row: AppointmentState): AppointmentState => ({
  appointmentId: row.appointmentId,
  patientId: row.patientId,
  doctorId: row.doctorId,
  date: row.date,
  startTime: row.startTime,
  endTime: row.endTime,
  status: row.status,
  rescheduledFrom: row.rescheduledFrom,
});

export function createAppointmentWriter(deps: { repo: AppointmentsRepository; clock: () => Date; timeZone: string }) {
  const { repo, clock, timeZone } = deps;

  /* One transaction, retried from the start if Postgres picks it as a deadlock victim. Every retry
  re-locks and re-checks from scratch, so nothing from a failed attempt is trusted. */
  async function run<T>(fn: (tx: AppointmentsTx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await repo.transaction(fn);
      } catch (error) {
        if (errorCode(error) !== "40P01" || attempt >= DEADLOCK_ATTEMPTS) throw error;
      }
    }
  }

  /* The response, read on the transaction before commit. */
  async function viewOf(tx: AppointmentsTx, id: string) {
    const view = await tx.view(id);
    if (!view) throw new Error("Saved appointment could not be read back");
    return view;
  }

  /* Locks every distinct doctor day once, in a fixed order. */
  async function lockDays(tx: AppointmentsTx, days: Array<[doctorId: string, date: string]>) {
    const keys = [...new Map(days.map(([d, date]) => [`${d}:${date}`, [d, date] as const])).entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [, [doctorId, date]] of keys) await tx.lockDoctorDay(doctorId, date);
  }

  /* The requested start must be one of the doctor's free slots right now, inside the lock. Held
  proposals count as booked; `options` leaves out a request's own hold (accept) or the visit that is
  moving (a same-doctor proposal). */
  async function claimSlot(tx: AppointmentsTx, doctorId: string, date: string, startTime: string, options?: BookedQueryOptions) {
    const doctor = await tx.findDoctor(doctorId);
    if (!doctor) throw new AppError(404, "DOCTOR_NOT_FOUND", "Doctor not found");
    const now = clinicNow(clock(), timeZone);
    const blocks = await tx.listSchedules(doctorId, weekdayOf(date));
    const onDayOff = await tx.isOnDayOff(doctorId, date);
    const booked = await tx.listBooked(doctorId, date, options);
    const slots = computeFreeSlots({ isActive: doctor.isActive, blocks, onDayOff, booked, date, today: now.date, nowMinutes: now.minutes });
    const slot = slots.find((s) => s.startTime === startTime);
    if (!slot) throw slotNotAvailable(alternativesFor(slots, startTime));
    return { slot, doctor, alternatives: alternativesFor(slots, startTime) };
  }

  /* A row can change only while it is scheduled and has not started (clinic time). */
  function assertChangeable(row: AppointmentState) {
    const now = clinicNow(clock(), timeZone);
    const upcoming = row.date > now.date || (row.date === now.date && timeToMinutes(row.startTime) > now.minutes);
    if (row.status !== "scheduled" || !upcoming) throw notChangeable();
  }

  /* Reads and locks an existing appointment: peek to learn its day, lock the day(s), then lock the row. */
  async function lockExisting(tx: AppointmentsTx, id: string, actor: Actor, extraDate?: string) {
    const peeked = await tx.peek(id, actor.ownerPatientId);
    if (!peeked) throw notFound();
    const days: Array<[string, string]> = [[peeked.doctorId, peeked.date]];
    if (extraDate) days.push([peeked.doctorId, extraDate]);
    await lockDays(tx, days);
    const row = await tx.findForUpdate(id, actor.ownerPatientId);
    if (!row) throw notFound();
    assertChangeable(row);
    return row;
  }

  async function insertOrConflict(tx: AppointmentsTx, insert: () => Promise<AppointmentState>, alternatives: Slot[]) {
    try {
      return await insert();
    } catch (error) {
      if (error instanceof SlotTakenError) throw slotNotAvailable(alternatives);
      throw error;
    }
  }

  const history = (actor: Actor, action: ActionType, before: AppointmentState | null, after: AppointmentState) => ({
    actionType: action,
    performedBy: actor.userId,
    approvedBy: actor.approvedBy ?? null,
    aiActionId: actor.aiActionId ?? null,
    appointmentId: after.appointmentId,
    beforeState: before,
    afterState: after,
    description: describe(action, actor),
    changeRequestId: actor.changeRequestId ?? null,
  });

  async function routing(tx: AppointmentsTx, patientId: string, doctorProfileId: string | null) {
    const patient = await tx.findPatient(patientId);
    return { doctorProfileId, patientProfileId: patient?.profileId ?? null };
  }

  /* Plan 55b. The visit is being cancelled or moved by the patient or the front desk: its open change
  request (if any) becomes Withdrawn and any held slot is released, in this same transaction. The
  caller already holds the original doctor-day lock and the appointment row lock. */
  async function withdrawOpenRequests(tx: AppointmentsTx, actor: Actor, old: AppointmentState) {
    const open = await tx.findOpenRequestsForUpdate(old.appointmentId);
    const changedRequests: Array<{ requestId: string; doctorProfileId: string | null; patientProfileId: string | null }> = [];
    const releasedSlots: Array<{ doctorId: string; date: string }> = [];
    const notified: string[] = [];
    if (open.length === 0) return { changedRequests, releasedSlots, notified };
    const now = new Date();
    const doctor = await tx.findDoctor(old.doctorId);
    const patient = await tx.findPatient(old.patientId);
    const admins = await tx.listAdminProfileIds();
    for (const request of open) {
      await tx.updateRequest(request.id, { status: "withdrawn", decidedBy: actor.userId, decidedAt: now, proposal: null });
      await tx.insertEvent({
        changeRequestId: request.id,
        actorId: actor.userId,
        actorRole: actor.role,
        fromStatus: request.status,
        toStatus: "withdrawn",
        note: "appointment_changed",
        details: { proposal: request.proposal },
      });
      const notice = decidedNotice(old.date, old.startTime, "visit_changed");
      for (const userId of new Set([...(doctor ? [doctor.profileId] : []), ...admins])) {
        await tx.insertNotification({ userId, relatedAppointmentId: old.appointmentId, relatedChangeRequestId: request.id, ...notice });
        notified.push(userId);
      }
      if (request.proposal) releasedSlots.push({ doctorId: request.proposal.doctorId, date: request.proposal.date });
      changedRequests.push({
        requestId: request.id,
        doctorProfileId: doctor?.profileId ?? null,
        patientProfileId: request.proposal ? (patient?.profileId ?? null) : null,
      });
    }
    return { changedRequests, releasedSlots, notified };
  }

  /* Plan 55b. Moves a locked, changeable visit to `target` (another doctor, or the same doctor at
  another time) inside the caller's transaction: the old row becomes `rescheduled`, the new
  `scheduled` row points back to it, and one history row (`reassign` for another doctor, otherwise
  `reschedule`) records who did it, the proposing admin (approvedBy) and the change request. The
  caller holds the original and target doctor-day locks and the row lock. */
  async function reassign(
    tx: AppointmentsTx,
    actor: Actor,
    old: LockedAppointment,
    target: { doctorId: string; date: string; startTime: string },
    options: BookedQueryOptions,
  ) {
    const before = stateOf(old);
    await tx.setStatus(old.appointmentId, "rescheduled");
    const { slot, doctor, alternatives } = await claimSlot(tx, target.doctorId, target.date, target.startTime, options);
    const created = await insertOrConflict(
      tx,
      () =>
        tx.insertAppointment({
          patientId: old.patientId,
          doctorId: target.doctorId,
          date: target.date,
          startTime: slot.startTime,
          endTime: slot.endTime,
          reason: old.reason,
          bookedBy: actor.userId,
          rescheduledFrom: old.appointmentId,
        }),
      alternatives,
    );
    const after = stateOf(created);
    const action: ActionType = target.doctorId === old.doctorId ? "reschedule" : "reassign";
    await tx.insertHistory(history(actor, action, before, after));
    return { action, before, after, doctorProfileId: doctor.profileId };
  }

  /* The tools a change-request step uses inside one writer transaction. */
  const kit = { lockDays, claimSlot, assertChangeable, reassign, viewOf };
  type Kit = typeof kit;

  return {
    /* Plan 55b. Runs fn in one transaction with the writer's deadlock retry: the same unit as book,
    reschedule and cancel. Everything fn writes through tx commits together or not at all. */
    within: <T>(fn: (tx: AppointmentsTx, kit: Kit) => Promise<T>): Promise<T> => run((tx) => fn(tx, kit)),

    book: (actor: Actor, input: BookInput, options: WriteOptions = {}): Promise<CommittedChange> =>
      run(async (tx) => {
        await options.inTx?.(tx);
        if (actor.ownerPatientId && actor.ownerPatientId !== input.patientId) throw notFound();
        const patient = await tx.findPatient(input.patientId);
        if (!patient) throw new AppError(404, "PATIENT_NOT_FOUND", "Patient not found");

        await lockDays(tx, [[input.doctorId, input.date]]);
        const { slot, doctor, alternatives } = await claimSlot(tx, input.doctorId, input.date, input.startTime);
        const created = await insertOrConflict(
          tx,
          () =>
            tx.insertAppointment({
              patientId: input.patientId,
              doctorId: input.doctorId,
              date: input.date,
              startTime: slot.startTime,
              endTime: slot.endTime,
              reason: input.reason,
              bookedBy: actor.userId,
              rescheduledFrom: null,
            }),
          alternatives,
        );
        const after = stateOf(created);
        await tx.insertHistory(history(actor, "book", null, after));
        return {
          action: "book",
          appointment: after,
          before: null,
          doctorProfileId: doctor.profileId,
          patientProfileId: patient.profileId,
          view: await viewOf(tx, after.appointmentId),
        };
      }),

    reschedule: (actor: Actor, id: string, input: RescheduleInput, options: WriteOptions = {}): Promise<CommittedChange> =>
      run(async (tx) => {
        await options.inTx?.(tx);
        const old = await lockExisting(tx, id, actor, input.date);
        if (old.date === input.date && old.startTime === input.startTime) {
          throw notChangeable("The appointment is already at that date and time");
        }
        const before = stateOf(old);
        /* Free the old time first, so a move within the same day can reuse an overlapping slot.
        If the new slot is not free, the whole transaction rolls back and the old row stays scheduled. */
        await tx.setStatus(old.appointmentId, "rescheduled");
        const { slot, doctor, alternatives } = await claimSlot(tx, old.doctorId, input.date, input.startTime);
        const created = await insertOrConflict(
          tx,
          () =>
            tx.insertAppointment({
              patientId: old.patientId,
              doctorId: old.doctorId,
              date: input.date,
              startTime: slot.startTime,
              endTime: slot.endTime,
              reason: old.reason,
              bookedBy: actor.userId,
              rescheduledFrom: old.appointmentId,
            }),
          alternatives,
        );
        const after = stateOf(created);
        await tx.insertHistory(history(actor, "reschedule", before, after));
        const withdrawn = await withdrawOpenRequests(tx, actor, before);
        return {
          action: "reschedule",
          appointment: after,
          before,
          ...(await routing(tx, old.patientId, doctor.profileId)),
          view: await viewOf(tx, after.appointmentId),
          notifiedProfileIds: withdrawn.notified,
          changedRequests: withdrawn.changedRequests,
          releasedSlots: withdrawn.releasedSlots,
        };
      }),

    /* Plan 39a: the doctor moves their own visit along scheduled → in_consultation → completed, or
    scheduled → no_show. Same unit as cancel: day lock, row lock, recheck, write, history row.
    Another doctor's visit is "not found", like any other read. The slot isn't touched: every one
    of these statuses keeps it (unique_active_doctor_slot). */
    setVisitStatus: (actor: Actor, id: string, target: VisitStatusTarget): Promise<CommittedChange> =>
      run(async (tx) => {
        if (actor.role !== "doctor") throw notFound();
        const peeked = await tx.peek(id);
        if (!peeked) throw notFound();
        const owner = await tx.findDoctor(peeked.doctorId);
        if (!owner || owner.profileId !== actor.userId) throw notFound();
        await lockDays(tx, [[peeked.doctorId, peeked.date]]);
        const old = await tx.findForUpdate(id);
        if (!old || old.doctorId !== peeked.doctorId) throw notFound();
        const refusal = visitStatusRefusal(old, target, clinicNow(clock(), timeZone));
        if (refusal) throw new AppError(409, "APPOINTMENT_STATUS_NOT_ALLOWED", refusal);
        const before = stateOf(old);
        const after = stateOf(await tx.setStatus(old.appointmentId, target));
        await tx.insertHistory(history(actor, STATUS_ACTION[target], before, after));
        const route = await routing(tx, old.patientId, owner.profileId);
        const view = await viewOf(tx, after.appointmentId);
        /* Plan 39b: on completion the patient gets an in-app notification, in this same transaction,
        so the visit is never completed without it (and never notified without being completed).
        A walk-in patient with no login has nobody to notify. */
        const notified: string[] = [];
        if (target === "completed" && route.patientProfileId) {
          const prescribed = await tx.hasPrescribedMedicines(after.appointmentId);
          await tx.insertNotification({ userId: route.patientProfileId, relatedAppointmentId: after.appointmentId, ...completedNotice(view.doctor.fullName, after.date, prescribed) });
          notified.push(route.patientProfileId);
        }
        return { action: STATUS_ACTION[target], appointment: after, before, ...route, view, notifiedProfileIds: notified };
      }),

    cancel: (actor: Actor, id: string, options: WriteOptions = {}): Promise<CommittedChange> =>
      run(async (tx) => {
        await options.inTx?.(tx);
        const old = await lockExisting(tx, id, actor);
        const before = stateOf(old);
        const after = stateOf(await tx.setStatus(old.appointmentId, "cancelled"));
        await tx.insertHistory(history(actor, "cancel", before, after));
        const withdrawn = await withdrawOpenRequests(tx, actor, before);
        const doctor = await tx.findDoctor(old.doctorId);
        return {
          action: "cancel",
          appointment: after,
          before,
          ...(await routing(tx, old.patientId, doctor?.profileId ?? null)),
          view: await viewOf(tx, after.appointmentId),
          notifiedProfileIds: withdrawn.notified,
          changedRequests: withdrawn.changedRequests,
          releasedSlots: withdrawn.releasedSlots,
        };
      }),
  };
}

export type AppointmentWriter = ReturnType<typeof createAppointmentWriter>;
