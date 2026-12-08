import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { PrescriptionsService } from "./prescriptions.service";
import type { Caller } from "./prescriptions.types";
import type { ListPrescriptionsQuery, SavePrescriptionBody } from "./prescriptions.validation";

/* Who the caller is comes only from the verified token. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createPrescriptionsController(service: PrescriptionsService) {
  return {
    mine: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.listMine(caller, input.query as ListPrescriptionsQuery));
    },
    forVisit: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.getForVisit(caller, idOf(input)));
    },
    save: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.save(caller, idOf(input), input.body as SavePrescriptionBody));
    },
    forPatient: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.listForPatient(caller, idOf(input), input.query as ListPrescriptionsQuery));
    },
  } satisfies Record<string, RequestHandler>;
}
