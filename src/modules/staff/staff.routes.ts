import type { Router } from "express";
import { idParams } from "../../common/schemas";
import type { Protection } from "../../middleware/protect";
import { createStaffController } from "./staff.controller";
import type { StaffService } from "./staff.service";
import { changeRoleBody, createStaffBody, emptyBody, listStaffQuery } from "./staff.validation";

/* Mounted at /api/v1/staff (plan 40). Admin only. Token → role → validation → handler. */
export function createStaffRouter(deps: { service: StaffService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createStaffController(deps.service);
  const router = protectedRouter();
  const ADMIN = ["admin"] as const;

  router.get("/", ...protect(ADMIN, { query: listStaffQuery }), c.list);
  router.post("/", ...protect(ADMIN, { body: createStaffBody }), c.create);
  router.get("/:id", ...protect(ADMIN, { params: idParams }), c.get);
  router.post("/:id/resend-invite", ...protect(ADMIN, { params: idParams, body: emptyBody }), c.resendInvite);
  router.patch("/:id/role", ...protect(ADMIN, { params: idParams, body: changeRoleBody }), c.changeRole);
  // Plan 82
  router.post("/:id/disable", ...protect(ADMIN, { params: idParams, body: emptyBody }), c.disable);
  router.post("/:id/enable", ...protect(ADMIN, { params: idParams, body: emptyBody }), c.enable);

  return router;
}
