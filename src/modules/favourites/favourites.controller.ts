import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { FavouritesService } from "./favourites.service";
import type { Caller } from "./favourites.types";
import type { DoctorParams } from "./favourites.validation";

/* Who the caller is comes only from the verified token. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const doctorOf = (input: ValidInput) => (input.params as DoctorParams).doctorId;

export function createFavouritesController(service: FavouritesService) {
  return {
    list: async (_req, res) => {
      const { caller } = checked(res);
      sendData(res, 200, await service.list(caller));
    },
    add: async (_req, res) => {
      const { caller, input } = checked(res);
      await service.add(caller, doctorOf(input));
      res.status(204).end();
    },
    remove: async (_req, res) => {
      const { caller, input } = checked(res);
      await service.remove(caller, doctorOf(input));
      res.status(204).end();
    },
  } satisfies Record<string, RequestHandler>;
}
