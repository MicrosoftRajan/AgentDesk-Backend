import express, { type Router } from "express";
import type { Protection } from "../../middleware/protect";
import { MEDICAL_RECORD_MAX_BYTES, MEDICAL_RECORD_MIME_TYPES } from "../../models/medical-records";
import { createMedicalRecordsController } from "./medical-records.controller";
import type { MedicalRecordsService } from "./medical-records.service";
import { createRecordBody, idParams, listRecordsQuery } from "./medical-records.validation";

/* Mounted at /api/v1/medical-records (plan 49b). Token → role → validation → handler (AGENTS.md order).
The front desk has no access. POST for actions: CORS allows GET, POST, PATCH, DELETE only.
- POST   /               patient: step 1, the details (JSON) → a hidden pending record
- POST   /:id/file       patient: step 2, the file bytes (Content-Type = the file's type, at most 10 MB)
- GET    /mine           patient: own records
- GET    /patients/:id   doctor: records of a patient they care for
- GET    /:id/file       patient (own) or caring doctor: a 5-minute link
- DELETE /:id            patient: a record they uploaded */
export function createMedicalRecordsRouter(deps: { service: MedicalRecordsService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createMedicalRecordsController(deps.service);
  const router = protectedRouter();

  /* Reads the bytes only AFTER the token and role checks, so nobody unauthenticated can make the
  server buffer 10 MB. Only the three allowed types are read; the service checks the real signature. */
  const fileBody = express.raw({ type: [...MEDICAL_RECORD_MIME_TYPES], limit: MEDICAL_RECORD_MAX_BYTES });

  router.post("/", ...protect(["patient"], { body: createRecordBody }), c.create);
  router.post("/:id/file", ...protect(["patient"], { params: idParams }), fileBody, c.upload);
  router.get("/mine", ...protect(["patient"], { query: listRecordsQuery }), c.mine);
  router.get("/patients/:id", ...protect(["doctor"], { params: idParams, query: listRecordsQuery }), c.forPatient);
  router.get("/:id/file", ...protect(["patient", "doctor"], { params: idParams }), c.open);
  router.delete("/:id", ...protect(["patient"], { params: idParams }), c.remove);

  return router;
}
