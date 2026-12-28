

/* This is the main entry point of the application. */

import { createDatabase } from "./config/database";
import { assertSchemaReady, SchemaOutdatedError } from "./config/schema-check";
import { errorCode } from "./common/error-code";
import { setSecurityEventStore } from "./common/security-log";
import { securityEvents } from "./models";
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
import { createResendSender } from "./services/email.service";
import { createCohereSummarizer } from "./services/cohere";
import { createDrizzleSummaryAuditRepository } from "./modules/ai/summary-audit.repository";
import { createDrizzleStaffRepository } from "./modules/staff/staff.repository";
import { createDrizzleFavouritesRepository } from "./modules/favourites/favourites.repository";
import { createDrizzleChangeRequestsRepository } from "./modules/change-requests/change-requests.repository";
import { createAiRetentionService } from "./modules/ai/ai-retention.service";
import { createDrizzleActionsRepository } from "./modules/ai/actions.repository";
import { createActionsSweeper } from "./modules/ai/actions.sweeper";
import { readAiSchemaReady } from "./modules/ai/assistant.availability";
import { draftTokenKey } from "./modules/ai/assistant.draft-token";
import { createDrizzleConversationsRepository } from "./modules/ai/conversations.repository";
import { createCohereProvider } from "./services/llm/cohere.adapter";
import { CircuitBreaker, withResilience } from "./services/llm/resilience";
import { createDoctorLocal, createPatientExtraction, createStaffExtraction, describeProviders } from "./services/llm/select";
import { parseDoctorProviderEnv, type DoctorProviderEnv } from "./config/doctor-provider-env";
import { parsePatientProviderEnv, type PatientProviderEnv } from "./config/patient-provider-env";
import { parseStaffProviderEnv, type StaffProviderEnv } from "./config/staff-provider-env";
import { createAsrService } from "./modules/asr/asr.service";
import { createWhisperServerProvider } from "./services/asr/whisper-server.adapter";

let env: Env;
let authEnv: AuthEnv;
let staffProvider: StaffProviderEnv;
let patientProvider: PatientProviderEnv;
let doctorProvider: DoctorProviderEnv;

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
  // Plans 91 and 93: Cohere unless AI_STAFF_PROVIDER=local, which is refused outside local development.
  const parsedStaffProvider = attempt(() => parseStaffProviderEnv(process.env));
  // Plan 98: the same for patients, with its own setting.
  const parsedPatientProvider = attempt(() => parsePatientProviderEnv(process.env));
  // Plan 99: the same for the doctor's Ask AI.
  const parsedDoctorProvider = attempt(() => parseDoctorProviderEnv(process.env));
  if (issues.length > 0 || !parsedEnv || !parsedAuthEnv || !parsedStaffProvider || !parsedPatientProvider || !parsedDoctorProvider) throw new EnvValidationError(issues);
  env = parsedEnv;
  authEnv = parsedAuthEnv;
  staffProvider = parsedStaffProvider;
  patientProvider = parsedPatientProvider;
  doctorProvider = parsedDoctorProvider;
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
// Plan 70d (Q1): migration 011 is a soft requirement. Without it the assistant answers 503 and every
// other route works as before.
void assertSchemaReady(database.db).then(
  async () => start(await readAiSchemaReady(database.db)),
  (error: unknown) => {
    // Only our own fixed message, or an error code: never a connection string or row data.
    console.error(error instanceof SchemaOutdatedError ? error.message : `Database schema check failed: ${errorCode(error)}`);
    void database.close().finally(() => process.exit(1));
  },
);

function start(aiSchemaReady: boolean) {
// Plan 70d: the assistant. Cohere (AI_PROVIDER stays cohere); no key → 503.
const aiBreaker = new CircuitBreaker();
const aiProvider = env.COHERE_API_KEY
  ? withResilience(createCohereProvider({ apiKey: env.COHERE_API_KEY, model: env.COHERE_MODEL }), { breaker: aiBreaker })
  : undefined;
// Plans 91, 98 and 99: undefined unless AI_STAFF_PROVIDER, AI_PATIENT_PROVIDER or AI_DOCTOR_PROVIDER is local. There is no fallback to Cohere.
const staffExtraction = createStaffExtraction(staffProvider);
const patientExtraction = createPatientExtraction(patientProvider);
const doctorLocal = createDoctorLocal(doctorProvider);
console.info(describeProviders(staffProvider, aiProvider !== undefined, patientProvider, doctorProvider));
const aiConversations = createDrizzleConversationsRepository(database.db);
const aiActions = createDrizzleActionsRepository(database.db);
const liveHub = createLiveHub();
if (aiSchemaReady) {
  // Plan 70c: deletes conversations 24 h after the last activity and metrics after 90 days (every 15 minutes).
  const aiRetention = createAiRetentionService({ repo: aiConversations, clock: () => new Date() });
  setInterval(() => void aiRetention.sweep(), 15 * 60 * 1000).unref();
  // Plan 70d-2: pending approval cards past their 30 minutes become expired (every minute).
  const cardSweeper = createActionsSweeper({ actions: aiActions, clock: () => new Date(), live: { hub: liveHub } });
  setInterval(() => void cardSweeper.sweep(), 60 * 1000).unref();
}
// Plan 79: speech-to-text. whisper-server is reached only from here, on a private address (ASR_URL).
// No ASR_URL → transcribe answers 503 ASR_UNAVAILABLE and status reports { available: false }.
const asr = createAsrService({
  provider: env.ASR_URL ? createWhisperServerProvider({ baseUrl: env.ASR_URL }) : undefined,
  ffmpegPath: env.FFMPEG_PATH,
  maxSeconds: env.ASR_MAX_SECONDS,
  timeoutMs: env.ASR_TIMEOUT_MS,
  patientSurface: () => env.AI_PATIENT_ASSISTANT,
});
asr.start();
const authRepo = createDrizzleAuthRepository(database.db);
// Plan 82: the permanent copy of security events (sql/012).
setSecurityEventStore((row) => database.db.insert(securityEvents).values(row));
startServer(env, [{ name: "database pool", run: database.close }], {
  auth: {
    repo: authRepo,
    // Plans 81 and 82: every token is checked against the stored account on every request.
    currentAccess: authRepo.findAccess,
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
      // Plan 99: with the local model, the Cohere client for doctors isn't even created.
      local: doctorLocal,
      prescriptions: createDrizzlePrescriptionsRepository(database.db),
      reports: medicalRecords.repo,
      summarizer: env.COHERE_API_KEY && !doctorLocal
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
  live: { hub: liveHub },
  // Plan 70d: the staff AI assistant (needs sql/011; without it the routes answer 503).
  assistant: {
    conversations: aiConversations,
    provider: aiProvider,
    breaker: aiBreaker,
    staffExtraction,
    patientExtraction,
    schemaReady: () => aiSchemaReady,
    // Plan 70g (Q3): the patient surface stays closed unless AI_PATIENT_ASSISTANT=1.
    patientSurface: () => env.AI_PATIENT_ASSISTANT,
    draftKey: draftTokenKey(authEnv.JWT_SECRET),
    clock: () => new Date(),
    // Plan 70d-2: approval cards (also needs sql/011).
    actions: aiActions,
  },
  // Plan 75: CORS_ALLOWED_ORIGINS is the one list for CORS and the live WebSocket.
  allowedOrigins: env.CORS_ALLOWED_ORIGINS,
  // Plan 81: how many reverse proxies to trust for the client address (default 0).
  trustProxyHops: env.TRUST_PROXY_HOPS,
  // Plan 40: staff accounts. Invitation emails use the same sender and link settings as auth.
  staff: {
    repo: createDrizzleStaffRepository(database.db),
    email: emailSender,
    links: { frontendUrl: authEnv.FRONTEND_URL, appScheme: authEnv.APP_SCHEME },
    clock: () => new Date(),
    defer: deferWithSetImmediate,
    timeZone: env.CLINIC_TIMEZONE,
  },
  asr: { service: asr },
}, [{ name: "speech-to-text queue", run: asr.drain }]);
}
