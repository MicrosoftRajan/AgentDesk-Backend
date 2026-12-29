
/*  It is responsible for creating the express application and setting up the middleware and routes. */
import cors from "cors";
import express, { type Express } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { errorHandler, notFoundHandler } from "./common/error-handler";
import { createAuthMiddleware } from "./middleware/authenticate";
import { createAuthRouter, type AuthRateLimits } from "./modules/auth/auth.routes";
import { createAuthService, type AuthServiceDeps } from "./modules/auth/auth.service";
import { createProtection } from "./middleware/protect";
import type { UserRole } from "./models/enums";
import type { LiveHub } from "./modules/live/live.hub";
import { createDoctorsRouter } from "./modules/doctors/doctors.routes";
import { createDoctorsService, type DoctorsServiceDeps } from "./modules/doctors/doctors.service";
import { createAppointmentsRouter } from "./modules/appointments/appointments.routes";
import { createAppointmentsService, type AppointmentsServiceDeps } from "./modules/appointments/appointments.service";
import { createPatientsRouter } from "./modules/patients/patients.routes";
import { createPatientsService, type PatientsServiceDeps } from "./modules/patients/patients.service";
import { createDoctorQuestionService } from "./modules/ai/doctor/question.service";
import { createPatientSummaryService, type PatientSummaryDeps } from "./modules/ai/patient-summary.service";
import { createNotificationsRouter } from "./modules/notifications/notifications.routes";
import { createNotificationsService, type NotificationsServiceDeps } from "./modules/notifications/notifications.service";
import { createMedicalRecordsRouter } from "./modules/medical-records/medical-records.routes";
import { createMedicalRecordsService, type MedicalRecordsServiceDeps } from "./modules/medical-records/medical-records.service";
import { createFavouritesRouter } from "./modules/favourites/favourites.routes";
import { createFavouritesService, type FavouritesServiceDeps } from "./modules/favourites/favourites.service";
import { createPrescriptionsRouter } from "./modules/prescriptions/prescriptions.routes";
import { createPrescriptionsService, type PrescriptionsServiceDeps } from "./modules/prescriptions/prescriptions.service";
import { createStaffRouter } from "./modules/staff/staff.routes";
import { createStaffService, type StaffServiceDeps } from "./modules/staff/staff.service";
import { createChangeRequestsRouter } from "./modules/change-requests/change-requests.routes";
import { createChangeRequestsService, type ChangeRequestsServiceDeps } from "./modules/change-requests/change-requests.service";
import type { ActionsRepository } from "./modules/ai/actions.repository";
import { createActionsRouter } from "./modules/ai/actions.routes";
import { createActionsService } from "./modules/ai/actions.service";
import { createAssistantRouter } from "./modules/ai/assistant.routes";
import { createAssistantService, type AssistantDeps } from "./modules/ai/assistant.service";
import { createServiceClinicReader } from "./modules/ai/tools/clinic";
import { createAsrRouter } from "./modules/asr/asr.routes";
import type { AsrService } from "./modules/asr/asr.service";

/* AppDeps is a blueprint for the application's dependencies. 
It defines that auth is optional, and if provided, 
it can contain the properties of AuthServiceDeps along with an 
optional limits configuration. */
export type AppDeps = {
  auth?: Omit<AuthServiceDeps, "live"> & { limits?: AuthRateLimits };
  doctors?: DoctorsServiceDeps;
  /* summary: plan 39e, the doctor "Ask AI" summary route. */
  patients?: PatientsServiceDeps & { summary?: PatientSummaryDeps };
  /* The live hub comes from `live` below, so it isn't passed twice. */
  appointments?: Omit<AppointmentsServiceDeps, "live">;
  /* Plan 39b. The live hub comes from `live`, like appointments. */
  notifications?: Omit<NotificationsServiceDeps, "live">;
  /* Plan 48b. The live hub comes from `live`, like appointments. */
  prescriptions?: Omit<PrescriptionsServiceDeps, "live">;
  /* Plan 49b. The live hub comes from `live`, like appointments. */
  medicalRecords?: Omit<MedicalRecordsServiceDeps, "live">;
  /* The live hub. server.ts serves its WebSocket; the appointment and approval APIs will call
  live.hub.publish() after their transaction commits (the appointments API does). */
  live?: { hub: LiveHub };
  /* Plan 40: staff accounts (admin only). */
  staff?: StaffServiceDeps;
  /* Plan 54: a patient's favourite doctors. The live hub comes from `live`, like appointments. */
  favourites?: Omit<FavouritesServiceDeps, "live">;
  /* Plan 55b: visit change requests. The live hub comes from `live`, like appointments. */
  changeRequests?: Omit<ChangeRequestsServiceDeps, "live">;
  /* Plan 70d: the staff AI assistant. Its reads go through the patients, doctors and appointments
  services (so their own checks apply), which must therefore be configured too. */
  /* Plan 70d-2: actions is the approval-card store; cards are approved through the appointments
  repository's writer, so an approved card is saved and announced exactly like a direct change. */
  assistant?: Omit<AssistantDeps, "readerFor" | "timeZone"> & { actions?: ActionsRepository };
  /* Plan 75: browser origins for CORS and the live WebSocket, from CORS_ALLOWED_ORIGINS. Without a
  list no browser origin is allowed; requests with no Origin (native apps) are unaffected. */
  allowedOrigins?: readonly string[];
  /* Plan 81: trusted reverse proxies in front of the server (TRUST_PROXY_HOPS). 0 ignores X-Forwarded-For. */
  trustProxyHops?: number;
  /* Plan 79: speech-to-text. The service is built once in index.ts, because the shutdown drain and
  the health monitor must use the same instance (and the same queue) as the routes. */
  asr?: { service: AsrService; log?: (line: string) => void };
};

export function createApp(deps: AppDeps = {}): Express {
  // create an express instance
  const app = express();
  // Plan 81: decides req.ip, which the rate limits count by. Off unless configured.
  if (deps.trustProxyHops) app.set("trust proxy", deps.trustProxyHops);


  /* Helmet adds security-related HTTP headers 
  to help protect our application against common web vulnerabilities. */
  app.use(helmet());

  app.use(
    cors({
      origin: [...(deps.allowedOrigins ?? [])],
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Authorization", "Content-Type"],
    }),
  );


  /* We use Rate Limit 
  1. To Block Spam Req 
  2.  Reduce the chances of Brute Froce Attack
  3. */
  app.use( // Global MiddleWare
    rateLimit({
      windowMs: 60 * 1000,
      limit: 100,
    }),
  );

  // 
  app.use(express.json({ limit: "100kb" }));

  // Check the health
  app.get("/api/v1/health", (req, res) => {
    res.json({ ok: true });
  });

  // One token/role middleware for the whole app, shared by every module.
  const guards = deps.auth ? createAuthMiddleware(deps.auth.settings.jwtSecret, deps.auth.clock, deps.auth.currentAccess) : undefined;

  if (deps.auth && guards) {
    app.use(
      "/api/v1/auth",
      createAuthRouter({ service: createAuthService({ ...deps.auth, live: deps.live }), requireAuth: guards.requireAuth, limits: deps.auth.limits }),
    );
  }

  if (deps.doctors) {
    // Never serve doctors without the token check: refuse to start instead.
    if (!guards) throw new Error("Doctors API needs auth settings to verify tokens");
    app.use(
      "/api/v1/doctors",
      createDoctorsRouter({
        service: createDoctorsService(deps.doctors),
        protection: createProtection(guards),
        clock: deps.doctors.clock,
        timeZone: deps.doctors.timeZone,
      }),
    );
  }

  // Before the patients router, so /patients/me/favourite-doctors is handled here.
  if (deps.favourites) {
    if (!guards) throw new Error("Favourites API needs auth settings to verify tokens");
    app.use(
      "/api/v1/patients/me/favourite-doctors",
      createFavouritesRouter({
        service: createFavouritesService({ ...deps.favourites, live: deps.live }),
        protection: createProtection(guards),
      }),
    );
  }

  if (deps.patients) {
    // Never serve patient records without the token check: refuse to start instead.
    if (!guards) throw new Error("Patients API needs auth settings to verify tokens");
    const patientsService = createPatientsService(deps.patients);
    app.use(
      "/api/v1/patients",
      createPatientsRouter({
        service: patientsService,
        summary: deps.patients.summary
          ? createPatientSummaryService({ ...deps.patients.summary, patients: patientsService })
          : undefined,
        questions: deps.patients.summary?.questions ? createDoctorQuestionService({ ...deps.patients.summary, patients: patientsService }) : undefined,
        protection: createProtection(guards),
        clock: deps.patients.clock,
        timeZone: deps.patients.timeZone,
      }),
    );
  }

  if (deps.appointments) {
    // Never serve appointments without the token check: refuse to start instead.
    if (!guards) throw new Error("Appointments API needs auth settings to verify tokens");
    app.use(
      "/api/v1/appointments",
      createAppointmentsRouter({
        service: createAppointmentsService({ ...deps.appointments, live: deps.live }),
        protection: createProtection(guards),
        clock: deps.appointments.clock,
        timeZone: deps.appointments.timeZone,
      }),
    );
  }

  if (deps.changeRequests) {
    if (!guards) throw new Error("Change requests API needs auth settings to verify tokens");
    app.use(
      "/api/v1/change-requests",
      createChangeRequestsRouter({
        service: createChangeRequestsService({ ...deps.changeRequests, live: deps.live }),
        protection: createProtection(guards),
        clock: deps.changeRequests.clock,
        timeZone: deps.changeRequests.timeZone,
      }),
    );
  }

  if (deps.notifications) {
    // Never serve notifications without the token check: refuse to start instead.
    if (!guards) throw new Error("Notifications API needs auth settings to verify tokens");
    app.use(
      "/api/v1/notifications",
      createNotificationsRouter({
        service: createNotificationsService({ ...deps.notifications, live: deps.live }),
        protection: createProtection(guards),
      }),
    );
  }

  if (deps.prescriptions) {
    // Never serve prescriptions without the token check: refuse to start instead.
    if (!guards) throw new Error("Prescriptions API needs auth settings to verify tokens");
    app.use(
      "/api/v1/prescriptions",
      createPrescriptionsRouter({
        service: createPrescriptionsService({ ...deps.prescriptions, live: deps.live }),
        protection: createProtection(guards),
      }),
    );
  }

  if (deps.medicalRecords) {
    // Never serve medical records without the token check: refuse to start instead.
    if (!guards) throw new Error("Medical records API needs auth settings to verify tokens");
    app.use(
      "/api/v1/medical-records",
      createMedicalRecordsRouter({
        service: createMedicalRecordsService({ ...deps.medicalRecords, live: deps.live }),
        protection: createProtection(guards),
      }),
    );
  }

  if (deps.assistant) {
    // Never serve the assistant without the token check: refuse to start instead.
    if (!guards) throw new Error("AI assistant API needs auth settings to verify tokens");
    if (!deps.patients || !deps.doctors || !deps.appointments) throw new Error("AI assistant needs the patients, doctors and appointments services");
    const services = {
      patients: createPatientsService(deps.patients),
      doctors: createDoctorsService(deps.doctors),
      appointments: createAppointmentsService({ ...deps.appointments, live: deps.live }),
    };
    const { clock, timeZone } = deps.appointments;
    const readerFor = (caller: { userId: string; role: UserRole }) => createServiceClinicReader({ caller, ...services, clock, timeZone });
    const { actions, ...assistant } = deps.assistant;
    if (actions) {
      app.use(
        "/api/v1/ai/actions",
        createActionsRouter({
          service: createActionsService({
            actions,
            conversations: assistant.conversations,
            appointmentsRepo: deps.appointments.repo,
            readerFor,
            draftKey: assistant.draftKey,
            clock: assistant.clock,
            timeZone,
            schemaReady: assistant.schemaReady,
            live: deps.live,
            notifier: deps.appointments.notifier,
          }),
          protection: createProtection(guards),
        }),
      );
    }
    app.use(
      "/api/v1/ai",
      createAssistantRouter({
        service: createAssistantService({
          ...assistant,
          timeZone,
          readerFor,
        }),
        protection: createProtection(guards),
      }),
    );
  }

  if (deps.staff) {
    // Never serve staff accounts without the token check: refuse to start instead.
    if (!guards) throw new Error("Staff API needs auth settings to verify tokens");
    app.use("/api/v1/staff", createStaffRouter({ service: createStaffService({ ...deps.staff, live: deps.live }), protection: createProtection(guards) }));
  }

  if (deps.asr) {
    // Never serve speech-to-text without the token check: refuse to start instead.
    if (!guards) throw new Error("Speech-to-text API needs auth settings to verify tokens");
    app.use("/api/v1/asr", createAsrRouter({ service: deps.asr.service, protection: createProtection(guards), log: deps.asr.log }));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
