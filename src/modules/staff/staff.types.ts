import type { UserRole } from "../../models/enums";

/* Plan 40: staff accounts, managed by admins only. */

/* The roles an admin can give when adding someone. Patients sign themselves up. */
export const STAFF_ROLES = ["admin", "receptionist", "doctor"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/* The only role changes allowed (Q1): admin ↔ receptionist. Doctors keep their doctor record and
patients their patient record, so their roles are never switched here. */
export const SWITCHABLE_ROLES = ["admin", "receptionist"] as const;
export type SwitchableRole = (typeof SWITCHABLE_ROLES)[number];

/* An invited account has this unusable password hash until the person sets a password from the
link. verifyPassword() can never accept it, so the account cannot sign in before then. */
export const INVITE_PENDING_HASH = "!invite-pending:no-password-set";

/* Invitation links stay valid for 72 hours (Q2). An ordinary password reset stays at 15 minutes. */
export const INVITE_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;

export type StaffMember = {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  role: UserRole;
  /* true until the person sets a password from the invitation link. */
  invitePending: boolean;
  /* Plan 82: an admin has disabled this account. */
  disabled: boolean;
  emailVerified: boolean;
  /* doctors.id for doctor accounts, so the app can link to the doctor's page. */
  doctorId: string | null;
  createdAt: string;
};

export type DoctorDetails = {
  specialization: string;
  qualification: string;
  experienceYears: number;
  consultationFee: number;
};

export type Caller = { userId: string; role: UserRole };
