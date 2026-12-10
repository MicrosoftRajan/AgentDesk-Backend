

/* This is the main entry point of the application. */

import { createDatabase } from "./config/database";
import { assertSchemaReady, SchemaOutdatedError } from "./config/schema-check";
import { errorCode } from "./common/error-code";
import { EnvValidationError, parseAuthEnv, parseEnv, type AuthEnv, type Env } from "./config/env";
import { createDrizzleAuthRepository } from "./modules/auth/auth.repository";
import { deferWithSetImmediate } from "./modules/auth/auth.service";
import { createDrizzleAppointmentsRepository } from "./modules/appointments/appointments.repository";
import { createDrizzleDoctorsRepository } from "./modules/doctors/doctors.repository";
import { createLiveHub } from "./modules/live/live.hub";
import { createDrizzlePatientsRepository } from "./modules/patients/patients.repository";
import { createDrizzleNotificationsRepository } from "./modules/notifications/notifications.repository";
import { createDrizzlePrescriptionsRepository } from "./modules/prescriptions/prescriptions.repository";
import { createDrizzleMedicalRecordsRepository } from "./modules/medical-records/medical-records.repository";
import { createMedicalRecordsService } from "./modules/medical-records/medical-records.service";
import { createSupabaseStorage, unavailableStorage } from "./modules/medical-records/medical-records.storage";
import { startServer } from "./server";
import { withExtraOrigins } from "./common/cors";
import { createResendSender } from "./services/email.service";
import { createCohereSummarizer } from "./services/cohere";
import { createDrizzleSummaryAuditRepository } from "./modules/ai/summary-audit.repository";
import { createDrizzleStaffRepository } from "./modules/staff/staff.repository";
import { createDrizzleFavouritesRepository } from "./modules/favourites/favourites.repository";
import { createDrizzleChangeRequestsRepository } from "./modules/change-requests/change-requests.repository";

let env: Env;
let authEnv: AuthEnv;

try {
  const issues: string[] = [];
  const attempt = <T>(parse: () => T): T | undefined => {
    try {
      return parse();
    } catch (error) {
      if (!(error instanceof EnvValidationError)) throw error;
      issues.push(...error.issues);
      return undefined;
    }
  };
  const parsedEnv = attempt(() => parseEnv(process.env));
  const parsedAuthEnv = attempt(() => parseAuthEnv(process.env));
  if (issues.length > 0 || !parsedEnv || !parsedAuthEnv) throw new EnvValidationError(issues);
  env = parsedEnv;
  authEnv = parsedAuthEnv;
} catch (error) {
  if (!(error instanceof EnvValidationError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const database = createDatabase(env);

// Plan 49b: the private records bucket, reached only from here. No settings → uploads answer 503.
const recordStorage =
  env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
    ? createSupabaseStorage({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY })
    : unavailableStorage;
const medicalRecords = {
  repo: createDrizzleMedicalRecordsRepository(database.db),
  storage: recordStorage,
  clock: () => new Date(),
  timeZone: env.CLINIC_TIMEZONE,
};
// Finishes uploads that never completed and deletes whose clean-up failed (every 15 minutes).
if (recordStorage !== unavailableStorage) {
  const sweeper = createMedicalRecordsService(medicalRecords);
  setInterval(() => void sweeper.sweep(), 15 * 60 * 1000).unref();
}

const emailSender = createResendSender({ apiKey: authEnv.RESEND_API_KEY, from: authEnv.EMAIL_FROM });

// Plan 55b: refuse to start on a schema older than migration 010 (read-only catalog check).
void assertSchemaReady(database.db).then(
  () => start(),
  (error: unknown) => {
    // Only our own fixed message, or an error code: never a connection string or row data.
    console.error(error instanceof SchemaOutdatedError ? error.message : `Database schema check failed: ${errorCode(error)}`);
    void database.close().finally(() => process.exit(1));
  },
);

function start() {
startServer(env, [{ name: "database pool", run: database.close }], {
  auth: {
    repo: createDrizzleAuthRepository(database.db),
    email: emailSender,
    settings: {
      jwtSecret: authEnv.JWT_SECRET,
      accessTokenTtlSeconds: authEnv.ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlDays: authEnv.REFRESH_TOKEN_TTL_DAYS,
      frontendUrl: authEnv.FRONTEND_URL,
      appScheme: authEnv.APP_SCHEME,
    },
    clock: () => new Date(),
    defer: deferWithSetImmediate,
  },
  doctors: {
    repo: createDrizzleDoctorsRepository(database.db),
    clock: () => new Date(),
    timeZone: env.CLINIC_TIMEZONE,
  },
  patients: {
    repo: createDrizzlePatientsRepository(database.db),
    clock: () => new Date(),
    timeZone: env.CLINIC_TIMEZONE,
    // Plan 39e: no key → the summary route answers 503 and the app shows "not available yet".
    summary: {
      audit: createDrizzleSummaryAuditRepository(database.db),
      summarizer: env.COHERE_API_KEY
        ? createCohereSummarizer({ apiKey: env.COHERE_API_KEY, model: env.COHERE_MODEL })
        : undefined,
      model: env.COHERE_MODEL,
      clock: () => new Date(),
    },
  },
  appointments: {
    repo: createDrizzleAppointmentsRepository(database.db),
    clock: () => new Date(),
    timeZone: env.CLINIC_TIMEZONE,
  },
  // Plan 55b: needs sql/010 (the startup schema check refuses to start without it).
  changeRequests: {
    appointmentsRepo: createDrizzleAppointmentsRepository(database.db),
    changeRequestsRepo: createDrizzleChangeRequestsRepository(database.db),
    doctorsRepo: createDrizzleDoctorsRepository(database.db),
    clock: () => new Date(),
    timeZone: env.CLINIC_TIMEZONE,
  },
  notifications: { repo: createDrizzleNotificationsRepository(database.db) },
  // Plan 48b: needs sql/007 applied; until then these routes fail with a database error.
  prescriptions: {
    repo: createDrizzlePrescriptionsRepository(database.db),
    clock: () => new Date(),
    timeZone: env.CLINIC_TIMEZONE,
  },
  // Plan 49b: needs sql/008 applied; until then these routes fail with a database error.
  medicalRecords,
  // Plan 54: needs sql/009 applied; until then these routes fail with a database error.
  favourites: { repo: createDrizzleFavouritesRepository(database.db) },
  live: { hub: createLiveHub() },
  // Plan 64: the fixed web origins plus EXTRA_WEB_ORIGINS, for CORS and the live WebSocket.
  allowedOrigins: withExtraOrigins(env.EXTRA_WEB_ORIGINS),
  // Plan 40: staff accounts. Invitation emails use the same sender and link settings as auth.
  staff: {
    repo: createDrizzleStaffRepository(database.db),
    email: emailSender,
    links: { frontendUrl: authEnv.FRONTEND_URL, appScheme: authEnv.APP_SCHEME },
    clock: () => new Date(),
    defer: deferWithSetImmediate,
  },
});
}
