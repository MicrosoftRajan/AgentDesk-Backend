/* Plan 98: which model reads the patients' messages. Cohere unless AI_PATIENT_PROVIDER=local.

The same refusals as for staff: no production, no speech-to-text next to it, only a database on this
computer. Staff and patients can't both be on the local model: it does one request at a time, so patients
could keep the front desk waiting, and two alternating prompts would be read again every time. */
import { EnvValidationError } from "./env";
import { parseProviderEnv, type ProviderEnv } from "./staff-provider-env";

export type PatientProviderEnv = ProviderEnv;

export function parsePatientProviderEnv(source: Record<string, string | undefined>): PatientProviderEnv {
  const env = parseProviderEnv("AI_PATIENT_PROVIDER", source);
  if (env.provider === "local" && source.AI_STAFF_PROVIDER?.trim() === "local") throw new EnvValidationError(["AI_STAFF_PROVIDER and AI_PATIENT_PROVIDER can't both be local: the local model does one request at a time"]);
  return env;
}
