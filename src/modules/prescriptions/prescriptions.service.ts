/* Plan 48b: prescriptions written during a consultation.

Ownership (both checked inside the SQL; anything else is "not found", the same as a missing visit):
- doctor: only visits where doctors.profile_id = the caller's login;
- patient: only visits where patients.profile_id = the caller's login.

A save is one database transaction, retried from the start on a deadlock:
  1. lock the doctor's own visit row (FOR UPDATE), which also waits for any status change in flight
  2. check the edit rule against the locked status (prescriptionRefusal)
  3. read the current list (the "before" snapshot)
  4. create the prescription or stamp saved_at
  5. delete the old items, insert the new list
  6. insert the action_history row (prescribe) with the before and after lists
  7. read the response
Either all of it commits or none of it does. The live event is published only after commit, and a
failure to publish never fails the saved change. No medicine text, notes or names are logged. */
import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import type { AppointmentStatus } from "../../models/enums";
import { clinicNow } from "../../utils/clinic-time";
import type { LiveHub } from "../live/live.hub";
import type { PrescriptionsRepository, PrescriptionsTx, VisitRow } from "./prescriptions.repository";
import type { Caller, Medicine, PrescriptionScope, PrescriptionView } from "./prescriptions.types";
import type { ListPrescriptionsQuery, SavePrescriptionBody } from "./prescriptions.validation";

export type PrescriptionsServiceDeps = {
  repo: PrescriptionsRepository;
  clock: () => Date;
  timeZone: string;
  live?: { hub: LiveHub };
};

/* Total tries for a transaction that Postgres aborts as a deadlock victim (same as appointments). */
export const DEADLOCK_ATTEMPTS = 3;

/* Fixed sentence: no names or medicine text in the description column. */
export const PRESCRIBE_DESCRIPTION = "Prescription saved by doctor";

/* Why the visit's prescription can't be changed now, or null when it can. Pure, so it's unit-tested.
- In consultation: yes, whatever the date (a consultation left open overnight can still be finished).
- Completed: only on the visit's own day (clinic time).
- Anything else (scheduled, no-show, cancelled, rescheduled): no. */
export function prescriptionRefusal(visit: { status: AppointmentStatus; date: string }, today: string): string | null {
  if (visit.status === "in_consultation") return null;
  if (visit.status === "completed") {
    return visit.date === today ? null : "A completed visit's prescription can be changed only on the day of the visit";
  }
  if (visit.status === "scheduled") return "Start the consultation before writing a prescription";
  return "This visit's prescription can't be changed";
}

const notFound = () => new AppError(404, "APPOINTMENT_NOT_FOUND", "Appointment not found");

function scopeFor(caller: Caller): PrescriptionScope | undefined {
  if (caller.role === "doctor") return { kind: "doctor", profileId: caller.userId };
  if (caller.role === "patient") return { kind: "patient", profileId: caller.userId };
  return undefined;
}

export function createPrescriptionsService(deps: PrescriptionsServiceDeps) {
  const { repo, clock, timeZone } = deps;
  const today = () => clinicNow(clock(), timeZone).date;

  async function run<T>(fn: (tx: PrescriptionsTx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await repo.transaction(fn);
      } catch (error) {
        if (errorCode(error) !== "40P01" || attempt >= DEADLOCK_ATTEMPTS) throw error;
      }
    }
  }

  /* After commit only. IDs only on the wire; never fails the request. */
  function announce(visit: VisitRow) {
    try {
      deps.live?.hub.publish({
        type: "prescriptions.changed",
        appointmentId: visit.appointmentId,
        doctorProfileId: visit.doctorProfileId,
        patientProfileId: visit.patientProfileId,
      });
    } catch (error) {
      console.error(`Live publish prescriptions.changed failed: ${errorCode(error)}`);
    }
  }

  return {
    /* One visit's saved prescription (null when none is saved yet). Doctors also learn whether they
    may edit it now, so the screen never offers a save the server would refuse. */
    async getForVisit(caller: Caller, appointmentId: string): Promise<{ prescription: PrescriptionView | null; canEdit?: boolean }> {
      const scope = scopeFor(caller);
      if (!scope) throw notFound();
      const visit = await repo.findVisit(appointmentId, scope);
      if (!visit) throw notFound();
      const prescription = (await repo.findView(appointmentId, scope)) ?? null;
      if (scope.kind === "patient") return { prescription };
      return { prescription, canEdit: prescriptionRefusal(visit, today()) === null };
    },

    /* The patient's own saved prescriptions, newest visit first. */
    async listMine(caller: Caller, query: ListPrescriptionsQuery) {
      if (caller.role !== "patient") throw notFound();
      const { rows, total } = await repo.list({
        scope: { kind: "patient", profileId: caller.userId },
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { prescriptions: rows, pagination: pageInfo(query, total) };
    },

    /* Earlier prescriptions for the medical record: this doctor's own visits with that patient only. */
    async listForPatient(caller: Caller, patientId: string, query: ListPrescriptionsQuery) {
      if (caller.role !== "doctor") throw notFound();
      const { rows, total } = await repo.list({
        scope: { kind: "doctor", profileId: caller.userId },
        patientId,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { prescriptions: rows, pagination: pageInfo(query, total) };
    },

    /* Doctor only (the route checks the role; this checks ownership and the edit rule). */
    async save(caller: Caller, appointmentId: string, body: SavePrescriptionBody) {
      if (caller.role !== "doctor") throw notFound();
      const medicines: Medicine[] = body.medicines.map((m) => ({
        medicine: m.medicine,
        dose: m.dose,
        frequency: m.frequency,
        duration: m.duration,
        instructions: m.instructions ?? null,
      }));
      const { visit, view } = await run(async (tx) => {
        const visit = await tx.lockVisitForDoctor(appointmentId, caller.userId);
        if (!visit) throw notFound();
        const refusal = prescriptionRefusal(visit, today());
        if (refusal) throw new AppError(409, "PRESCRIPTION_LOCKED", refusal);
        const existing = await tx.findPrescription(appointmentId);
        const savedAt = clock();
        const id = await tx.upsertPrescription(appointmentId, existing?.id, savedAt);
        await tx.replaceItems(id, medicines);
        await tx.insertHistory({
          performedBy: caller.userId,
          appointmentId,
          beforeState: existing ? { appointmentId, savedAt: existing.savedAt, medicines: existing.medicines } : null,
          afterState: { appointmentId, savedAt: savedAt.toISOString(), medicines },
          description: PRESCRIBE_DESCRIPTION,
        });
        const view = await tx.view(appointmentId);
        if (!view) throw new Error("Saved prescription could not be read back");
        return { visit, view };
      });
      announce(visit);
      return { prescription: view, canEdit: true };
    },
  };
}

export type PrescriptionsService = ReturnType<typeof createPrescriptionsService>;
