import express, { type Router } from "express";
import type { Protection } from "../../middleware/protect";
import { createAsrController, asrErrorDecorator } from "./asr.controller";
import type { AsrService } from "./asr.service";
import { AUDIO_CONTENT_TYPE_LIST } from "./audio-signature";
import { statusQuery, transcribeQuery } from "./asr.validation";

/* At most 10 MB of audio per request (plan 79, "Limits"). */
export const ASR_MAX_BODY_BYTES = 10 * 1024 * 1024;

/* The roles that may use voice input. Doctors get 403 AUTH_INSUFFICIENT_ROLE. Patients also need
the AI_PATIENT_ASSISTANT switch (checked in the service). */
export const ASR_ROLES = ["admin", "receptionist", "patient"] as const;

/* Mounted at /api/v1/asr (plan 79). Token → role → validation → handler (AGENTS.md order), then:
- POST /transcribe?language=auto|en|hi   raw audio body (WAV, M4A, WebM, Ogg; at most 10 MB)
- GET  /status                           { available }
The app never talks to whisper-server: only this server does, on a private address. */
export function createAsrRouter(deps: { service: AsrService; protection: Protection; log?: (line: string) => void }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createAsrController(deps.service, deps.log);
  const router = protectedRouter();

  /* The bytes are read only AFTER the token, role, query and admit checks. Only the accepted audio
  types are read; the service checks the real signature and decodes with FFmpeg. */
  const audioBody = express.raw({ type: [...AUDIO_CONTENT_TYPE_LIST], limit: ASR_MAX_BODY_BYTES });

  router.post("/transcribe", ...protect(ASR_ROLES, { query: transcribeQuery }), c.admit, audioBody, c.transcribe);
  router.get("/status", ...protect(ASR_ROLES, { query: statusQuery }), c.status);
  router.use(asrErrorDecorator(deps.log));

  return router;
}
