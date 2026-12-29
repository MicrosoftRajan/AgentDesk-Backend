import type { RequestHandler, Response } from "express";
import { AppError, sendData } from "../../common/http";
import type { ValidInput } from "../../middleware/validate";
import type { DoctorQuestionService, QuestionBody } from "../ai/doctor/question.service";
import type { PatientSummaryService } from "../ai/patient-summary.service";
import type { PatientsService } from "./patients.service";
import type { Caller } from "./patients.types";
import type {
  AppointmentsQuery,
  CreatePatientBody,
  SearchPatientsQuery,
  UpdateOwnPatientBody,
  UpdatePatientBody,
} from "./patients.validation";

/* Handlers read only what protect() already checked: the identity from the verified token
and the parsed input. Nothing about who the caller is comes from the request itself. */
function checked(res: Response): { caller: Caller; input: ValidInput } {
  const { auth, input } = res.locals;
  if (!auth || !input) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { caller: { userId: auth.userId, role: auth.role }, input };
}

const idOf = (input: ValidInput) => (input.params as { id: string }).id;

export function createPatientsController(service: PatientsService, summary?: PatientSummaryService, questions?: DoctorQuestionService) {
  return {
    create: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 201, { patient: await service.create(caller, input.body as CreatePatientBody) });
    },
    search: async (_req, res) => {
      const { input } = checked(res);
      sendData(res, 200, await service.search(input.query as SearchPatientsQuery));
    },
    getOwn: async (_req, res) => {
      const { caller } = checked(res);
      sendData(res, 200, { patient: await service.getOwn(caller) });
    },
    updateOwn: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { patient: await service.updateOwn(caller, input.body as UpdateOwnPatientBody) });
    },
    listOwnAppointments: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.listOwnAppointments(caller, input.query as AppointmentsQuery));
    },
    get: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { patient: await service.get(caller, idOf(input)) });
    },
    update: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, { patient: await service.update(caller, idOf(input), input.body as UpdatePatientBody) });
    },
    listAppointments: async (_req, res) => {
      const { caller, input } = checked(res);
      sendData(res, 200, await service.listAppointments(caller, idOf(input), input.query as AppointmentsQuery));
    },
    aiSummary: async (_req, res) => {
      const { caller, input } = checked(res);
      if (!summary) throw new AppError(503, "AI_UNAVAILABLE", "AI summaries aren't available yet");
      sendData(res, 200, await summary.summarize(caller, idOf(input)));
    },
    aiQuestion: async (_req, res) => {
      const { caller, input } = checked(res);
      if (!questions) throw new AppError(503, "AI_UNAVAILABLE", "Questions aren't available");
      sendData(res, 200, await questions.ask(caller, idOf(input), input.body as QuestionBody));
    },
  } satisfies Record<string, RequestHandler>;
}
