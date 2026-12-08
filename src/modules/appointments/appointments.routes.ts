import type { RequestHandler, Router } from "express";
import type { Protection } from "../../middleware/protect";
import { validate } from "../../middleware/validate";
import type { UserRole } from "../../models/enums";
import { createAppointmentsController } from "./appointments.controller";
import type { AppointmentsService } from "./appointments.service";
import { bookingSchemas, cancelBody, idParams, listAppointmentsQuery, mineQuery, visitStatusBody } from "./appointments.validation";

const FRONT_DESK = ["admin", "receptionist"] as const satisfies readonly UserRole[];
const STAFF = ["admin", "receptionist", "doctor"] as const satisfies readonly UserRole[];
const ALL = ["admin", "receptionist", "doctor", "patient"] as const satisfies readonly UserRole[];
const WRITERS = ["admin", "receptionist", "patient"] as const satisfies readonly UserRole[];

/* Mounted at /api/v1/appointments. The router requires a valid token for every request; each route
then checks the role, then validates its input (AGENTS.md order). Doctors don't book, move or cancel; plan 39a lets
them set their own visit's status (start consultation, complete, no-show). */
export function createAppointmentsRouter(deps: {
  service: AppointmentsService;
  protection: Protection;
  clock: () => Date;
  timeZone: string;
}): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createAppointmentsController(deps.service);
  const schemas = bookingSchemas(deps.clock, deps.timeZone);
  const router = protectedRouter();

  /* Runs after the role check: a patient's booking body may not name a patient, the front desk's must. */
  const patientBook = validate({ body: schemas.patientBook });
  const staffBook = validate({ body: schemas.staffBook });
  const bookBodyForRole: RequestHandler = (req, res, next) =>
    (res.locals.auth?.role === "patient" ? patientBook : staffBook)(req, res, next);

  router.get("/", ...protect(STAFF, { query: listAppointmentsQuery }), c.list);
  // Before "/:id", so "mine" is never read as an ID.
  router.get("/mine", ...protect(["patient"], { query: mineQuery }), c.mine);
  router.get("/:id", ...protect(ALL, { params: idParams }), c.get);
  router.post("/", ...protect([...FRONT_DESK, "patient"]), bookBodyForRole, c.book);
  router.post("/:id/reschedule", ...protect(WRITERS, { params: idParams, body: schemas.reschedule }), c.reschedule);
  router.patch("/:id/status", ...protect(["doctor"], { params: idParams, body: visitStatusBody }), c.setVisitStatus);
  router.post("/:id/cancel", ...protect(WRITERS, { params: idParams, body: cancelBody }), c.cancel);

  return router;
}
