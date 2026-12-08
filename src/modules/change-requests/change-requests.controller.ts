import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { Caller } from "../appointments/appointments.types";
import type { ChangeRequestsService } from "./change-requests.service";
import type { AnswerBody, CreateBody, ListQuery, NoteBody, ProposeBody } from "./change-requests.validation";

/* Handlers read only what protect() already checked: the identity from the verified token and the
parsed input. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createChangeRequestsController(service: ChangeRequestsService) {
  return {
    create: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, { request: await service.create(caller, input.body as CreateBody) });
    },
    list: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.list(caller, input.query as ListQuery));
    },
    get: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.get(caller, idOf(input)) });
    },
    options: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.options(caller, idOf(input), (input.query as { date: string }).date));
    },
    review: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.review(caller, idOf(input)) });
    },
    propose: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.propose(caller, idOf(input), input.body as ProposeBody) });
    },
    pullBack: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.pullBack(caller, idOf(input), input.body as NoteBody) });
    },
    reject: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.reject(caller, idOf(input), input.body as { note: string }) });
    },
    withdraw: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.withdraw(caller, idOf(input)) });
    },
    confirm: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.confirm(caller, idOf(input), input.body as AnswerBody) });
    },
    decline: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { request: await service.decline(caller, idOf(input), input.body as AnswerBody) });
    },
  } satisfies Record<string, RequestHandler>;
}
