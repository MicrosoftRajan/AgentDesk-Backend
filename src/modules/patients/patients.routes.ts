import type { Router } from "express";
import type { Protection } from "../../middleware/protect";
import type { UserRole } from "../../models/enums";
import { createPatientsController } from "./patients.controller";
import type { PatientSummaryService } from "../ai/patient-summary.service";
import type { DoctorQuestionService } from "../ai/doctor/question.service";
import type { PatientsService } from "./patients.service";
import { appointmentsQuery, emptyBody, idParams, patientSchemas, questionBody, searchPatientsQuery } from "./patients.validation";

const FRONT_DESK = ["admin", "receptionist"] as const satisfies readonly UserRole[];
/* Roles that may open a patient by ID. The service narrows a doctor to related patients. */
const BY_ID = [...FRONT_DESK, "doctor"] as const satisfies readonly UserRole[];

/* Mounted at /api/v1/patients. The router requires a valid token and sets no-store for every
request; each route then checks the role, then validates its input. The /me routes come first
so "me" is never read as an ID. Patients never use /:id routes. */
export function createPatientsRouter(deps: {
  service: PatientsService;
  /* Plan 39e. Absent → no summary route. */
  summary?: PatientSummaryService;
  /* Plan 99. */
  questions?: DoctorQuestionService;
  protection: Protection;
  clock: () => Date;
  timeZone: string;
}): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createPatientsController(deps.service, deps.summary, deps.questions);
  const s = patientSchemas(deps.clock, deps.timeZone);
  const router = protectedRouter();

  router.post("/", ...protect(["patient", ...FRONT_DESK], { body: s.createBody }), c.create);
  router.get("/", ...protect(FRONT_DESK, { query: searchPatientsQuery }), c.search);

  router.get("/me", ...protect(["patient"]), c.getOwn);
  router.patch("/me", ...protect(["patient"], { body: s.updateOwnBody }), c.updateOwn);
  router.get("/me/appointments", ...protect(["patient"], { query: appointmentsQuery }), c.listOwnAppointments);

  router.get("/:id", ...protect(BY_ID, { params: idParams }), c.get);
  router.patch("/:id", ...protect(BY_ID, { params: idParams, body: s.updateBody }), c.update);
  router.get("/:id/appointments", ...protect(BY_ID, { params: idParams, query: appointmentsQuery }), c.listAppointments);

  /* Plan 39e: the doctor's read-only "Ask AI" summary. Doctor only, then the care rule in the
  service. POST because every call is audited and costs a Cohere request. */
  if (deps.summary) {
    router.post("/:id/ai-summary", ...protect(["doctor"], { params: idParams, body: emptyBody }), c.aiSummary);
  }
  /* Plan 99: a doctor's question about this patient. 503 unless the doctor's AI is the local model. */
  if (deps.questions) {
    router.post("/:id/ai-question", ...protect(["doctor"], { params: idParams, body: questionBody }), c.aiQuestion);
  }

  return router;
}
