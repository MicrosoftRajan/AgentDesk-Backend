/* What the prescriptions API returns (plan 48b). No shape includes login or profile IDs, the
patient's name or contact details, medical notes, or the visit reason. A prescription is always an
explicitly saved one: drafts never reach the server. */
import type { AppointmentStatus, UserRole } from "../../models/enums";

/* The verified identity from the access token. Never built from request data. */
export type Caller = { userId: string; role: UserRole };

export type Medicine = {
  medicine: string;
  dose: string;
  frequency: string;
  duration: string;
  instructions: string | null;
};

export type PrescriptionView = {
  /* The visit it was written at, so the app can open it. */
  appointmentId: string;
  visit: { date: string; startTime: string; endTime: string; status: AppointmentStatus };
  doctor: { fullName: string; specialization: string };
  /* The last explicit save. */
  savedAt: string;
  medicines: Medicine[];
};

/* Who a read is limited to. The limit is part of each SQL statement, never a check after it. */
export type PrescriptionScope =
  /* doctors.profile_id = the caller's login: the doctor's own visits only */
  | { kind: "doctor"; profileId: string }
  /* patients.profile_id = the caller's login: the patient's own visits only */
  | { kind: "patient"; profileId: string };

/* What the before/after snapshot in action_history holds for one save. */
export type PrescriptionSnapshot = { appointmentId: string; savedAt: string; medicines: Medicine[] };
