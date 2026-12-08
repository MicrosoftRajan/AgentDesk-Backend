import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import type { LiveHub } from "../live/live.hub";
import type { AppointmentsRepository, ReadScope } from "./appointments.repository";
import type { AppointmentView, Caller, CommittedChange, PendingChange } from "./appointments.types";
import type { BookBody, ListAppointmentsQuery, MineQuery, RescheduleBody, VisitStatusBody } from "./appointments.validation";
import { createAppointmentWriter, type Actor } from "./appointments.writer";

/* Called after a change commits. Push and WhatsApp/SMS plug in here in a later plan. A failure is
logged by code only and never undoes or fails the saved change. */
export type AppointmentNotifier = { afterCommit(change: CommittedChange): Promise<void> | void };

export type AppointmentsServiceDeps = {
  repo: AppointmentsRepository;
  clock: () => Date;
  timeZone: string;
  live?: { hub: LiveHub };
  notifier?: AppointmentNotifier;
};

const notFound = () => new AppError(404, "APPOINTMENT_NOT_FOUND", "Appointment not found");

/* Front desk reads everything; a doctor only their own; a patient only their own. */
function scopeFor(caller: Caller): ReadScope {
  if (caller.role === "doctor") return { kind: "doctor", profileId: caller.userId };
  if (caller.role === "patient") return { kind: "patient", profileId: caller.userId };
  return { kind: "all" };
}

/* A patient's view leaves out the patient block. */
function forCaller(view: AppointmentView, caller: Caller): AppointmentView {
  if (caller.role !== "patient") return view;
  const { patient: _patient, ...rest } = view;
  return rest;
}

export function createAppointmentsService(deps: AppointmentsServiceDeps) {
  const { repo } = deps;
  const writer = createAppointmentWriter(deps);

  /* Runs one post-commit step. A failure is logged by error code only and never reaches the caller,
so every other step still runs and the saved change still returns success. */
  function safely(label: string, step: () => void) {
    try {
      step();
    } catch (error) {
      console.error(`${label} failed: ${errorCode(error)}`);
    }
  }

  /* Only after commit: each live event on its own (IDs only), then the notifier. */
  function announce(change: CommittedChange) {
    announceChange(change);
  }

  /* Plan 55b: attaches each appointment's open change request (never the reason). */
  async function withPending<T extends AppointmentView>(views: T[], caller: Caller): Promise<T[]> {
    if (views.length === 0) return views;
    const pending = await repo.pendingChanges(views.map((v) => v.id));
    /* A patient is told only once the clinic asks them to confirm a proposal. */
    const visible = (p: PendingChange | undefined) => (p && (caller.role !== "patient" || p.proposed) ? p : null);
    return views.map((v) => ({ ...v, pendingChange: visible(pending.get(v.id)) }));
  }

  function announceChange(change: CommittedChange) {
    const hub = deps.live?.hub;
    if (hub) {
      const ids = new Set([change.appointment.appointmentId, ...(change.before ? [change.before.appointmentId] : [])]);
      for (const appointmentId of ids) {
        safely("Live publish appointment.changed", () =>
          hub.publish({
            type: "appointment.changed",
            appointmentId,
            doctorProfileId: change.doctorProfileId,
            patientProfileId: change.patientProfileId,
          }),
        );
      }
      for (const userId of change.notifiedProfileIds ?? []) {
        safely("Live publish notifications.changed", () => hub.publish({ type: "notifications.changed", userId }));
      }
      /* Plan 55b: a reassign moves the visit to another doctor, so the old day belongs to the old doctor. */
      const slotDays = new Map<string, { doctorId: string; date: string }>();
      for (const day of [
        { doctorId: change.appointment.doctorId, date: change.appointment.date },
        ...(change.before ? [{ doctorId: change.before.doctorId, date: change.before.date }] : []),
        ...(change.releasedSlots ?? []),
      ]) {
        slotDays.set(`${day.doctorId}:${day.date}`, day);
      }
      for (const day of slotDays.values()) {
        safely("Live publish slots.changed", () => hub.publish({ type: "slots.changed", doctorId: day.doctorId, date: day.date }));
      }
      for (const request of change.changedRequests ?? []) {
        safely("Live publish change_request.changed", () =>
          hub.publish({ type: "change_request.changed", requestId: request.requestId, doctorProfileId: request.doctorProfileId, patientProfileId: request.patientProfileId }),
        );
      }
    }
    const notifier = deps.notifier;
    if (notifier) {
      Promise.resolve()
        .then(() => notifier.afterCommit(change))
        .catch((error: unknown) => console.error(`Appointment notifier failed: ${errorCode(error)}`));
    }
  }

  /* Patients act only on their own record, found from the token. */
  async function actorFor(caller: Caller): Promise<Actor> {
    if (caller.role !== "patient") return { userId: caller.userId, role: caller.role };
    const ownerPatientId = await repo.findPatientIdByProfile(caller.userId);
    if (!ownerPatientId) throw notFound();
    return { userId: caller.userId, role: caller.role, ownerPatientId };
  }

  /* The response was read inside the transaction, so nothing after commit can turn a saved change
into an error. */
  function committed(caller: Caller, change: CommittedChange): AppointmentView {
    announce(change);
    return forCaller(change.view, caller);
  }

  return {
    async list(caller: Caller, query: ListAppointmentsQuery) {
      const { rows, total } = await repo.list({
        scope: scopeFor(caller),
        doctorId: query.doctorId,
        patientId: query.patientId,
        status: query.status,
        from: query.from,
        to: query.to,
        order: query.order,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { appointments: (await withPending(rows, caller)).map((row) => forCaller(row, caller)), pagination: pageInfo(query, total) };
    },

    /* A patient's own appointments. The patient comes from the token, never the request. */
    async mine(caller: Caller, query: MineQuery) {
      const patientId = await repo.findPatientIdByProfile(caller.userId);
      if (!patientId) throw new AppError(404, "PATIENT_NOT_FOUND", "Create your patient profile first");
      const { rows, total } = await repo.list({
        scope: { kind: "patient", profileId: caller.userId },
        status: query.status,
        from: query.from,
        to: query.to,
        order: query.order,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { appointments: (await withPending(rows, caller)).map((row) => forCaller(row, caller)), pagination: pageInfo(query, total) };
    },

    async get(caller: Caller, id: string): Promise<AppointmentView> {
      const view = await repo.findById(id, scopeFor(caller));
      if (!view) throw notFound();
      const [withChange] = await withPending([view], caller);
      return forCaller(withChange!, caller);
    },

    async book(caller: Caller, body: BookBody): Promise<AppointmentView> {
      let patientId = body.patientId;
      if (caller.role === "patient") {
        patientId = await repo.findPatientIdByProfile(caller.userId);
        if (!patientId) throw new AppError(404, "PATIENT_NOT_FOUND", "Create your patient profile first");
      }
      if (!patientId) throw new AppError(400, "VALIDATION_ERROR", "Request is invalid", [{ path: "body.patientId", rule: "invalid_type" }]);
      const actor: Actor =
        caller.role === "patient" ? { userId: caller.userId, role: caller.role, ownerPatientId: patientId } : { userId: caller.userId, role: caller.role };
      const change = await writer.book(actor, {
        patientId,
        doctorId: body.doctorId,
        date: body.date,
        startTime: body.startTime,
        reason: body.reason ?? null,
      });
      return committed(caller, change);
    },

    async reschedule(caller: Caller, id: string, body: RescheduleBody): Promise<AppointmentView> {
      const change = await writer.reschedule(await actorFor(caller), id, body);
      return committed(caller, change);
    },

    /* Plan 39a: doctor only (the route checks the role; the writer checks ownership and the move). */
    async setVisitStatus(caller: Caller, id: string, body: VisitStatusBody): Promise<AppointmentView> {
      const change = await writer.setVisitStatus({ userId: caller.userId, role: caller.role }, id, body.status);
      return committed(caller, change);
    },

    async cancel(caller: Caller, id: string): Promise<AppointmentView> {
      const change = await writer.cancel(await actorFor(caller), id);
      return committed(caller, change);
    },
  };
}

export type AppointmentsService = ReturnType<typeof createAppointmentsService>;
