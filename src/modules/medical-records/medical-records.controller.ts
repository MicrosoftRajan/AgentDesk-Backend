import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { MedicalRecordsService } from "./medical-records.service";
import type { Caller } from "./medical-records.types";
import type { CreateRecordBody, ListRecordsQuery } from "./medical-records.validation";

/* Who the caller is comes only from the verified token. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createMedicalRecordsController(service: MedicalRecordsService) {
  return {
    create: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, await service.create(caller, input.body as CreateRecordBody));
    },
    upload: async (req, res) => {
      const { caller, input } = checked(res);
      // express.raw only fills req.body for the three allowed types; anything else stays not a Buffer.
      const bytes = Buffer.isBuffer(req.body) ? req.body : undefined;
      sendData(res, 200, await service.upload(caller, idOf(input), req.get("content-type"), bytes));
    },
    mine: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.listMine(caller, input.query as ListRecordsQuery));
    },
    forPatient: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.listForPatient(caller, idOf(input), input.query as ListRecordsQuery));
    },
    open: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.openLink(caller, idOf(input)));
    },
    remove: async (_req, res) => {
      const { caller, input } = checked(res);
      await service.remove(caller, idOf(input));
      res.status(204).end();
    },
  } satisfies Record<string, RequestHandler>;
}
