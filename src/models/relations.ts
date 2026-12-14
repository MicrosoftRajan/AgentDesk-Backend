import { relations } from "drizzle-orm";
import { actionHistory } from "./action-history";
import { aiActions } from "./ai-actions";
import { aiConversations } from "./ai-conversations";
import { aiRequests } from "./ai-requests";
import { changeRequestEvents } from "./change-request-events";
import { appointmentChangeRequests } from "./appointment-change-requests";
import { appointments } from "./appointments";
import { doctorSchedules } from "./doctor-schedules";
import { doctorUnavailability } from "./doctor-unavailability";
import { doctors } from "./doctors";
import { emailVerificationTokens } from "./email-verification-tokens";
import { medicalRecords } from "./medical-records";
import { notifications } from "./notifications";
import { passwordResetTokens } from "./password-reset-tokens";
import { patients } from "./patients";
import { prescriptionItems, prescriptions } from "./prescriptions";
import { profiles } from "./profiles";
import { refreshTokens } from "./refresh-tokens";
import { users } from "./users";

export const usersRelations = relations(users, ({ one, many }) => ({
  profile: one(profiles),
  refreshTokens: many(refreshTokens),
  passwordResetTokens: many(passwordResetTokens),
  emailVerificationTokens: many(emailVerificationTokens),
}));

export const refreshTokensRelations = relations(refreshTokens, ({ one }) => ({
  user: one(users, { fields: [refreshTokens.userId], references: [users.id] }),
  replacedBy: one(refreshTokens, { fields: [refreshTokens.replacedById], references: [refreshTokens.id] }),
}));

export const passwordResetTokensRelations = relations(passwordResetTokens, ({ one }) => ({
  user: one(users, { fields: [passwordResetTokens.userId], references: [users.id] }),
}));

export const emailVerificationTokensRelations = relations(emailVerificationTokens, ({ one }) => ({
  user: one(users, { fields: [emailVerificationTokens.userId], references: [users.id] }),
}));

export const profilesRelations = relations(profiles, ({ one, many }) => ({
  user: one(users, { fields: [profiles.id], references: [users.id] }),
  doctor: one(doctors),
  patient: one(patients),
  bookedAppointments: many(appointments),
  requestedAiActions: many(aiActions),
  performedHistory: many(actionHistory, { relationName: "history_performed_by" }),
  approvedHistory: many(actionHistory, { relationName: "history_approved_by" }),
  notifications: many(notifications),
  /* Plan 49a: records this login uploaded. */
  uploadedRecords: many(medicalRecords),
  /* Plan 55: change requests this login sent (doctor) or decided (admin). */
  requestedChangeRequests: many(appointmentChangeRequests, { relationName: "change_request_requested_by" }),
  decidedChangeRequests: many(appointmentChangeRequests, { relationName: "change_request_decided_by" }),
  /* Plan 70c: assistant conversation state and request metrics. */
  aiConversations: many(aiConversations),
  aiRequests: many(aiRequests),
}));

export const doctorsRelations = relations(doctors, ({ one, many }) => ({
  profile: one(profiles, { fields: [doctors.profileId], references: [profiles.id] }),
  schedules: many(doctorSchedules),
  unavailability: many(doctorUnavailability),
  appointments: many(appointments),
  aiActions: many(aiActions),
  changeRequests: many(appointmentChangeRequests, { relationName: "change_request_doctor" }),
}));

export const doctorSchedulesRelations = relations(doctorSchedules, ({ one }) => ({
  doctor: one(doctors, { fields: [doctorSchedules.doctorId], references: [doctors.id] }),
}));

export const doctorUnavailabilityRelations = relations(doctorUnavailability, ({ one, many }) => ({
  doctor: one(doctors, { fields: [doctorUnavailability.doctorId], references: [doctors.id] }),
  /* Plan 55: who asked for the time off and who decided it (null for days off saved before 010). */
  requestedBy: one(profiles, {
    fields: [doctorUnavailability.requestedBy],
    references: [profiles.id],
    relationName: "absence_requested_by",
  }),
  decidedBy: one(profiles, {
    fields: [doctorUnavailability.decidedBy],
    references: [profiles.id],
    relationName: "absence_decided_by",
  }),
  changeRequests: many(appointmentChangeRequests),
  events: many(changeRequestEvents),
  notifications: many(notifications),
}));

export const patientsRelations = relations(patients, ({ one, many }) => ({
  profile: one(profiles, { fields: [patients.profileId], references: [profiles.id] }),
  appointments: many(appointments),
  aiActions: many(aiActions),
  /* Plan 49a: the patient's uploaded files. */
  medicalRecords: many(medicalRecords),
}));

export const appointmentsRelations = relations(appointments, ({ one, many }) => ({
  patient: one(patients, { fields: [appointments.patientId], references: [patients.id] }),
  doctor: one(doctors, { fields: [appointments.doctorId], references: [doctors.id] }),
  bookedBy: one(profiles, { fields: [appointments.bookedBy], references: [profiles.id] }),

  rescheduledFrom: one(appointments, {
    fields: [appointments.rescheduledFrom],
    references: [appointments.id],
  }),
  aiActions: many(aiActions),
  history: many(actionHistory),
  notifications: many(notifications),
  prescription: one(prescriptions),
  changeRequests: many(appointmentChangeRequests, { relationName: "change_request_appointment" }),
  resultOfChangeRequests: many(appointmentChangeRequests, { relationName: "change_request_result" }),
}));

/* Plan 48a: one saved prescription per appointment, one item per medicine. */
export const prescriptionsRelations = relations(prescriptions, ({ one, many }) => ({
  appointment: one(appointments, { fields: [prescriptions.appointmentId], references: [appointments.id] }),
  items: many(prescriptionItems),
}));

export const prescriptionItemsRelations = relations(prescriptionItems, ({ one }) => ({
  prescription: one(prescriptions, { fields: [prescriptionItems.prescriptionId], references: [prescriptions.id] }),
}));

export const aiActionsRelations = relations(aiActions, ({ one, many }) => ({
  requestedBy: one(profiles, { fields: [aiActions.requestedBy], references: [profiles.id] }),
  doctor: one(doctors, { fields: [aiActions.doctorId], references: [doctors.id] }),
  relatedPatient: one(patients, { fields: [aiActions.relatedPatientId], references: [patients.id] }),
  relatedAppointment: one(appointments, {
    fields: [aiActions.relatedAppointmentId],
    references: [appointments.id],
  }),
  history: one(actionHistory),
  notifications: many(notifications),
}));

export const actionHistoryRelations = relations(actionHistory, ({ one }) => ({
  aiAction: one(aiActions, { fields: [actionHistory.aiActionId], references: [aiActions.id] }),
  performedBy: one(profiles, {
    fields: [actionHistory.performedBy],
    references: [profiles.id],
    relationName: "history_performed_by",
  }),
  approvedBy: one(profiles, {
    fields: [actionHistory.approvedBy],
    references: [profiles.id],
    relationName: "history_approved_by",
  }),
  appointment: one(appointments, {
    fields: [actionHistory.appointmentId],
    references: [appointments.id],
  }),
  changeRequest: one(appointmentChangeRequests, {
    fields: [actionHistory.changeRequestId],
    references: [appointmentChangeRequests.id],
  }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  user: one(profiles, { fields: [notifications.userId], references: [profiles.id] }),
  relatedAppointment: one(appointments, {
    fields: [notifications.relatedAppointmentId],
    references: [appointments.id],
  }),
  relatedAiAction: one(aiActions, {
    fields: [notifications.relatedAiActionId],
    references: [aiActions.id],
  }),
  relatedChangeRequest: one(appointmentChangeRequests, {
    fields: [notifications.relatedChangeRequestId],
    references: [appointmentChangeRequests.id],
  }),
  relatedAbsence: one(doctorUnavailability, {
    fields: [notifications.relatedAbsenceId],
    references: [doctorUnavailability.id],
  }),
}));

/* Plan 55: a doctor's request about one appointment. Two links to appointments (the visit asked about,
and the row the patient's acceptance created), two to doctors (original, proposed) and five to profiles. */
export const appointmentChangeRequestsRelations = relations(appointmentChangeRequests, ({ one, many }) => ({
  appointment: one(appointments, {
    fields: [appointmentChangeRequests.appointmentId],
    references: [appointments.id],
    relationName: "change_request_appointment",
  }),
  resultAppointment: one(appointments, {
    fields: [appointmentChangeRequests.resultAppointmentId],
    references: [appointments.id],
    relationName: "change_request_result",
  }),
  doctor: one(doctors, {
    fields: [appointmentChangeRequests.doctorId],
    references: [doctors.id],
    relationName: "change_request_doctor",
  }),
  proposedDoctor: one(doctors, {
    fields: [appointmentChangeRequests.proposedDoctorId],
    references: [doctors.id],
    relationName: "change_request_proposed_doctor",
  }),
  absence: one(doctorUnavailability, {
    fields: [appointmentChangeRequests.absenceId],
    references: [doctorUnavailability.id],
  }),
  requestedBy: one(profiles, {
    fields: [appointmentChangeRequests.requestedBy],
    references: [profiles.id],
    relationName: "change_request_requested_by",
  }),
  reviewer: one(profiles, {
    fields: [appointmentChangeRequests.reviewerId],
    references: [profiles.id],
    relationName: "change_request_reviewer",
  }),
  proposedBy: one(profiles, {
    fields: [appointmentChangeRequests.proposedBy],
    references: [profiles.id],
    relationName: "change_request_proposed_by",
  }),
  patientResponseBy: one(profiles, {
    fields: [appointmentChangeRequests.patientResponseBy],
    references: [profiles.id],
    relationName: "change_request_response_by",
  }),
  decidedBy: one(profiles, {
    fields: [appointmentChangeRequests.decidedBy],
    references: [profiles.id],
    relationName: "change_request_decided_by",
  }),
  history: one(actionHistory),
  notifications: many(notifications),
  events: many(changeRequestEvents),
}));

/* Plan 55: the insert-only audit row of one status change (of a request or of an absence). */
export const changeRequestEventsRelations = relations(changeRequestEvents, ({ one }) => ({
  changeRequest: one(appointmentChangeRequests, {
    fields: [changeRequestEvents.changeRequestId],
    references: [appointmentChangeRequests.id],
  }),
  absence: one(doctorUnavailability, {
    fields: [changeRequestEvents.absenceId],
    references: [doctorUnavailability.id],
  }),
  actor: one(profiles, { fields: [changeRequestEvents.actorId], references: [profiles.id] }),
}));

/* Plan 49a: each uploaded record belongs to one patient and was uploaded by one login. */
export const medicalRecordsRelations = relations(medicalRecords, ({ one }) => ({
  patient: one(patients, { fields: [medicalRecords.patientId], references: [patients.id] }),
  uploadedBy: one(profiles, { fields: [medicalRecords.uploadedBy], references: [profiles.id] }),
}));

/* Plan 70c. */
export const aiConversationsRelations = relations(aiConversations, ({ one, many }) => ({
  profile: one(profiles, { fields: [aiConversations.profileId], references: [profiles.id] }),
  requests: many(aiRequests),
}));

export const aiRequestsRelations = relations(aiRequests, ({ one }) => ({
  conversation: one(aiConversations, { fields: [aiRequests.conversationId], references: [aiConversations.id] }),
  profile: one(profiles, { fields: [aiRequests.profileId], references: [profiles.id] }),
}));
