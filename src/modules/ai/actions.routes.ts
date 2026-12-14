/* Plan 70d-2: approval cards, mounted at /api/v1/ai/actions. Token → role → validation → handler;
Cache-Control: no-store.
- POST /                send a verified draft for approval (admin, receptionist)
- GET  /                cards, newest first: an admin sees all, a receptionist their own
- GET  /:id             one card (an admin, or its sender)
- POST /:id/approve     admin, never the sender: saves the change and flips the card in one transaction
- POST /:id/reject      admin, never the sender: { note? }; nothing else changes */
import type { RequestHandler, Response, Router } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { Protection } from "../../middleware/protect";
import type { UserRole } from "../../models/enums";
import type { ActionsService } from "./actions.service";
import { actionParams, createActionBody, emptyBody, listActionsQuery, rejectBody, type CreateActionBody, type ListActionsQuery, type RejectBody } from "./actions.validation";

const FRONT_DESK = ["admin", "receptionist"] as const satisfies readonly UserRole[];
const ADMIN = ["admin"] as const satisfies readonly UserRole[];

/* Who the caller is comes only from the verified token. */
function checked(res: Response) {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}
const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createActionsRouter(deps: { service: ActionsService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const s = deps.service;
  const router = protectedRouter();

  const c = {
    create: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, await s.create(caller, input.body as CreateActionBody));
    },
    list: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await s.list(caller, input.query as ListActionsQuery));
    },
    get: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await s.get(caller, idOf(input)));
    },
    approve: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await s.approve(caller, idOf(input)));
    },
    reject: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await s.reject(caller, idOf(input), input.body as RejectBody));
    },
  } satisfies Record<string, RequestHandler>;

  router.post("/", ...protect(FRONT_DESK, { body: createActionBody }), c.create);
  router.get("/", ...protect(FRONT_DESK, { query: listActionsQuery }), c.list);
  router.get("/:id", ...protect(FRONT_DESK, { params: actionParams }), c.get);
  router.post("/:id/approve", ...protect(ADMIN, { params: actionParams, body: emptyBody }), c.approve);
  router.post("/:id/reject", ...protect(ADMIN, { params: actionParams, body: rejectBody }), c.reject);

  return router;
}
