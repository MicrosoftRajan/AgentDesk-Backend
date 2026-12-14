/* What happens after an appointment change commits: live events (IDs only), then the notifier. Shared
by the appointments API and the approval-card flow (plan 70d-2), so an approved card is announced
exactly like a direct change. A failure is logged by error code only and never undoes or fails the
saved change. */
import { errorCode } from "../../common/error-code";
import type { LiveHub } from "../live/live.hub";
import type { CommittedChange } from "./appointments.types";

/* Called after a change commits. Push and WhatsApp/SMS plug in here in a later plan. A failure is
logged by code only and never undoes or fails the saved change. */
export type AppointmentNotifier = { afterCommit(change: CommittedChange): Promise<void> | void };

/* Runs one post-commit step. A failure is logged by error code only and never reaches the caller,
so every other step still runs and the saved change still returns success. */
export function safely(label: string, step: () => void) {
  try {
    step();
  } catch (error) {
    console.error(`${label} failed: ${errorCode(error)}`);
  }
}

export function createChangeAnnouncer(deps: { live?: { hub: LiveHub }; notifier?: AppointmentNotifier }) {
  return function announceChange(change: CommittedChange) {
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
  };
}
