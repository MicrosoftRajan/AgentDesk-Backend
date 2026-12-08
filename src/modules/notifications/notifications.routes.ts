import type { Router } from "express";
import { ANY_SIGNED_IN, type Protection } from "../../middleware/protect";
import { createNotificationsController } from "./notifications.controller";
import type { NotificationsService } from "./notifications.service";
import { emptyBody, idParams, listNotificationsQuery } from "./notifications.validation";

/* Mounted at /api/v1/notifications (plan 39b). Token → role (any signed-in user: everyone reads only
their own) → validation → handler. "read-all" comes before "/:id" routes. */
export function createNotificationsRouter(deps: { service: NotificationsService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createNotificationsController(deps.service);
  const router = protectedRouter();

  router.get("/", ...protect(ANY_SIGNED_IN, { query: listNotificationsQuery }), c.list);
  router.post("/read-all", ...protect(ANY_SIGNED_IN, { body: emptyBody }), c.markAllRead);
  router.patch("/:id/read", ...protect(ANY_SIGNED_IN, { params: idParams, body: emptyBody }), c.markRead);

  return router;
}
