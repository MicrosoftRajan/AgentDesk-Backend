/* What the appointments API returns. No shape includes profile or user IDs, phone numbers,
appointments.notes, or anything from the login tables. */
import type { ActionType, AppointmentStatus, ChangeRequestStatus, UserRole } from "../../models/enums";

/* The verified identity from the access token. Never built from request data. */
export type Caller = { userId: string; role: UserRole };

export type AppointmentView = {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  reason: string | null;
  /* The appointment this one replaced, when it came from a reschedule. */
  rescheduledFrom: string | null;
  doctor: { id: string; fullName: string; specialization: string };
  /* Staff only; a patient already knows who they are. */
  patient?: { id: string; fullName: string };
  /* Plan 55b: the clinic's open change request for this visit, on single and list reads. Never the
  doctor's reason. Absent on the response of a write. */
  pendingChange?: PendingChange | null;
};

/* Plan 55b. proposed is set only while the patient is asked to confirm. */
export type PendingChange = {
  requestId: string;
  status: ChangeRequestStatus;
  proposed: { doctorName: string; specialization: string; date: string; startTime: string; endTime: string } | null;
  changesDoctor: boolean;
  changesTime: boolean;
};

/* What a history row and the after-commit hooks are told about an appointment: IDs, date, times,
status. Never the reason, names or phone numbers. */
export type AppointmentState = {
  appointmentId: string;
  patientId: string;
  doctorId: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  rescheduledFrom: string | null;
};

/* The result of a committed change: enough to publish live events and notify, without a re-read. */
export type CommittedChange = {
  action: ActionType;
  appointment: AppointmentState;
  before: AppointmentState | null;
  /* Login IDs used only to route live events; never sent to the app. */
  doctorProfileId: string | null;
  patientProfileId: string | null;
  /* The response, read inside the transaction before commit. */
  view: AppointmentView;
  /* Plan 39b: logins that got a notification row in this transaction (told live after commit). */
  notifiedProfileIds?: readonly string[];
  /* Plan 55b: change requests this change withdrew (a patient or the front desk changed the visit). */
  changedRequests?: ReadonlyArray<{ requestId: string; doctorProfileId: string | null; patientProfileId: string | null }>;
  /* Plan 55b: held slots this change released, as doctor days. */
  releasedSlots?: ReadonlyArray<{ doctorId: string; date: string }>;
};
