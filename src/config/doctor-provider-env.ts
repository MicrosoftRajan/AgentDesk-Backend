/* Plan 99: which model the doctor's Ask AI uses. Cohere unless AI_DOCTOR_PROVIDER=local.

The same refusals as for staff: no production, no speech-to-text next to it, only a database on this
computer. The local model does one request at a time, so only one of staff, patients and doctors may use it.
The patient setting refuses staff + patients; this one refuses doctors + either of them. */
import { EnvValidationError } from "./env";
import { parseProviderEnv, type ProviderEnv } from "./staff-provider-env";

export type DoctorProviderEnv = ProviderEnv;

export function parseDoctorProviderEnv(source: Record<string, string | undefined>): DoctorProviderEnv {
  const env = parseProviderEnv("AI_DOCTOR_PROVIDER", source);
  if (env.provider === "local") {
    const others = (["AI_STAFF_PROVIDER", "AI_PATIENT_PROVIDER"] as const).filter((name) => source[name]?.trim() === "local");
    if (others.length > 0) throw new EnvValidationError([`AI_DOCTOR_PROVIDER can't be local together with ${others.join(" or ")}: the local model does one request at a time`]);
  }
  return env;
}
