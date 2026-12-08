import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { NotificationsService } from "./notifications.service";
import type { Caller } from "./notifications.types";
import type { ListNotificationsQuery } from "./notifications.validation";

/* Who the caller is comes only from the verified token. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

export function createNotificationsController(service: NotificationsService) {
  return {
    list: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.list(caller, input.query as ListNotificationsQuery));
    },
    markRead: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { notification: await service.markRead(caller, (input.params as { id: string }).id) });
    },
    markAllRead: async (_req, res) => {
      const { caller } = checked(res);
      sendData(res, 200, await service.markAllRead(caller));
    },
  } satisfies Record<string, RequestHandler>;
}
