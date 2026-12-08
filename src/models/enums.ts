import { pgEnum } from "drizzle-orm/pg-core";

export const userRole = pgEnum("user_role", ["admin", "receptionist", "doctor", "patient"]);

export const gender = pgEnum("gender", ["male", "female", "other"]);

export const appointmentStatus = pgEnum("appointment_status", [
  "scheduled",
  "completed",
  "cancelled",
  "no_show",
  "rescheduled",
  /* Plan 39a (sql/004): the doctor has started today's visit. Still holds the slot. */
  "in_consultation",
]);

/* book / reschedule / cancel are the booking actions (and the only ones an AI card may carry: CHECK
ai_actions_booking_actions_only). Plan 39a (sql/004) adds the doctor's visit-status changes for history rows;
plan 48a (sql/007) adds 'prescribe' for each saved prescription; plan 49a (sql/008) adds 'upload_record' and
'delete_record' for patients' medical record files. */
export const actionType = pgEnum("action_type", [
  "book",
  "reschedule",
  "cancel",
  "start_consultation",
  "complete",
  "mark_no_show",
  "prescribe",
  "upload_record",
  "delete_record",
  /* Plan 55 (sql/010): an admin-approved change moved the visit to another doctor. */
  "reassign",
]);

/* The actions an AI approval card may carry. */
export const BOOKING_ACTIONS = ["book", "reschedule", "cancel"] as const;

export const actionStatus = pgEnum("action_status", ["pending", "approved", "rejected", "expired"]);

export const notificationType = pgEnum("notification_type", [
  "booked",
  "rescheduled",
  "cancelled",
  "reminder",
  "action_pending",
  /* Plan 39b (sql/005): the doctor marked the patient's visit completed. */
  "completed",
  /* Plan 55 (sql/010). Admins: a doctor can't attend a visit or asks for time off (change_request), the
  patient answered (patient_responded). Doctor: the decision (change_request_decided). Patient: a change
  to accept or decline (confirmation_needed), the proposal was pulled back (proposal_withdrawn). Patient
  and replacement doctor: the visit now has another doctor (reassigned). */
  "change_request",
  "change_request_decided",
  "confirmation_needed",
  "patient_responded",
  "reassigned",
  "proposal_withdrawn",
]);

/* Plan 55 (sql/010). What the doctor would prefer, and where a request is in its life:
pending → under_review → awaiting_patient_confirmation → approved, or rejected / withdrawn. An admin
proposes, the patient confirms; nothing expires or changes automatically. */
export const changeRequestKind = pgEnum("change_request_kind", ["replace_doctor", "reschedule"]);
export const changeRequestStatus = pgEnum("change_request_status", [
  "pending",
  "under_review",
  "awaiting_patient_confirmation",
  "approved",
  "rejected",
  "withdrawn",
]);
/* The statuses in which a request is still open (one per appointment, by one_open_change_request). */
export const OPEN_CHANGE_REQUEST_STATUSES = ["pending", "under_review", "awaiting_patient_confirmation"] as const;

/* Plan 55 (sql/010): doctor_unavailability rows. Leave is whole days, blocked time is a window on one
date, an emergency may be either. Approved rows block free times; a pending emergency does too. Every
day off saved before 010 is approved leave. */
export const absenceKind = pgEnum("absence_kind", ["leave", "blocked_time", "emergency"]);
export const absenceStatus = pgEnum("absence_status", ["pending", "approved", "rejected", "withdrawn"]);

/* Plan 49a (sql/008): what kind of document a patient uploaded, and the upload lifecycle
(pending → ready; ready → deleting → removed). Only 'ready' records are ever shown. */
export const medicalRecordType = pgEnum("medical_record_type", [
  "blood_test",
  "imaging",
  "outside_prescription",
  "discharge_summary",
  "other",
]);

export const medicalRecordStatus = pgEnum("medical_record_status", ["pending", "ready", "deleting"]);

export type UserRole = (typeof userRole.enumValues)[number];
export type Gender = (typeof gender.enumValues)[number];
export type AppointmentStatus = (typeof appointmentStatus.enumValues)[number];
export type ActionType = (typeof actionType.enumValues)[number];
export type ActionStatus = (typeof actionStatus.enumValues)[number];
export type NotificationType = (typeof notificationType.enumValues)[number];
export type MedicalRecordType = (typeof medicalRecordType.enumValues)[number];
export type MedicalRecordStatus = (typeof medicalRecordStatus.enumValues)[number];
export type ChangeRequestKind = (typeof changeRequestKind.enumValues)[number];
export type ChangeRequestStatus = (typeof changeRequestStatus.enumValues)[number];
export type AbsenceKind = (typeof absenceKind.enumValues)[number];
export type AbsenceStatus = (typeof absenceStatus.enumValues)[number];
