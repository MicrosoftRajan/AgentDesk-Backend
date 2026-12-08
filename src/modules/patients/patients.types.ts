/* What the patients API returns. No shape ever includes profile_id, user IDs, emails of the
login account, password hashes or token hashes. `medicalNotes` is present only for a related
doctor or an admin (see prompts/19). */
import type { AppointmentStatus, Gender, UserRole } from "../../models/enums";

/* The verified identity from the access token. Never built from request data. */
export type Caller = { userId: string; role: UserRole };

export type PatientView = {
  id: string;
  fullName: string;
  phone: string;
  email: string | null;
  dateOfBirth: string;
  gender: Gender;
  address: string | null;
  /* True when the record is linked to a patient login; false for a walk-in. */
  hasLogin: boolean;
  createdAt: Date;
  updatedAt: Date;
  medicalNotes?: string | null;
};

/* The full row as the repository reads it. The service decides which fields leave the server. */
export type PatientRecord = Omit<PatientView, "medicalNotes"> & { medicalNotes: string | null };

/* Search results: just enough to pick the right person at the desk. */
export type PatientSummary = Pick<PatientView, "id" | "fullName" | "phone" | "dateOfBirth">;

export type PatientAppointmentView = {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  reason: string | null;
  doctor: { id: string; fullName: string; specialization: string };
};
