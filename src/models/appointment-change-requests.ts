import { sql } from "drizzle-orm";
import { boolean, check, date, index, pgTable, text, time, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { appointments } from "./appointments";
import { createdAt, updatedAt } from "./columns";
import { doctorUnavailability } from "./doctor-unavailability";
import { doctors } from "./doctors";
import { changeRequestKind, changeRequestStatus } from "./enums";
import { profiles } from "./profiles";

/* Plan 55 (sql/010). A doctor can't attend one appointment. People decide every step:

  pending → under_review (an admin claims it) → awaiting_patient_confirmation (the admin proposes a
  doctor, date and time; that slot is held) → approved (the patient accepts; only now does the
  appointment move). Or rejected (admin) / withdrawn (doctor, or the patient changed the visit).

- doctor_id is the visit's doctor when the request was made (the owner check); requested_by is their login.
- absence_id links requests opened by one time-off or emergency report.
- reason is the doctor's own words, shown to admins and that doctor only. It is never copied into
  history, notifications, live events or logs.
- one_open_change_request: at most one open request per appointment (23505 → CHANGE_REQUEST_EXISTS).
- change_request_slot_hold: a proposed slot is held while the patient decides; free-slot code also
  treats it as booked, and every path re-checks it under the doctor-day lock.
- result_appointment_id is the new appointment row the patient's acceptance created.
- The row holds the CURRENT state only. Proposal columns are set exactly while awaiting the patient
  (and kept once approved); response columns are set only on an approved request. A decline, pull-back
  or rejection clears the proposal, which releases the hold. Every proposal and every response, accepted
  or declined, with its method and actor, is kept in change_request_events (plan 55, 55a′ review).
- RLS is on, with select/insert/update policies for agentdesk_app only. No delete: it is an audit record. */
export const appointmentChangeRequests = pgTable(
  "appointment_change_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "restrict" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "restrict" }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => profiles.id),
    absenceId: uuid("absence_id").references(() => doctorUnavailability.id),
    kind: changeRequestKind("kind").notNull(),
    isEmergency: boolean("is_emergency").notNull().default(false),
    reason: text("reason").notNull(),
    suggestedDate: date("suggested_date"),
    suggestedStartTime: time("suggested_start_time"),
    status: changeRequestStatus("status").notNull().default("pending"),

    reviewerId: uuid("reviewer_id").references(() => profiles.id),
    reviewStartedAt: timestamp("review_started_at", { withTimezone: true }),

    proposedDoctorId: uuid("proposed_doctor_id").references(() => doctors.id),
    proposedDate: date("proposed_date"),
    proposedStartTime: time("proposed_start_time"),
    proposedEndTime: time("proposed_end_time"),
    proposedBy: uuid("proposed_by").references(() => profiles.id),
    proposedAt: timestamp("proposed_at", { withTimezone: true }),

    patientResponseBy: uuid("patient_response_by").references(() => profiles.id),
    patientResponseAt: timestamp("patient_response_at", { withTimezone: true }),
    /* in_app (the patient) or phone (recorded by the front desk). */
    confirmationMethod: text("confirmation_method"),

    decidedBy: uuid("decided_by").references(() => profiles.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    resultAppointmentId: uuid("result_appointment_id").references(() => appointments.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("change_requests_reason_length_check", sql`char_length(${t.reason}) between 1 and 500`),
    check("change_requests_note_length_check", sql`${t.decisionNote} is null or char_length(${t.decisionNote}) <= 500`),
    check("change_requests_suggested_time_check", sql`${t.suggestedStartTime} is null or ${t.suggestedDate} is not null`),
    check("change_requests_review_check", sql`num_nulls(${t.reviewerId}, ${t.reviewStartedAt}) in (0, 2)`),
    check(
      "change_requests_proposal_complete_check",
      sql`num_nulls(${t.proposedDoctorId}, ${t.proposedDate}, ${t.proposedStartTime}, ${t.proposedEndTime}, ${t.proposedBy}, ${t.proposedAt}) in (0, 6)`,
    ),
    check("change_requests_proposal_time_check", sql`${t.proposedEndTime} is null or ${t.proposedEndTime} > ${t.proposedStartTime}`),
    /* A proposal exists exactly while awaiting the patient, and is kept once accepted. */
    check(
      "change_requests_proposal_status_check",
      sql`(${t.proposedDoctorId} is not null) = (${t.status} in ('awaiting_patient_confirmation', 'approved'))`,
    ),
    /* The response columns describe only an accepted proposal; declines live in change_request_events. */
    check("change_requests_response_status_check", sql`(${t.patientResponseAt} is not null) = (${t.status} = 'approved')`),
    check("change_requests_approved_check", sql`${t.status} <> 'approved' or ${t.resultAppointmentId} is not null`),
    check(
      "change_requests_response_check",
      sql`num_nulls(${t.patientResponseBy}, ${t.patientResponseAt}, ${t.confirmationMethod}) in (0, 3) and (${t.confirmationMethod} is null or ${t.confirmationMethod} in ('in_app', 'phone'))`,
    ),
    check("change_requests_decided_check", sql`(${t.status} in ('approved', 'rejected', 'withdrawn')) = (${t.decidedAt} is not null)`),
    uniqueIndex("one_open_change_request")
      .on(t.appointmentId)
      .where(sql`${t.status} in ('pending', 'under_review', 'awaiting_patient_confirmation')`),
    uniqueIndex("change_request_slot_hold")
      .on(t.proposedDoctorId, t.proposedDate, t.proposedStartTime)
      .where(sql`${t.status} = 'awaiting_patient_confirmation'`),
    index("idx_change_requests_status_created").on(t.status, t.createdAt),
    index("idx_change_requests_doctor_created").on(t.doctorId, t.createdAt),
    index("idx_change_requests_absence").on(t.absenceId),
  ],
);

export type AppointmentChangeRequest = typeof appointmentChangeRequests.$inferSelect;
export type NewAppointmentChangeRequest = typeof appointmentChangeRequests.$inferInsert;
