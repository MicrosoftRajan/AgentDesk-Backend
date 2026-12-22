import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import { AppError, sendData, sendError } from "../../common/http";
import { AsrHttpError, asrErrors } from "./asr.errors";
import type { AsrCaller, AsrService, AsrTicket } from "./asr.service";
import type { TranscribeQuery } from "./asr.validation";

declare global {
  namespace Express {
    interface Locals {
      /* Plan 79: set by the ASR admit step, before the audio body is read. */
      asrTicket?: AsrTicket;
      asrUploadTimedOut?: boolean;
      asrUploadTimer?: ReturnType<typeof setTimeout>;
    }
  }
}

/* Who the caller is comes only from the verified token. */
function caller(res: Response): AsrCaller {
  const { auth } = res.locals;
  if (!auth) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
  return { userId: auth.userId, role: auth.role };
}

function writeAsrError(res: Response, error: AsrHttpError, log: (line: string) => void) {
  if (error.retryAfterSeconds !== undefined) res.set("Retry-After", String(error.retryAfterSeconds));
  log(`[asr] transcribe failed: ${error.logCode}`);
}

export function createAsrController(service: AsrService, log: (line: string) => void = (line) => console.error(line)) {
  return {
    /* Runs before express.raw, so a closed surface, a rate-limited user or a full queue never makes us
    read 10 MB. The request's deadline starts here, so upload time counts against ASR_TIMEOUT_MS. */
    admit: (req, res, next) => {
      const ticket = service.admit(caller(res));
      res.locals.asrTicket = ticket;
      res.on("close", () => {
        clearTimeout(res.locals.asrUploadTimer);
        ticket.release();
      });
      /* Still uploading when the deadline passes: answer now and stop reading the body. */
      const timer = setTimeout(() => {
        if (res.headersSent) return;
        res.locals.asrUploadTimedOut = true;
        const error = asrErrors.uploadTimedOut();
        writeAsrError(res, error, log);
        res.set("Connection", "close");
        res.on("finish", () => req.destroy());
        sendError(res, error);
      }, Math.max(0, ticket.deadlineAt - Date.now()));
      timer.unref();
      res.locals.asrUploadTimer = timer;
      next();
    },
    transcribe: async (req, res) => {
      caller(res);
      clearTimeout(res.locals.asrUploadTimer); // the body is in; the queue owns the deadline from here
      const ticket = res.locals.asrTicket;
      if (!ticket) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
      const query = (res.locals.input?.query ?? {}) as TranscribeQuery;
      // express.raw only fills req.body for the accepted audio types; anything else stays not a Buffer.
      const bytes = Buffer.isBuffer(req.body) ? req.body : undefined;
      sendData(res, 200, await service.transcribe(req.get("content-type"), bytes, query.language ?? "auto", ticket.arrivedAt, ticket));
    },
    status: (_req, res) => {
      sendData(res, 200, service.status(caller(res)));
    },
  } satisfies Record<string, RequestHandler>;
}

/* ASR errors only: adds Retry-After and writes one fixed log line, then hands the error to the
app's errorHandler unchanged. Never logs the audio, the transcript, the user or a path.
After an upload timeout the response is already sent; the body reader's "aborted" error that follows
is dropped here, so it gets no second answer and no stack trace.
Early refusals deliberately keep the connection open (no `Connection: close`): closing while the
client is still sending made 3 of 5 fetch clients get EPIPE instead of the 503 and its Retry-After,
and fetch already stops sending once it has the answer (plan 79, Stage 5 follow-up 2). */
export function asrErrorDecorator(log: (line: string) => void = (line) => console.error(line)): ErrorRequestHandler {
  return (error, _req, res, next) => {
    if (res.locals.asrUploadTimedOut) return;
    clearTimeout(res.locals.asrUploadTimer);
    if (error instanceof AsrHttpError && !res.headersSent) writeAsrError(res, error, log);
    next(error);
  };
}
