/* Plan 55b. What each person reads about a change request. Fixed sentences written by the server:
dates and times only, never the doctor's reason or any free text. Stored as the recipient's own
notification, never logged. */
import { notificationDate } from "../../utils/notification-date";

const at = (date: string, time: string) => `${notificationDate(date)} at ${time}`;

/* To every admin when a doctor reports they can't attend a visit. */
export function newRequestNotice(date: string, time: string, urgent: boolean) {
  return {
    type: "change_request" as const,
    title: urgent ? "Urgent: a doctor can't attend a visit" : "A doctor can't attend a visit",
    message: `The visit on ${at(date, time)} needs a new doctor or time. Review the request.`,
  };
}

/* To the patient: the clinic proposes a change, and nothing moves until they answer. */
export function confirmationNeededNotice(date: string, time: string, proposedDate: string, proposedTime: string, changesDoctor: boolean) {
  return {
    type: "confirmation_needed" as const,
    title: "Please confirm a change to your visit",
    message:
      `Your doctor is unavailable for your visit on ${at(date, time)}. ` +
      `The clinic proposes ${changesDoctor ? "another doctor" : "a new time"} on ${at(proposedDate, proposedTime)}. ` +
      "Open the visit to accept or decline. Your visit stays as it is until you accept.",
  };
}

/* To the patient: the proposal was pulled back or the request rejected. */
export function proposalWithdrawnNotice(date: string, time: string) {
  return {
    type: "proposal_withdrawn" as const,
    title: "Proposed change withdrawn",
    message: `The clinic withdrew its proposed change. Your visit on ${at(date, time)} is unchanged.`,
  };
}

/* To every admin when the patient (or the front desk for them) answers. */
export function patientRespondedNotice(date: string, time: string, accepted: boolean) {
  return {
    type: "patient_responded" as const,
    title: accepted ? "Patient accepted the change" : "Patient declined the change",
    message: accepted
      ? `The visit on ${at(date, time)} has been moved.`
      : `The proposal for the visit on ${at(date, time)} was declined. Choose another option.`,
  };
}

export type Decision = "approved" | "rejected" | "withdrawn" | "visit_changed";

/* To the requesting doctor (and admins, for a visit the patient changed themselves). */
export function decidedNotice(date: string, time: string, decision: Decision) {
  const text: Record<Decision, { title: string; message: string }> = {
    approved: { title: "Your visit was reassigned", message: `The patient accepted the change for the visit on ${at(date, time)}.` },
    rejected: { title: "Change request rejected", message: `Your request for the visit on ${at(date, time)} was rejected. The visit is unchanged.` },
    withdrawn: { title: "Change request withdrawn", message: `The request for the visit on ${at(date, time)} was withdrawn.` },
    visit_changed: {
      title: "Change request closed",
      message: `The visit on ${at(date, time)} was cancelled or moved, so its change request was closed.`,
    },
  };
  return { type: "change_request_decided" as const, ...text[decision] };
}

/* To the replacement doctor once the patient accepts. */
export function movedToYouNotice(date: string, time: string) {
  return {
    type: "reassigned" as const,
    title: "A visit was moved to you",
    message: `You have a new visit on ${at(date, time)}.`,
  };
}

/* To the patient after they accept: a receipt. */
export function patientReceiptNotice(date: string, time: string, changesDoctor: boolean) {
  return {
    type: changesDoctor ? ("reassigned" as const) : ("rescheduled" as const),
    title: "Your visit was changed",
    message: `Your visit is now on ${at(date, time)}${changesDoctor ? " with another doctor" : ""}.`,
  };
}
