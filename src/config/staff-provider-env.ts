/* Plan 91: which model reads the front desk's messages. Cohere unless AI_STAFF_PROVIDER=local.

Only the staff assistant. Patients (patient-provider-env.ts) and the doctor's Ask AI (doctor-provider-env.ts)
have their own settings, which is why this isn't called AI_PROVIDER. "local" is for development with made-up data:
the server refuses to start with it in production, next to whisper-server (this Mac can't hold both models),
and with a database that isn't on this computer (plan 93: the hosted one holds real records). A tunnel to another machine can't be
recognised here, so don't point one at real data. */
import { EnvValidationError } from "./env";
import { parseLocalLlmEnv, type LocalLlmEnv } from "./local-llm-env";

export type ProviderEnv = { provider: "cohere" } | { provider: "local"; local: LocalLlmEnv };
export type StaffProviderEnv = ProviderEnv;

/* 127.0.0.1 or [::1], as written. "localhost" can be pointed elsewhere by a hosts file, and pg lets a
"host" parameter replace the address. */
function isOnThisComputer(databaseUrl: string | undefined): boolean {
  if (databaseUrl === undefined || !URL.canParse(databaseUrl)) return false;
  const url = new URL(databaseUrl);
  const params = [...url.searchParams.keys()].map((k) => k.toLowerCase());
  return (url.hostname === "127.0.0.1" || url.hostname === "[::1]") && !params.some((k) => k.startsWith("host"));
}

export const parseStaffProviderEnv = (source: Record<string, string | undefined>): StaffProviderEnv => parseProviderEnv("AI_STAFF_PROVIDER", source);

/* The same checks for every setting. LOCAL_LLM_* is read only when it is needed. Messages name the setting,
never its value. */
export function parseProviderEnv(setting: "AI_STAFF_PROVIDER" | "AI_PATIENT_PROVIDER" | "AI_DOCTOR_PROVIDER", source: Record<string, string | undefined>): ProviderEnv {
  const read = (name: string) => source[name]?.trim() || undefined;
  const provider = read(setting) ?? "cohere";
  if (provider === "cohere") return { provider };
  if (provider !== "local") throw new EnvValidationError([`${setting} must be cohere or local`]);

  const issues: string[] = [];
  if (read("NODE_ENV") === "production") issues.push(`${setting}=local is for development only and is refused when NODE_ENV is production`);
  if (read("ASR_URL") !== undefined) issues.push(`${setting}=local can't be used together with ASR_URL: the two models must not run at the same time on this computer`);
  if (!isOnThisComputer(read("DATABASE_URL"))) issues.push(`${setting}=local needs a DATABASE_URL on this computer (127.0.0.1 or [::1]) with made-up data`);
  let local: LocalLlmEnv | undefined;
  try {
    local = parseLocalLlmEnv(source);
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
    issues.push(...error.issues);
  }
  if (issues.length > 0 || !local) throw new EnvValidationError(issues);
  return { provider, local };
}
