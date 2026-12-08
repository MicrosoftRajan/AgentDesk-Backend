import type { Router } from "express";
import type { Protection } from "../../middleware/protect";
import { createPrescriptionsController } from "./prescriptions.controller";
import type { PrescriptionsService } from "./prescriptions.service";
import { idParams, listPrescriptionsQuery, savePrescriptionBody } from "./prescriptions.validation";

/* Mounted at /api/v1/prescriptions (plan 48b). Token → role → validation → handler (AGENTS.md order).
Admin and receptionist have no access: prescriptions are between the visit's doctor and patient.
- GET  /mine               patient: own saved prescriptions
- GET  /appointments/:id   doctor or patient: one own visit's saved prescription (null if none)
- POST /appointments/:id   doctor: save the whole list for an own visit (POST like every action:
                            CORS allows GET, POST, PATCH, DELETE only)
- GET  /patients/:id       doctor: earlier prescriptions from own visits with that patient */
export function createPrescriptionsRouter(deps: { service: PrescriptionsService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createPrescriptionsController(deps.service);
  const router = protectedRouter();

  router.get("/mine", ...protect(["patient"], { query: listPrescriptionsQuery }), c.mine);
  router.get("/appointments/:id", ...protect(["doctor", "patient"], { params: idParams }), c.forVisit);
  router.post("/appointments/:id", ...protect(["doctor"], { params: idParams, body: savePrescriptionBody }), c.save);
  router.get("/patients/:id", ...protect(["doctor"], { params: idParams, query: listPrescriptionsQuery }), c.forPatient);

  return router;
}
