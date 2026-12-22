import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { StaffService } from "./staff.service";
import type { Caller } from "./staff.types";
import type { ChangeRoleBody, CreateStaffBody, ListStaffQuery } from "./staff.validation";

/* Who the caller is comes only from the verified token. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createStaffController(service: StaffService) {
  return {
    list: async (_req, res) => {
      const { input } = checked(res);
      sendData(res, 200, await service.list(input.query as ListStaffQuery));
    },
    get: async (_req, res) => {
      const { input } = checked(res);
      sendData(res, 200, { member: await service.get(idOf(input)) });
    },
    create: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, { member: await service.create(caller, input.body as CreateStaffBody) });
    },
    resendInvite: async (_req, res) => {
      const { input } = checked(res);
      sendData(res, 202, { member: await service.resendInvite(idOf(input)) });
    },
    disable: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { member: await service.disable(caller, idOf(input)) });
    },
    enable: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { member: await service.enable(caller, idOf(input)) });
    },
    changeRole: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { member: await service.changeRole(caller, idOf(input), input.body as ChangeRoleBody) });
    },
  } satisfies Record<string, RequestHandler>;
}
