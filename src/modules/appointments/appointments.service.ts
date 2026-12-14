import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import type { LiveHub } from "../live/live.hub";
import { createChangeAnnouncer, type AppointmentNotifier } from "./appointments.announce";
import type { AppointmentsRepository, ReadScope } from "./appointments.repository";
import type { AppointmentView, Caller, CommittedChange, PendingChange } from "./appointments.types";
import type { BookBody, ListAppointmentsQuery, MineQuery, RescheduleBody, VisitStatusBody } from "./appointments.validation";
import { createAppointmentWriter, type Actor } from "./appointments.writer";

/* Moved to appointments.announce.ts (plan 70d-2); re-exported for existing callers. */
export type { AppointmentNotifier } from "./appointments.announce";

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

  /* Only after commit: each live event on its own (IDs only), then the notifier. */
  const announce = createChangeAnnouncer(deps);

  /* Plan 55b: attaches each appointment's open change request (never the reason). */
  async function withPending<T extends AppointmentView>(views: T[], caller: Caller): Promise<T[]> {
    if (views.length === 0) return views;
    const pending = await repo.pendingChanges(views.map((v) => v.id));
    /* A patient is told only once the clinic asks them to confirm a proposal. */
    const visible = (p: PendingChange | undefined) => (p && (caller.role !== "patient" || p.proposed) ? p : null);
    return views.map((v) => ({ ...v, pendingChange: visible(pending.get(v.id)) }));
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
