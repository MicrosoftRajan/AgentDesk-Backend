import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { AssistantService, Caller, CommittedBody, MessageBody } from "./assistant.service";
import type { Language } from "./assistant.normalize";
import type { Surface } from "./conversation.state";

/* Who the caller is comes only from the verified token. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createAssistantController(service: AssistantService) {
  return {
    status: async (_req, res) => {
      checked(res);
      sendData(res, 200, service.status());
    },
    create: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, await service.createConversation(caller, input.body as { surface: Surface; language?: Language }));
    },
    get: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.getConversation(caller, idOf(input)));
    },
    message: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.sendMessage(caller, idOf(input), input.body as MessageBody));
    },
    committed: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.committed(caller, idOf(input), input.body as CommittedBody));
    },
    end: async (_req, res) => {
      const { caller, input } = checked(res);
      await service.endConversation(caller, idOf(input));
      res.status(204).end();
    },
  } satisfies Record<string, RequestHandler>;
}
