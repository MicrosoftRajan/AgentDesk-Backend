import type { Router } from "express";
import type { Protection } from "../../middleware/protect";
import type { UserRole } from "../../models/enums";
import { createChangeRequestsController } from "./change-requests.controller";
import type { ChangeRequestsService } from "./change-requests.service";
import { answerBody, changeRequestSchemas, emptyBody, idParams, listQuery, noteBody, rejectBody } from "./change-requests.validation";

const ADMIN = ["admin"] as const satisfies readonly UserRole[];
const DOCTOR = ["doctor"] as const satisfies readonly UserRole[];
/* A patient answers in the app; the front desk records a phone answer. */
const ANSWER = ["patient", "admin", "receptionist"] as const satisfies readonly UserRole[];

/* Plan 55b. Mounted at /api/v1/change-requests. The router requires a valid token for every request;
each route then checks the role, then validates its input (AGENTS.md order). Ownership (a doctor's
own request, a patient's own visit) is checked by the service inside the transaction. */
export function createChangeRequestsRouter(deps: {
  service: ChangeRequestsService;
  protection: Protection;
  clock: () => Date;
  timeZone: string;
}): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createChangeRequestsController(deps.service);
  const schemas = changeRequestSchemas(deps.clock, deps.timeZone);
  const router = protectedRouter();

  router.post("/", ...protect(DOCTOR, { body: schemas.create }), c.create);
  router.get("/", ...protect(["admin", "doctor"], { query: listQuery }), c.list);
  router.get("/:id", ...protect(["admin", "doctor", "patient"], { params: idParams }), c.get);
  router.get("/:id/options", ...protect(ADMIN, { params: idParams, query: schemas.options }), c.options);
  router.post("/:id/review", ...protect(ADMIN, { params: idParams, body: emptyBody }), c.review);
  router.post("/:id/propose", ...protect(ADMIN, { params: idParams, body: schemas.propose }), c.propose);
  router.post("/:id/pull-back", ...protect(ADMIN, { params: idParams, body: noteBody }), c.pullBack);
  router.post("/:id/reject", ...protect(ADMIN, { params: idParams, body: rejectBody }), c.reject);
  router.post("/:id/withdraw", ...protect(DOCTOR, { params: idParams, body: emptyBody }), c.withdraw);
  router.post("/:id/confirm", ...protect(ANSWER, { params: idParams, body: answerBody }), c.confirm);
  router.post("/:id/decline", ...protect(ANSWER, { params: idParams, body: answerBody }), c.decline);

  return router;
}
