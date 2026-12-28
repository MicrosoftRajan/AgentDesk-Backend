/* Plans 91, 98 and 99: the only place that turns AI_STAFF_PROVIDER, AI_PATIENT_PROVIDER and AI_DOCTOR_PROVIDER
into a provider.
There is no fallback: when the local model fails, nothing is sent to Cohere. */
import type { DoctorProviderEnv } from "../../config/doctor-provider-env";
import type { PatientProviderEnv } from "../../config/patient-provider-env";
import type { StaffProviderEnv } from "../../config/staff-provider-env";
import { createLocalProvider } from "./local.adapter";
import { oneAtATime } from "./one-at-a-time";
import type { LlmProvider } from "./provider";
import { CircuitBreaker, withResilience } from "./resilience";

/* Plan 93, the safety lock. While it is false, a draft from the local model gets no send token and isn't
saved as a draft, so it can never become an approval card or a changed appointment. A constant and not a
setting on purpose: it may only become true in a later plan the owner approves, after every wrong-patient
case is closed. */
export const LOCAL_DRAFTS_CAN_BE_SENT = false as boolean;

/* Plan 98, the lock for patients. Theirs has to be another one: a patient's draft never had a token, the app
shows Confirm for any draft. While this is false, the app gets the sentence without the draft, so there is no
Confirm button. Also a constant on purpose: lifting it needs its own plan and the owner's approval. */
export const LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED = false as boolean;

export type LocalExtraction = {
  provider: LlmProvider;
  breaker: Pick<CircuitBreaker, "state">;
  maxTokens: number;
  temperature: number;
};
export type StaffExtraction = LocalExtraction & { draftsCanBeSent: boolean };
export type PatientExtraction = LocalExtraction & { draftsCanBeConfirmed: boolean };

/* Undefined for Cohere: the staff assistant then works exactly as before. */
export function createStaffExtraction(env: StaffProviderEnv, fetchImpl?: typeof fetch): StaffExtraction | undefined {
  return env.provider === "cohere" ? undefined : { ...createLocal(env, fetchImpl), draftsCanBeSent: LOCAL_DRAFTS_CAN_BE_SENT };
}

/* The same for patients. */
export function createPatientExtraction(env: PatientProviderEnv, fetchImpl?: typeof fetch): PatientExtraction | undefined {
  return env.provider === "cohere" ? undefined : { ...createLocal(env, fetchImpl), draftsCanBeConfirmed: LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED };
}

/* And for the doctor's Ask AI, which has no drafts and so no lock: it can only show lines of the record. */
export function createDoctorLocal(env: DoctorProviderEnv, fetchImpl?: typeof fetch): LocalExtraction | undefined {
  return env.provider === "cohere" ? undefined : createLocal(env, fetchImpl);
}

function createLocal(env: Extract<StaffProviderEnv, { provider: "local" }>, fetchImpl?: typeof fetch): LocalExtraction {
  const { maxTokens, temperature, ...settings } = env.local;
  const breaker = new CircuitBreaker();
  /* One call per message: a second one would only double the load on a slow or busy model. */
  const provider = withResilience(oneAtATime(createLocalProvider(settings, fetchImpl)), { breaker, retry: false });
  return { provider, breaker, maxTokens, temperature };
}

/* For the start-up log: features and provider names, no setting's value. */
export const describeProviders = (staff: StaffProviderEnv, cohere: boolean, patients: PatientProviderEnv = { provider: "cohere" }, doctors: DoctorProviderEnv = { provider: "cohere" }): string => {
  const off = cohere ? "cohere" : "off";
  return `[ai] staff assistant: ${staff.provider === "local" ? "local (development only, drafts can't be sent)" : off}; patient assistant: ${patients.provider === "local" ? "local (development only, drafts can't be confirmed)" : off}; doctor summary: ${doctors.provider === "local" ? "local (development only)" : off}`;
};
