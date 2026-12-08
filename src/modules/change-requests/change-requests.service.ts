/* Plan 55b. A doctor can't attend one visit. People decide every step:

  pending → under_review (an admin claims it) → awaiting_patient_confirmation (the admin proposes a
  doctor, date and time; that slot is held) → approved (the patient accepts; only now does the
  appointment move). Or rejected (admin) / withdrawn (doctor; or the visit was changed).

Every step is one writer transaction (writer.within, with its deadlock retry). Lock order on every
path: doctor-day locks (the original visit's day, plus the proposal's day, sorted), then the request
row (FOR UPDATE), then the appointment row (FOR UPDATE). The status is checked under the row lock,
so of two racing steps exactly one wins; notification rows are written only by the winner, in its
own transaction. Live events and the notifier run only after commit and never fail the request.

The doctor's reason goes to admins and that doctor only: never to the patient, into notifications,
history, live events or logs. */
import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import type { ChangeRequestStatus, UserRole } from "../../models/enums";
import { clinicNow } from "../../utils/clinic-time";
import type { AppointmentsRepository, AppointmentsTx } from "../appointments/appointments.repository";
import type { AppointmentNotifier } from "../appointments/appointments.service";
import type { Caller, CommittedChange } from "../appointments/appointments.types";
import { createAppointmentWriter, type Actor } from "../appointments/appointments.writer";
import type { DoctorsRepository } from "../doctors/doctors.repository";
import { createDoctorsService } from "../doctors/doctors.service";
import type { LiveHub, LivePublish } from "../live/live.hub";
import {
  confirmationNeededNotice,
  decidedNotice,
  movedToYouNotice,
  newRequestNotice,
  patientReceiptNotice,
  patientRespondedNotice,
  proposalWithdrawnNotice,
} from "./change-requests.notices";
import {
  ChangeRequestExistsError,
  SlotHeldError,
  type ChangeRequestDetail,
  type ChangeRequestRow,
  type ChangeRequestsRepository,
  type Proposal,
} from "./change-requests.repository";
import type { AnswerBody, CreateBody, ListQuery, NoteBody, ProposeBody } from "./change-requests.validation";

export type ChangeRequestsServiceDeps = {
  appointmentsRepo: AppointmentsRepository;
  changeRequestsRepo: ChangeRequestsRepository;
  doctorsRepo: DoctorsRepository;
  clock: () => Date;
  timeZone: string;
  live?: { hub: LiveHub };
  notifier?: AppointmentNotifier;
};

const OPEN: readonly ChangeRequestStatus[] = ["pending", "under_review", "awaiting_patient_confirmation"];
const BEFORE_PROPOSAL: readonly ChangeRequestStatus[] = ["pending", "under_review"];
const FRONT_DESK: readonly UserRole[] = ["admin", "receptionist"];
/* The states a patient can see: asked to confirm, or accepted. */
const PATIENT_VISIBLE: readonly ChangeRequestStatus[] = ["awaiting_patient_confirmation", "approved"];

const notFound = () => new AppError(404, "CHANGE_REQUEST_NOT_FOUND", "Change request not found");
const notOpen = (message = "This request can't do that in its current state") => new AppError(409, "CHANGE_REQUEST_NOT_OPEN", message);
const slotNotAvailable = () => new AppError(409, "SLOT_NOT_AVAILABLE", "That time is not available");

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/* What a step returns to the caller: small and built inside the transaction, so nothing read after
commit can turn a saved change into an error. The app refetches the details. */
export type StepResult = { id: string; status: ChangeRequestStatus; appointmentId: string; resultAppointmentId: string | null };

/* What a committed step tells the world, after commit. */
type Outcome = {
  result: StepResult;
  live: LivePublish[];
  notified: string[];
  moved?: CommittedChange;
};

/* A proposal snapshot for change_request_events.details: IDs, dates and times only. */
const snapshot = (p: Proposal | null) =>
  p ? { doctorId: p.doctorId, date: p.date, startTime: p.startTime, endTime: p.endTime, proposedAt: p.proposedAt } : null;

function ageOn(dateOfBirth: string, today: string): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = today.split("-").map(Number) as [number, number, number];
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

export function createChangeRequestsService(deps: ChangeRequestsServiceDeps) {
  const writer = createAppointmentWriter({ repo: deps.appointmentsRepo, clock: deps.clock, timeZone: deps.timeZone });
  const doctors = createDoctorsService({ repo: deps.doctorsRepo, clock: deps.clock, timeZone: deps.timeZone });
  const reads = deps.changeRequestsRepo;
  type Kit = Parameters<Parameters<typeof writer.within>[0]>[1];

  function safely(label: string, step: () => void) {
    try {
      step();
    } catch (error) {
      console.error(`${label} failed: ${errorCode(error)}`);
    }
  }

  /* After commit only. Each event on its own; a failure is logged by code and never reaches the caller. */
  function announce(outcome: Outcome): StepResult {
    const hub = deps.live?.hub;
    if (hub) {
      for (const event of outcome.live) safely(`Live publish ${event.type}`, () => hub.publish(event));
      for (const userId of new Set(outcome.notified)) {
        safely("Live publish notifications.changed", () => hub.publish({ type: "notifications.changed", userId }));
      }
    }
    const notifier = deps.notifier;
    const moved = outcome.moved;
    if (notifier && moved) {
      Promise.resolve()
        .then(() => notifier.afterCommit(moved))
        .catch((error: unknown) => console.error(`Appointment notifier failed: ${errorCode(error)}`));
    }
    return outcome.result;
  }

  const resultOf = (r: ChangeRequestRow): StepResult => ({
    id: r.id,
    status: r.status,
    appointmentId: r.appointmentId,
    resultAppointmentId: r.resultAppointmentId,
  });

  /* May this caller act on this request at all? Others get "not found", like any other read. */
  async function mayAct(tx: AppointmentsTx, caller: Caller, request: ChangeRequestRow, patientId: string) {
    if (caller.role === "admin" || caller.role === "receptionist") return true;
    if (caller.role === "doctor") return (await tx.findDoctor(request.doctorId))?.profileId === caller.userId;
    return (await tx.findPatient(patientId))?.profileId === caller.userId;
  }

  /* Peek, check access, lock the days (the visit's, the current proposal's, and any extra), then lock
  the request row. If a proposal changed between peek and lock (another admin acted), the locked
  days may be wrong, so the step stops and asks for a reload. */
  async function lockRequest(tx: AppointmentsTx, kit: Kit, caller: Caller, id: string, extra: Array<[string, string]> = []) {
    const peeked = await tx.peekRequest(id);
    if (!peeked) throw notFound();
    const visit = await tx.peek(peeked.appointmentId);
    if (!visit || !(await mayAct(tx, caller, peeked, visit.patientId))) throw notFound();
    const days: Array<[string, string]> = [[visit.doctorId, visit.date], ...extra];
    if (peeked.proposal) days.push([peeked.proposal.doctorId, peeked.proposal.date]);
    await kit.lockDays(tx, days);
    const request = await tx.findRequestForUpdate(id);
    if (!request) throw notFound();
    const proposalDay = (r: ChangeRequestRow) => (r.proposal ? `${r.proposal.doctorId}:${r.proposal.date}` : "");
    if (proposalDay(request) !== proposalDay(peeked)) throw notOpen("The request changed. Reload it and try again.");
    return request;
  }

  /* Routing facts for live events and notifications. */
  async function people(tx: AppointmentsTx, request: ChangeRequestRow, patientId: string) {
    const doctor = await tx.findDoctor(request.doctorId);
    const patient = await tx.findPatient(patientId);
    return { doctorProfileId: doctor?.profileId ?? null, patientProfileId: patient?.profileId ?? null };
  }

  function requestEvent(request: ChangeRequestRow, who: { doctorProfileId: string | null; patientProfileId: string | null }, patientSees: boolean): LivePublish {
    return {
      type: "change_request.changed",
      requestId: request.id,
      doctorProfileId: who.doctorProfileId,
      patientProfileId: patientSees ? who.patientProfileId : null,
    };
  }

  const appointmentEvent = (appointmentId: string, doctorProfileId: string | null, patientProfileId: string | null): LivePublish => ({
    type: "appointment.changed",
    appointmentId,
    doctorProfileId,
    patientProfileId,
  });

  async function notifyAll(
    tx: AppointmentsTx,
    userIds: Iterable<string | null>,
    appointmentId: string,
    requestId: string,
    notice: { type: Parameters<AppointmentsTx["insertNotification"]>[0]["type"]; title: string; message: string },
  ) {
    const sent: string[] = [];
    for (const userId of new Set(userIds)) {
      if (!userId) continue;
      await tx.insertNotification({ userId, relatedAppointmentId: appointmentId, relatedChangeRequestId: requestId, ...notice });
      sent.push(userId);
    }
    return sent;
  }

  /* ---- Views ---- */

  function staffView(detail: ChangeRequestDetail, caller: Caller) {
    const r = detail.request;
    const today = clinicNow(deps.clock(), deps.timeZone).date;
    return {
      id: r.id,
      status: r.status,
      kind: r.kind,
      isEmergency: r.isEmergency,
      reason: r.reason,
      suggested: r.suggestedDate ? { date: r.suggestedDate, startTime: r.suggestedStartTime } : null,
      createdAt: r.createdAt.toISOString(),
      review: r.reviewStartedAt ? { startedAt: r.reviewStartedAt.toISOString(), byYou: r.reviewerId === caller.userId } : null,
      appointment: detail.appointment,
      doctor: { id: detail.doctor.id, fullName: detail.doctor.fullName, specialization: detail.doctor.specialization },
      patient: { id: detail.patient.id, fullName: detail.patient.fullName, age: ageOn(detail.patient.dateOfBirth, today) },
      proposal:
        r.proposal && detail.proposedDoctor
          ? { doctor: detail.proposedDoctor, date: r.proposal.date, startTime: r.proposal.startTime, endTime: r.proposal.endTime, proposedAt: r.proposal.proposedAt }
          : null,
      response: r.patientResponseAt ? { method: r.confirmationMethod, at: r.patientResponseAt.toISOString() } : null,
      decision: r.decidedAt ? { at: r.decidedAt.toISOString(), note: r.decisionNote } : null,
      resultAppointmentId: r.resultAppointmentId,
      /* Decline notes are for admins only. */
      events: detail.events.map((e) => ({ ...e, note: caller.role === "admin" ? e.note : null })),
    };
  }

  function patientView(detail: ChangeRequestDetail) {
    const r = detail.request;
    const proposed =
      r.proposal && detail.proposedDoctor
        ? {
            doctorName: detail.proposedDoctor.fullName,
            specialization: detail.proposedDoctor.specialization,
            date: r.proposal.date,
            startTime: r.proposal.startTime,
            endTime: r.proposal.endTime,
          }
        : null;
    return {
      id: r.id,
      status: r.status,
      appointmentId: r.appointmentId,
      proposed,
      changesDoctor: r.proposal ? r.proposal.doctorId !== r.doctorId : false,
      changesTime: r.proposal ? r.proposal.date !== detail.appointment.date || r.proposal.startTime !== detail.appointment.startTime : false,
      resultAppointmentId: r.resultAppointmentId,
    };
  }

  /* Runs one step, then announces it after commit. */
  async function step(fn: (tx: AppointmentsTx, kit: Kit) => Promise<Outcome>): Promise<StepResult> {
    return announce(await writer.within(fn));
  }

  /* Clears the proposal and returns to Under review (decline, pull back). */
  async function release(
    tx: AppointmentsTx,
    caller: Caller,
    request: ChangeRequestRow,
    details: Record<string, unknown>,
    note: string | null,
  ) {
    const updated = await tx.updateRequest(request.id, { status: "under_review", proposal: null });
    await tx.insertEvent({
      changeRequestId: request.id,
      actorId: caller.userId,
      actorRole: caller.role,
      fromStatus: request.status,
      toStatus: "under_review",
      note,
      details: { ...details, proposal: snapshot(request.proposal) },
    });
    return updated;
  }

  return {
    /* A doctor reports they can't attend their own upcoming visit. */
    async create(caller: Caller, body: CreateBody): Promise<StepResult> {
      try {
        return await step(async (tx, kit) => {
          const visit = await tx.peek(body.appointmentId);
          const owner = visit ? await tx.findDoctor(visit.doctorId) : undefined;
          if (!visit || owner?.profileId !== caller.userId) throw new AppError(404, "APPOINTMENT_NOT_FOUND", "Appointment not found");
          await kit.lockDays(tx, [[visit.doctorId, visit.date]]);
          const row = await tx.findForUpdate(visit.appointmentId);
          if (!row || row.doctorId !== visit.doctorId) throw new AppError(404, "APPOINTMENT_NOT_FOUND", "Appointment not found");
          kit.assertChangeable(row);
          const request = await tx.insertRequest({
            appointmentId: row.appointmentId,
            doctorId: row.doctorId,
            requestedBy: caller.userId,
            kind: body.kind,
            isEmergency: body.isEmergency,
            reason: body.reason,
            suggestedDate: body.suggestedDate ?? null,
            suggestedStartTime: body.suggestedStartTime ?? null,
          });
          await tx.insertEvent({
            changeRequestId: request.id,
            actorId: caller.userId,
            actorRole: caller.role,
            fromStatus: null,
            toStatus: "pending",
            note: null,
            details: { kind: body.kind, isEmergency: body.isEmergency },
          });
          const admins = await tx.listAdminProfileIds();
          const notified = await notifyAll(tx, admins, row.appointmentId, request.id, newRequestNotice(row.date, row.startTime, body.isEmergency));
          return {
            result: resultOf(request),
            live: [requestEvent(request, { doctorProfileId: caller.userId, patientProfileId: null }, false)],
            notified,
          };
        });
      } catch (error) {
        if (error instanceof ChangeRequestExistsError) throw new AppError(409, "CHANGE_REQUEST_EXISTS", "This visit already has an open change request");
        throw error;
      }
    },

    async list(caller: Caller, query: ListQuery) {
      const { rows, total } = await reads.list({
        doctorProfileId: caller.role === "doctor" ? caller.userId : undefined,
        status: query.status,
        emergency: query.emergency,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { requests: rows, pagination: pageInfo(query, total) };
    },

    async get(caller: Caller, id: string) {
      const detail = await reads.findDetail(id);
      if (!detail) throw notFound();
      if (caller.role === "doctor" && detail.doctor.profileId !== caller.userId) throw notFound();
      if (caller.role === "patient") {
        /* A patient sees only their own visit's request, only while they are asked to confirm or once
        they accepted, and never the reason. Before a proposal nothing is shown to them. */
        if (detail.patient.profileId !== caller.userId) throw notFound();
        if (!PATIENT_VISIBLE.includes(detail.request.status)) throw notFound();
        return patientView(detail);
      }
      if (caller.role !== "admin" && caller.role !== "doctor") throw notFound();
      return staffView(detail, caller);
    },

    /* Free times on one date for the visit's own doctor and every eligible replacement. Uses the
    doctors service, so held slots, days off and the 15-minute cutoff apply exactly as everywhere else. */
    async options(caller: Caller, id: string, date: string) {
      const detail = await reads.findDetail(id);
      if (!detail) throw notFound();
      const eligible = await reads.listEligibleDoctors(detail.doctor.specialization);
      const original = await doctors.availability(detail.doctor.id, date, caller.role);
      const replacements = [];
      for (const doctor of eligible) {
        if (doctor.id === detail.doctor.id) continue;
        const { slots } = await doctors.availability(doctor.id, date, caller.role);
        replacements.push({ doctor, slots });
      }
      return {
        date,
        timezone: deps.timeZone,
        original: { doctor: { id: detail.doctor.id, fullName: detail.doctor.fullName, specialization: detail.doctor.specialization }, slots: original.slots },
        replacements,
      };
    },

    /* An admin claims the request. Idempotent for the same admin; a takeover is logged. */
    review: (caller: Caller, id: string) =>
      step(async (tx, kit) => {
        const request = await lockRequest(tx, kit, caller, id);
        if (!BEFORE_PROPOSAL.includes(request.status)) throw notOpen();
        if (request.status === "under_review" && request.reviewerId === caller.userId) {
          return { result: resultOf(request), live: [], notified: [] };
        }
        const updated = await tx.updateRequest(id, { status: "under_review", reviewerId: caller.userId, reviewStartedAt: new Date() });
        await tx.insertEvent({
          changeRequestId: id,
          actorId: caller.userId,
          actorRole: caller.role,
          fromStatus: request.status,
          toStatus: "under_review",
          note: null,
          details: { takeover: request.reviewerId !== null },
        });
        const visit = (await tx.peek(request.appointmentId))!;
        return { result: resultOf(updated), live: [requestEvent(updated, await people(tx, request, visit.patientId), false)], notified: [] };
      }),

    /* The admin proposes a doctor, date and time. The slot is held; the patient is asked. Nothing moves. */
    async propose(caller: Caller, id: string, body: ProposeBody): Promise<StepResult> {
      try {
        return await step(async (tx, kit) => {
          const request = await lockRequest(tx, kit, caller, id, [[body.doctorId, body.date]]);
          if (!BEFORE_PROPOSAL.includes(request.status)) throw notOpen("Pull back the current proposal first");
          const visit = await tx.findForUpdate(request.appointmentId);
          if (!visit) throw notFound();
          kit.assertChangeable(visit);
          const original = await tx.findDoctorCard(request.doctorId);
          const target = await tx.findDoctorCard(body.doctorId);
          if (!original || !target || !target.isActive || (target.id !== original.id && !sameText(target.specialization, original.specialization))) {
            throw new AppError(409, "REPLACEMENT_NOT_ELIGIBLE", "Choose an active doctor with the same specialization");
          }
          if (target.id === visit.doctorId && body.date === visit.date && body.startTime === visit.startTime) {
            throw new AppError(409, "SAME_SLOT", "That is the visit's current doctor and time");
          }
          const { slot } = await kit.claimSlot(tx, target.id, body.date, body.startTime, {
            ignoreAppointmentId: target.id === visit.doctorId ? visit.appointmentId : undefined,
          });
          const now = new Date();
          const proposal: Proposal = {
            doctorId: target.id,
            date: body.date,
            startTime: slot.startTime,
            endTime: slot.endTime,
            proposedBy: caller.userId,
            proposedAt: now.toISOString(),
          };
          const updated = await tx.updateRequest(id, {
            status: "awaiting_patient_confirmation",
            proposal,
            ...(request.reviewerId ? {} : { reviewerId: caller.userId, reviewStartedAt: now }),
          });
          await tx.insertEvent({
            changeRequestId: id,
            actorId: caller.userId,
            actorRole: caller.role,
            fromStatus: request.status,
            toStatus: "awaiting_patient_confirmation",
            note: body.note ?? null,
            details: { proposal: snapshot(proposal) },
          });
          const who = await people(tx, request, visit.patientId);
          const notified = await notifyAll(
            tx,
            [who.patientProfileId],
            visit.appointmentId,
            id,
            confirmationNeededNotice(visit.date, visit.startTime, proposal.date, proposal.startTime, target.id !== visit.doctorId),
          );
          return {
            result: resultOf(updated),
            live: [
              requestEvent(updated, who, true),
              appointmentEvent(visit.appointmentId, who.doctorProfileId, who.patientProfileId),
              { type: "slots.changed", doctorId: target.id, date: proposal.date },
            ],
            notified,
          };
        });
      } catch (error) {
        if (error instanceof SlotHeldError) throw slotNotAvailable();
        throw error;
      }
    },

    /* The admin takes the proposal back before the patient answers. */
    pullBack: (caller: Caller, id: string, body: NoteBody) =>
      step(async (tx, kit) => {
        const request = await lockRequest(tx, kit, caller, id);
        if (request.status !== "awaiting_patient_confirmation") throw notOpen("There is no proposal to pull back");
        const visit = (await tx.peek(request.appointmentId))!;
        const updated = await release(tx, caller, request, { response: null }, body.note ?? null);
        const who = await people(tx, request, visit.patientId);
        const notified = await notifyAll(tx, [who.patientProfileId], visit.appointmentId, id, proposalWithdrawnNotice(visit.date, visit.startTime));
        return {
          result: resultOf(updated),
          live: [
            requestEvent(updated, who, true),
            appointmentEvent(visit.appointmentId, who.doctorProfileId, who.patientProfileId),
            { type: "slots.changed", doctorId: request.proposal!.doctorId, date: request.proposal!.date },
          ],
          notified,
        };
      }),

    /* The admin refuses. The visit is unchanged. */
    reject: (caller: Caller, id: string, body: { note: string }) =>
      step(async (tx, kit) => {
        const request = await lockRequest(tx, kit, caller, id);
        if (!OPEN.includes(request.status)) throw notOpen();
        const visit = (await tx.peek(request.appointmentId))!;
        const updated = await tx.updateRequest(id, {
          status: "rejected",
          proposal: null,
          decidedBy: caller.userId,
          decidedAt: new Date(),
          decisionNote: body.note,
        });
        await tx.insertEvent({
          changeRequestId: id,
          actorId: caller.userId,
          actorRole: caller.role,
          fromStatus: request.status,
          toStatus: "rejected",
          note: body.note,
          details: { proposal: snapshot(request.proposal) },
        });
        const who = await people(tx, request, visit.patientId);
        const hadProposal = request.proposal !== null;
        const notified = [
          ...(await notifyAll(tx, [who.doctorProfileId], visit.appointmentId, id, decidedNotice(visit.date, visit.startTime, "rejected"))),
          ...(hadProposal ? await notifyAll(tx, [who.patientProfileId], visit.appointmentId, id, proposalWithdrawnNotice(visit.date, visit.startTime)) : []),
        ];
        const live: LivePublish[] = [requestEvent(updated, who, hadProposal)];
        if (hadProposal) {
          live.push(appointmentEvent(visit.appointmentId, who.doctorProfileId, who.patientProfileId));
          live.push({ type: "slots.changed", doctorId: request.proposal!.doctorId, date: request.proposal!.date });
        }
        return { result: resultOf(updated), live, notified };
      }),

    /* The doctor takes back their own request before any proposal. */
    withdraw: (caller: Caller, id: string) =>
      step(async (tx, kit) => {
        const request = await lockRequest(tx, kit, caller, id);
        if (!BEFORE_PROPOSAL.includes(request.status)) throw notOpen("A proposal was already sent to the patient");
        const visit = (await tx.peek(request.appointmentId))!;
        const updated = await tx.updateRequest(id, { status: "withdrawn", decidedBy: caller.userId, decidedAt: new Date() });
        await tx.insertEvent({
          changeRequestId: id,
          actorId: caller.userId,
          actorRole: caller.role,
          fromStatus: request.status,
          toStatus: "withdrawn",
          note: null,
          details: null,
        });
        const admins = await tx.listAdminProfileIds();
        const notified = await notifyAll(tx, admins, visit.appointmentId, id, decidedNotice(visit.date, visit.startTime, "withdrawn"));
        return { result: resultOf(updated), live: [requestEvent(updated, await people(tx, request, visit.patientId), false)], notified };
      }),

    /* The patient accepts in the app, or the front desk records their "yes" from a phone call. Only now
    does the appointment move: old row → rescheduled, new row scheduled, history, the request approved,
    its event and every notification, all in this one transaction. */
    confirm: (caller: Caller, id: string, body: AnswerBody) =>
      step(async (tx, kit) => {
        const method = methodFor(caller, body);
        const request = await lockRequest(tx, kit, caller, id);
        if (request.status !== "awaiting_patient_confirmation" || !request.proposal) throw notOpen("There is no proposal to accept");
        const proposal = request.proposal;
        const visit = await tx.findForUpdate(request.appointmentId);
        if (!visit) throw notFound();
        const unavailable = () => new AppError(409, "PROPOSAL_UNAVAILABLE", "The proposed time is no longer available. The clinic will propose another.");
        try {
          kit.assertChangeable(visit);
        } catch {
          throw unavailable();
        }
        const actor: Actor = { userId: caller.userId, role: caller.role, approvedBy: proposal.proposedBy, changeRequestId: id };
        let moved;
        try {
          moved = await kit.reassign(tx, actor, visit, proposal, { ignoreRequestId: id });
        } catch (error) {
          if (error instanceof AppError && (error.code === "SLOT_NOT_AVAILABLE" || error.code === "DOCTOR_NOT_FOUND")) throw unavailable();
          throw error;
        }
        const now = new Date();
        const updated = await tx.updateRequest(id, {
          status: "approved",
          patientResponseBy: caller.userId,
          patientResponseAt: now,
          confirmationMethod: method,
          decidedBy: caller.userId,
          decidedAt: now,
          resultAppointmentId: moved.after.appointmentId,
        });
        await tx.insertEvent({
          changeRequestId: id,
          actorId: caller.userId,
          actorRole: caller.role,
          fromStatus: request.status,
          toStatus: "approved",
          note: body.note ?? null,
          details: { response: "accepted", method, proposal: snapshot(proposal), resultAppointmentId: moved.after.appointmentId },
        });
        const who = await people(tx, request, visit.patientId);
        const changesDoctor = proposal.doctorId !== visit.doctorId;
        const admins = await tx.listAdminProfileIds();
        const notified = [
          ...(await notifyAll(tx, [who.doctorProfileId], moved.after.appointmentId, id, decidedNotice(visit.date, visit.startTime, "approved"))),
          ...(changesDoctor ? await notifyAll(tx, [moved.doctorProfileId], moved.after.appointmentId, id, movedToYouNotice(proposal.date, proposal.startTime)) : []),
          ...(await notifyAll(tx, admins, moved.after.appointmentId, id, patientRespondedNotice(visit.date, visit.startTime, true))),
          ...(await notifyAll(tx, [who.patientProfileId], moved.after.appointmentId, id, patientReceiptNotice(proposal.date, proposal.startTime, changesDoctor))),
        ];
        const view = await kit.viewOf(tx, moved.after.appointmentId);
        return {
          result: resultOf(updated),
          live: [
            requestEvent(updated, who, true),
            appointmentEvent(visit.appointmentId, who.doctorProfileId, who.patientProfileId),
            appointmentEvent(moved.after.appointmentId, moved.doctorProfileId, who.patientProfileId),
            { type: "slots.changed", doctorId: visit.doctorId, date: visit.date },
            ...(proposal.doctorId === visit.doctorId && proposal.date === visit.date
              ? []
              : [{ type: "slots.changed" as const, doctorId: proposal.doctorId, date: proposal.date }]),
          ],
          notified,
          moved: {
            action: moved.action,
            appointment: moved.after,
            before: moved.before,
            doctorProfileId: moved.doctorProfileId,
            patientProfileId: who.patientProfileId,
            view,
            notifiedProfileIds: notified,
          },
        };
      }),

    /* The patient says no (in the app, or by phone through the front desk). The hold is released and
    the admin chooses again. The row keeps no response; the event keeps it with the proposal. */
    decline: (caller: Caller, id: string, body: AnswerBody) =>
      step(async (tx, kit) => {
        const method = methodFor(caller, body);
        const request = await lockRequest(tx, kit, caller, id);
        if (request.status !== "awaiting_patient_confirmation" || !request.proposal) throw notOpen("There is no proposal to decline");
        const visit = (await tx.peek(request.appointmentId))!;
        const updated = await release(tx, caller, request, { response: "declined", method }, body.note ?? null);
        const admins = await tx.listAdminProfileIds();
        const notified = await notifyAll(tx, admins, visit.appointmentId, id, patientRespondedNotice(visit.date, visit.startTime, false));
        const who = await people(tx, request, visit.patientId);
        return {
          result: resultOf(updated),
          live: [
            requestEvent(updated, who, true),
            appointmentEvent(visit.appointmentId, who.doctorProfileId, who.patientProfileId),
            { type: "slots.changed", doctorId: request.proposal.doctorId, date: request.proposal.date },
          ],
          notified,
        };
      }),
  };

  /* A patient answers in the app only; the front desk only records a phone answer. */
  function methodFor(caller: Caller, body: AnswerBody): "in_app" | "phone" {
    if (caller.role === "patient") {
      if (body.method) throw new AppError(400, "VALIDATION_ERROR", "Request is invalid", [{ path: "body.method", rule: "not_allowed" }]);
      return "in_app";
    }
    if (FRONT_DESK.includes(caller.role) && body.method === "phone") return "phone";
    throw new AppError(400, "VALIDATION_ERROR", "Request is invalid", [{ path: "body.method", rule: "required" }]);
  }
}

export type ChangeRequestsService = ReturnType<typeof createChangeRequestsService>;
