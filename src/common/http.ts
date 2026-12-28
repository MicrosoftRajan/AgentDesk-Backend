import type { Response } from "express";

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "INVALID_CREDENTIALS"
  | "EMAIL_TAKEN"
  | "PHONE_TAKEN"
  | "AUTH_INVALID_TOKEN"
  | "AUTH_INSUFFICIENT_ROLE"
  | "INVALID_REFRESH_TOKEN"
  | "INVALID_RESET_TOKEN"
  | "INVALID_VERIFICATION_TOKEN"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "DOCTOR_NOT_FOUND"
  | "DOCTOR_PROFILE_NOT_FOUND"
  | "PATIENT_NOT_FOUND"
  | "NOTIFICATION_NOT_FOUND"
  | "PATIENT_EXISTS"
  | "APPOINTMENT_NOT_FOUND"
  | "SLOT_NOT_AVAILABLE"
  | "APPOINTMENT_NOT_CHANGEABLE"
  | "APPOINTMENT_STATUS_NOT_ALLOWED"
  /* Plan 48b: the visit's prescription can't be changed now. */
  | "PRESCRIPTION_LOCKED"
  /* Plan 49b: medical record uploads. */
  | "RECORD_NOT_FOUND"
  | "RECORD_LIMIT_REACHED"
  | "RECORD_NOT_PENDING"
  | "UNSUPPORTED_FILE_TYPE"
  | "FILE_MISMATCH"
  | "STORAGE_UNAVAILABLE"
  | "STORAGE_FAILED"
  | "PAYLOAD_TOO_LARGE"
  | "AI_UNAVAILABLE"
  | "AI_SUMMARY_FAILED"
  | "AI_QUESTION_FAILED"
  /* Plan 40: staff accounts. */
  | "STAFF_NOT_FOUND"
  | "SELF_ROLE_CHANGE"
  | "LAST_ADMIN"
  | "ROLE_CHANGE_NOT_ALLOWED"
  | "INVITE_NOT_PENDING"
  | "SELF_DISABLE"
  | "ACCOUNT_DISABLED"
  /* Plan 55b: change requests. */
  | "CHANGE_REQUEST_EXISTS"
  | "CHANGE_REQUEST_NOT_FOUND"
  | "CHANGE_REQUEST_NOT_OPEN"
  | "REPLACEMENT_NOT_ELIGIBLE"
  | "SAME_SLOT"
  | "PROPOSAL_UNAVAILABLE"
  /* Plan 70d: the AI assistant. */
  | "AI_RATE_LIMITED"
  | "AI_SURFACE_NOT_AVAILABLE"
  | "CONVERSATION_NOT_FOUND"
  | "CONVERSATION_STALE"
  | "MESSAGE_IN_PROGRESS"
  | "CHOICE_NOT_OFFERED"
  /* Plan 70g: the saved appointment doesn't match the patient's draft. */
  | "COMMIT_MISMATCH"
  /* Plan 70d-2: approval cards. */
  | "DRAFT_INVALID"
  | "ACTION_NOT_FOUND"
  | "ACTION_NOT_PENDING"
  | "SELF_DECISION"
  /* Plan 79: speech-to-text. */
  | "AUDIO_EMPTY"
  | "AUDIO_UNREADABLE"
  | "AUDIO_TOO_SHORT"
  | "AUDIO_TOO_LONG"
  | "AUDIO_SILENT"
  | "ASR_UNAVAILABLE"
  | "ASR_BUSY"
  | "ASR_FAILED"
  | "ASR_TIMEOUT"
  | "INTERNAL_SERVER_ERROR";


export type ErrorDetail = { path: string; rule: string }; // where the exact error happens and define the error format

/* Other free times offered with SLOT_NOT_AVAILABLE, so the app can rebook in one tap. */
export type SlotAlternative = { startTime: string; endTime: string };

export class AppError extends Error { // Custom Error Class to extend JS Error Class
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: ErrorDetail[],
    readonly alternatives?: SlotAlternative[],
  ) {
    super(message);
    this.name = "AppError";
  }
}

const meta = () => ({ timestamp: new Date().toISOString() }); // create the current timestamp everytime when backend send the response

export function errorBody(code: ErrorCode, message: string, details?: ErrorDetail[], alternatives?: SlotAlternative[]) {
  return {
    success: false as const,
    error: { code, message, ...(details ? { details } : {}), ...(alternatives ? { alternatives } : {}) },
    meta: meta(),
  };
}

export function sendData(res: Response, status: number, data: unknown): void {
  res.status(status).json({ success: true, data, meta: meta() });
}

export function sendError(res: Response, error: AppError): void {
  res.status(error.status).json(errorBody(error.code, error.message, error.details, error.alternatives));
}
