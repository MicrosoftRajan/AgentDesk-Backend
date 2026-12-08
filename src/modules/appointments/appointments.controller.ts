import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { AppointmentsService } from "./appointments.service";
import type { Caller } from "./appointments.types";
import type { BookBody, ListAppointmentsQuery, MineQuery, RescheduleBody, VisitStatusBody } from "./appointments.validation";

/* Handlers read only what protect() already checked: the identity from the verified token and the
parsed input. Who the caller is never comes from the request body. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createAppointmentsController(service: AppointmentsService) {
  return {
    list: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.list(caller, input.query as ListAppointmentsQuery));
    },
    mine: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.mine(caller, input.query as MineQuery));
    },
    get: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { appointment: await service.get(caller, idOf(input)) });
    },
    book: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, { appointment: await service.book(caller, input.body as BookBody) });
    },
    reschedule: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, { appointment: await service.reschedule(caller, idOf(input), input.body as RescheduleBody) });
    },
    setVisitStatus: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { appointment: await service.setVisitStatus(caller, idOf(input), input.body as VisitStatusBody) });
    },
    cancel: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { appointment: await service.cancel(caller, idOf(input)) });
    },
  } satisfies Record<string, RequestHandler>;
}
