import type { Router } from "express";
import { ANY_SIGNED_IN, type Protection } from "../../middleware/protect";
import { createAssistantController } from "./assistant.controller";
import type { AssistantService } from "./assistant.service";
import { committedBody, conversationParams, createConversationBody, messageBody } from "./assistant.validation";

/* Mounted at /api/v1/ai (plan 70d). Token → role → validation → handler; Cache-Control: no-store.
- GET    /status                       is the assistant available (any signed-in user)
- POST   /conversations                start one (staff: admin and receptionist; patient: patients, with AI_PATIENT_ASSISTANT=1)
- GET    /conversations/:id            resume: step, version and the last reply re-rendered
- POST   /conversations/:id/messages   one message: typed text or a tapped choice
- POST   /conversations/:id/committed  patient only (plan 70g): after Confirm, match the saved appointment to the draft
- DELETE /conversations/:id            end it
Conversations are owned by their creator: anyone else gets 404. The surface check (403
AI_SURFACE_NOT_AVAILABLE for doctors until plan 70f, and for patients while the switch is off) is in the service. */
export function createAssistantRouter(deps: { service: AssistantService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createAssistantController(deps.service);
  const router = protectedRouter();

  router.get("/status", ...protect(ANY_SIGNED_IN), c.status);
  router.post("/conversations", ...protect(ANY_SIGNED_IN, { body: createConversationBody }), c.create);
  router.get("/conversations/:id", ...protect(ANY_SIGNED_IN, { params: conversationParams }), c.get);
  router.post("/conversations/:id/messages", ...protect(ANY_SIGNED_IN, { params: conversationParams, body: messageBody }), c.message);
  router.post("/conversations/:id/committed", ...protect(ANY_SIGNED_IN, { params: conversationParams, body: committedBody }), c.committed);
  router.delete("/conversations/:id", ...protect(ANY_SIGNED_IN, { params: conversationParams }), c.end);

  return router;
}
