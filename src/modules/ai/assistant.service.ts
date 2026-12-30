/* Plans 70d, 70g, 91 to 100: the staff and patient assistants' conversations (docs/09 §6, §7, §10).

One message, start to finish:
1. availability and the per-user limit; load the conversation (missing, expired or not the caller's
   → 404); record the request first (a duplicate in flight → 409, a finished duplicate → its stored
   reply again, with no model call); a stale version → 409;
2. a tapped choice fills the state and goes straight to the flow (no model call); typed text is read by the
   normalizer and by one call to the local model (understanding/extraction-turn.ts for the front desk,
   patient-turn.ts for patients), whose answer the server checks against the message;
3. the flow (assistant.flow.ts) builds the reply descriptor, re-checking any draft against the database;
4. one conditional update saves the state (same version, still live), and the metrics row is closed;
5. the reply is rendered from templates; a draft that may be sent gets its signed, single-use draft token.

Patients (behind AI_PATIENT_ASSISTANT=1): the server reads the message too (extraction/patient.gate.ts).
Requests for someone else, emergencies and medical questions are answered without the model, and no draft is made
for an action the message doesn't ask for. The patient's own Confirm goes through the appointment API; afterwards
the app calls committed(), which reads the saved appointment as the patient, matches it to the draft, and only
then replies answer.committed.

The locks in services/llm/select.ts: while one is on, a staff draft gets no token and isn't saved as a draft, and
a patient's app gets the draft's sentence without the draft. So neither can become a change.

Nothing falls back to another provider: when the model fails, the reply says so. */
import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import type { UserRole } from "../../models/enums";
import type { PatientExtraction, StaffExtraction } from "../../services/llm/select";
import { isLlmError } from "../../services/llm/provider";
import { isFrontDesk, outcomeFor, stepFor } from "./assistant.decision";
import { issueDraftToken } from "./assistant.draft-token";
import { applyChoice, type FlowContext } from "./assistant.flow";
import { normalizeMessage, type Language } from "./assistant.normalize";
import type { ExtractionMeta } from "./extraction/extraction.request";
import type { Known } from "./extraction/patient.rules";
import { readPatientMessage, type PatientReading } from "./extraction/patient.gate";
import { fixedReply, renderReply, type RenderedReply } from "./assistant.replies";
import type { ConversationStateValue, Surface } from "./conversation.state";
import type { ConversationRecord, ConversationsRepository, RequestMetricsValue } from "./conversations.repository";
import type { ReplyDescriptor } from "./reply-descriptor";
import type { ClinicReader } from "./tools/clinic";
import { resolveHandle } from "./tools/handles";
import type { ToolName } from "./tools/specs";
import { continueAfterChoice, runExtractionTurn } from "./understanding/extraction-turn";
import { runPatientTurn } from "./understanding/patient-turn";

export type Caller = { userId: string; role: UserRole };

export const MESSAGE_LIMIT = { max: 20, windowMs: 10 * 60_000 };
/* The whole turn, all model calls and reads included. */
export const TURN_BUDGET_MS = 20_000;
const MAX_TURNS_REMEMBERED = 6;
const LANGUAGES = ["en", "hi", "hinglish"] as const;

export type AssistantDeps = {
  conversations: ConversationsRepository;
  /* The local model for each surface. Undefined when LOCAL_LLM_URL isn't set, and while its circuit breaker is
  open or its health check fails, that assistant reports itself unavailable. */
  staffExtraction?: StaffExtraction;
  patientExtraction?: PatientExtraction;
  /* Migration 011 is present (read once at startup, plan 70d Q1: a soft gate). */
  schemaReady: () => boolean;
  /* Plan 70g (Q3): AI_PATIENT_ASSISTANT=1. Closed when absent. */
  patientSurface?: () => boolean;
  /* A read-only view of the clinic for one verified caller. */
  readerFor: (caller: Caller) => ClinicReader;
  draftKey: Buffer;
  clock: () => Date;
  timeZone: string;
  /* Plan 105: longer when the server loads the model itself. */
  turnBudgetMs?: number;
  limit?: { max: number; windowMs: number };
  /* One line per turn, counts and codes only. Defaults to console.info. */
  log?: (line: string) => void;
};

export type MessageBody = { clientMessageId: string; version: number; text?: string; choice?: { handle: string } };
export type CommittedBody = { version: number; appointmentId: string };
export type MessageResult = { reply: RenderedReply; version: number; requestId: string | null };
export type ConversationView = { id: string; version: number; step: string; expiresAt: string; reply: RenderedReply | null };

const notFound = () => new AppError(404, "CONVERSATION_NOT_FOUND", "This conversation has ended. Start a new one.");
const stale = () => new AppError(409, "CONVERSATION_STALE", "This conversation changed somewhere else. Reload it.");
const closed = () => new AppError(403, "AI_SURFACE_NOT_AVAILABLE", "The assistant isn't available for this account yet");
const mismatch = () => new AppError(409, "COMMIT_MISMATCH", "That appointment doesn't match this draft");

/* Plan 95: the question that is still open on the local path. After a failed turn it is rebuilt from the
remembered turns: which question it was and its choices. */
function openQuestion(conversation: ConversationRecord): ReplyDescriptor | undefined {
  if (conversation.step !== "gathering" && conversation.step !== "awaiting_choice") return undefined;
  const last = conversation.lastReply;
  if (last?.kind !== "error") return last ?? undefined;
  const turn = [...conversation.state.turns].reverse().find((t) => !t.template.startsWith("error."));
  if (!turn?.template.startsWith("question.")) return undefined;
  return { v: 1, kind: "question", template: turn.template, language: conversation.language, ...(turn.handles.length ? { choices: turn.handles } : {}) };
}

/* Each role has one surface (doctors wait for plan 70f). */
const surfaceOf = (role: UserRole): Surface => (isFrontDesk(role) ? "staff" : role === "patient" ? "patient" : "doctor");

export function createAssistantService(deps: AssistantDeps) {
  const limit = deps.limit ?? MESSAGE_LIMIT;
  const recent = new Map<string, number[]>();
  const log = deps.log ?? ((line: string) => console.info(line));

  /* Plan 100: people whose message the local model is answering. One each, so nobody fills its short queue. */
  const answering = new Set<string>();

  /* Each surface depends only on its own model. */
  const localFor = (surface: Surface) => (surface === "staff" ? deps.staffExtraction : surface === "patient" ? deps.patientExtraction : undefined);
  /* The locks in services/llm/select.ts: such a draft is shown and forgotten. */
  const isLocked = (surface: Surface) => (surface === "staff" ? deps.staffExtraction?.draftsCanBeSent === false : surface === "patient" && deps.patientExtraction?.draftsCanBeConfirmed === false);
  const available = (surface: Surface) => {
    const local = localFor(surface);
    return local !== undefined && deps.schemaReady() && local.breaker.state !== "open" && local.healthy?.() !== false;
  };

  function assertAvailable(surface: Surface) {
    if (!available(surface)) throw new AppError(503, "AI_UNAVAILABLE", "The assistant isn't available right now");
  }

  const patientOpen = () => deps.patientSurface?.() === true;

  /* staff: admin and receptionist. patient: the patient role, only with AI_PATIENT_ASSISTANT=1.
  Anything else (doctors, another role's surface) is 403. */
  function assertSurface(caller: Caller, surface: Surface) {
    if (surface !== surfaceOf(caller.role)) throw closed();
    if (surface === "staff") return;
    if (surface === "patient" && patientOpen()) return;
    throw closed();
  }

  /* In memory, per user (single-instance caveat: docs/09 §21). */
  function takeSlot(userId: string) {
    const now = deps.clock().getTime();
    const kept = (recent.get(userId) ?? []).filter((t) => now - t < limit.windowMs);
    if (kept.length >= limit.max) {
      recent.set(userId, kept);
      throw new AppError(429, "AI_RATE_LIMITED", "Too many messages. Try again in a few minutes.");
    }
    kept.push(now);
    recent.set(userId, kept);
  }

  async function render(conversation: Pick<ConversationRecord, "id" | "version" | "updatedAt" | "state" | "step">, descriptor: ReplyDescriptor, caller: Caller) {
    // Draft tokens exist for approval cards, which are front desk only: a patient's draft gets none.
    const draftToken =
      descriptor.kind === "draft" && conversation.step === "draft_ready" && isFrontDesk(caller.role)
        ? issueDraftToken(deps.draftKey, { conversationId: conversation.id, version: conversation.version, updatedAt: conversation.updatedAt })
        : undefined;
    const reply = await renderReply({ descriptor, state: conversation.state, reader: deps.readerFor(caller), role: caller.role, draftToken });
    /* The app offers Confirm for every patient draft it gets, so it only gets one that may be confirmed. A
    locked draft is never "draft_ready". */
    if (caller.role !== "patient" || !reply.draft || (conversation.step === "draft_ready" && !isLocked("patient"))) return reply;
    const { draft: _locked, ...sentence } = reply;
    return sentence;
  }

  /* Plan 98: what the server itself makes of a patient's message. The doctors and the patient's own name are
  only read when the words alone leave a doubt. */
  async function readAsPatient(ctx: FlowContext, text: string, open: ConversationRecord["intent"]): Promise<{ reading: PatientReading; known: Known }> {
    const first = readPatientMessage(text, ctx.today, open);
    if (first.whose === "own" || (first.refusal !== null && first.refusal !== "refused.not_allowed")) return { reading: first, known: {} };
    const [ownName, doctors] = await Promise.all([ctx.reader.ownName(), ctx.reader.listDoctors()]);
    const known = { ownName, doctors: doctors.map((d) => d.fullName) };
    return { reading: readPatientMessage(text, ctx.today, open, known), known };
  }

  function drop(ctx: FlowContext) {
    ctx.state.entities = {};
    ctx.state.draft = undefined;
    ctx.intent = null;
  }

  async function answer(caller: Caller, id: string, body: MessageBody): Promise<MessageResult> {
    // The caller's own surface first (no slot taken for a closed one), then the conversation's.
    assertSurface(caller, surfaceOf(caller.role));
    assertAvailable(surfaceOf(caller.role));
    takeSlot(caller.userId);
    const started = deps.clock();
    const conversation = await deps.conversations.get(id, caller.userId, started);
    if (!conversation) throw notFound();
    assertSurface(caller, conversation.surface);

    const request = await deps.conversations.startRequest(
      { conversationId: conversation.id, profileId: caller.userId, role: caller.role, surface: conversation.surface, clientMessageId: body.clientMessageId },
      started,
    );
    if (request.status === "in_progress") throw new AppError(409, "MESSAGE_IN_PROGRESS", "This message is still being answered");
    if (request.status === "duplicate") {
      if (!request.lastReply) throw stale();
      return { reply: await render(conversation, request.lastReply, caller), version: conversation.version, requestId: null };
    }

    const metrics: Metrics = { rounds: 0, tools: [], inputTokens: 0, outputTokens: 0, retries: 0, provider: null, model: null };
    const finish = async (outcome: string) => {
      const value: RequestMetricsValue = {
        outcome,
        provider: metrics.provider,
        model: metrics.model,
        rounds: Math.min(metrics.rounds, 8),
        tools: metrics.tools.slice(0, 16),
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        latencyMs: deps.clock().getTime() - started.getTime(),
        retries: metrics.retries,
      };
      await deps.conversations.finishRequest(request.requestId, value, deps.clock()).catch(() => undefined);
      log(JSON.stringify({ ai_turn: { requestId: request.requestId, conversationId: conversation.id, role: caller.role, ...value, ...(metrics.promptVersion ? { promptVersion: metrics.promptVersion } : {}), ...(metrics.notes?.length ? { notes: metrics.notes } : {}) } }));
    };

    if (conversation.version !== body.version) {
      await finish("error:stale");
      throw stale();
    }

    let descriptor: ReplyDescriptor;
    let ctx: FlowContext;
    let keepOpen: boolean | undefined;
    try {
      ({ descriptor, ctx, keepOpen } = await runTurn(caller, conversation, body, metrics));
    } catch (error) {
      if (error instanceof AppError) {
        await finish(`error:${error.code === "CHOICE_NOT_OFFERED" ? "choice" : "internal"}`);
        throw error;
      }
      await finish("error:internal");
      throw error;
    }

    const turns = [
      ...ctx.state.turns,
      {
        ...(ctx.intent ? { intent: ctx.intent } : {}),
        template: descriptor.template,
        handles: (descriptor.choices ?? (descriptor.draft ? Object.values(descriptor.draft).filter((v) => /^[PDAS]\d/.test(v)) : [])).slice(0, 10),
      },
    ].slice(-MAX_TURNS_REMEMBERED);
    /* Plan 93, the safety lock: this draft is shown and forgotten. */
    const showOnly = descriptor.kind === "draft" && isLocked(conversation.surface);
    const state: ConversationStateValue = {
      ...ctx.state,
      turns,
      draft: showOnly ? undefined : descriptor.draft,
      ...(showOnly ? { entities: {} } : {}),
    };
    const saved = await deps.conversations.update(
      conversation.id,
      caller.userId,
      conversation.version,
      {
        language: ctx.language,
        step: showOnly ? "idle" : keepOpen ? conversation.step : stepFor(descriptor.kind, descriptor.choices?.length ?? 0),
        intent: showOnly ? null : ctx.intent,
        state,
        lastClientMessageId: body.clientMessageId,
        lastReply: descriptor,
      },
      deps.clock(),
    );
    if (saved.status !== "updated") {
      await finish(saved.status === "stale" ? "error:stale" : "error:not_found");
      throw saved.status === "stale" ? stale() : notFound();
    }
    await finish(outcomeFor(descriptor.kind, descriptor.args?.errorCode));
    return { reply: await render(saved.conversation, descriptor, caller), version: saved.conversation.version, requestId: request.requestId };
  }

  return {
    status() {
      // cards (plan 70e Q2): approval cards work whenever 011 is present, even while the model is off.
      // patient (plan 70g): the patient surface is switched on and the model is available.
      return { available: available("staff"), cards: deps.schemaReady(), patient: patientOpen() && available("patient"), languages: LANGUAGES };
    },

    async createConversation(caller: Caller, body: { surface: Surface; language?: Language }) {
      assertSurface(caller, body.surface);
      assertAvailable(body.surface);
      const conversation = await deps.conversations.create({ profileId: caller.userId, role: caller.role, surface: body.surface, language: body.language ?? "en" }, deps.clock());
      return { id: conversation.id, version: conversation.version, step: conversation.step, expiresAt: conversation.expiresAt.toISOString() };
    },

    async getConversation(caller: Caller, id: string): Promise<ConversationView> {
      assertAvailable(surfaceOf(caller.role));
      const conversation = await deps.conversations.get(id, caller.userId, deps.clock());
      if (!conversation) throw notFound();
      assertSurface(caller, conversation.surface);
      return {
        id: conversation.id,
        version: conversation.version,
        step: conversation.step,
        expiresAt: conversation.expiresAt.toISOString(),
        reply: conversation.lastReply ? await render(conversation, conversation.lastReply, caller) : null,
      };
    },

    async endConversation(caller: Caller, id: string) {
      assertAvailable(surfaceOf(caller.role));
      if (!(await deps.conversations.end(id, caller.userId))) throw notFound();
    },

    async sendMessage(caller: Caller, id: string, body: MessageBody): Promise<MessageResult> {
      if (answering.has(caller.userId)) throw new AppError(409, "MESSAGE_IN_PROGRESS", "Your last message is still being answered");
      answering.add(caller.userId);
      try {
        return await answer(caller, id, body);
      } finally {
        answering.delete(caller.userId);
      }
    },

    /* Plan 70g: after the patient's Confirm saved a change through the appointment API. The server
    reads that appointment as the patient (another patient's visit can't be read) and checks it is
    what the draft described. Only then does it reply answer.committed, built from the saved record,
    and set the conversation back to idle. Anything else is 409 COMMIT_MISMATCH and changes nothing.
    No model call, so no request row and no message slot. */
    async committed(caller: Caller, id: string, body: CommittedBody): Promise<{ reply: RenderedReply; version: number }> {
      assertSurface(caller, "patient");
      // Needs migration 011, not the model: the patient's change is already saved.
      if (!deps.schemaReady()) throw new AppError(503, "AI_UNAVAILABLE", "The assistant isn't available right now");
      const conversation = await deps.conversations.get(id, caller.userId, deps.clock());
      if (!conversation) throw notFound();
      assertSurface(caller, conversation.surface);
      if (conversation.version !== body.version) throw stale();
      const draft = conversation.state.draft;
      if (conversation.step !== "draft_ready" || !draft) throw mismatch();

      const state = conversation.state;
      const doctor = resolveHandle(state, draft.doctor, "doctor");
      const slot = resolveHandle(state, draft.slot, "slot");
      const original = resolveHandle(state, draft.appointment, "appointment");
      const reader = deps.readerFor(caller);
      const [row] = await reader.appointments([body.appointmentId]);
      if (!doctor || !row || row.doctorId !== doctor.id) throw mismatch();

      const atSlot = !!slot && slot.doctorId === doctor.id && row.date === slot.date && row.startTime === slot.startTime && row.status === "scheduled";
      let args: ReplyDescriptor["args"];
      if (draft.action === "book" && atSlot && !original) {
        args = { doctor: draft.doctor, date: row.date, time: row.startTime };
      } else if (draft.action === "reschedule" && atSlot && original && row.rescheduledFrom === original.id) {
        args = { doctor: draft.doctor, newDate: row.date, newTime: row.startTime };
      } else if (draft.action === "cancel" && original && row.id === original.id && row.status === "cancelled") {
        args = { doctor: draft.doctor, appointment: draft.appointment!, date: row.date, time: row.startTime };
      } else {
        throw mismatch();
      }

      const descriptor = fixedReply("answer.committed", conversation.language, args);
      const saved = await deps.conversations.update(
        conversation.id,
        caller.userId,
        conversation.version,
        {
          step: "idle",
          intent: null,
          state: {
            ...state,
            entities: {},
            draft: undefined,
            turns: [...state.turns, { template: descriptor.template, handles: [] }].slice(-MAX_TURNS_REMEMBERED),
          },
          lastReply: descriptor,
        },
        deps.clock(),
      );
      if (saved.status !== "updated") throw saved.status === "stale" ? stale() : notFound();
      return { reply: await render(saved.conversation, descriptor, caller), version: saved.conversation.version };
    },
  };

  async function runTurn(caller: Caller, conversation: ConversationRecord, body: MessageBody, metrics: Metrics): Promise<{ descriptor: ReplyDescriptor; ctx: FlowContext; keepOpen?: boolean }> {
    const reader = deps.readerFor(caller);
    const today = reader.now().date;
    const state: ConversationStateValue = structuredClone(conversation.state);
    /* Plans 95 and 100: started by the hosted model that was removed. Records may still be named, but nothing is
    finished. Such rows are gone 24 hours after the upgrade. */
    const otherPath = state.path !== "local" && conversation.lastReply !== null;
    if (otherPath) Object.assign(state, { entities: {}, draft: undefined, turns: [] });
    state.path = "local";
    const ctx: FlowContext = {
      role: caller.role,
      reader,
      state,
      today,
      messageDate: null,
      intent: otherPath ? null : conversation.intent,
      language: conversation.language,
      timeOptions: [],
      track: async (name, run) => {
        const t0 = Date.now();
        try {
          const value = await run();
          metrics.tools.push({ name, ok: true, ms: Date.now() - t0 });
          return value;
        } catch (error) {
          metrics.tools.push({ name, ok: false, ms: Date.now() - t0 });
          throw error;
        }
      },
    };

    const open = !otherPath ? openQuestion(conversation) : undefined;
    /* A failed turn. If the server had understood the message, the request is as it was before
    it. If only the model was left to read it, the message may have been a correction: nothing stays open. */
    let unread = false;
    const failed = (descriptor: ReplyDescriptor) => {
      const keepOpen = !unread && open !== undefined;
      ctx.state = keepOpen ? { ...structuredClone(conversation.state), path: "local" } : { ...state, entities: {}, draft: undefined, turns: [] };
      ctx.intent = keepOpen ? conversation.intent : null;
      return { descriptor, ctx, keepOpen };
    };

    try {
      if (body.choice) {
        if (otherPath) return { descriptor: fixedReply("question.rephrase", ctx.language), ctx };
        const offered = (open ?? conversation.lastReply)?.choices ?? [];
        const handle = body.choice.handle;
        if (!offered.includes(handle) || !Object.hasOwn(state.handles, handle)) {
          throw new AppError(400, "CHOICE_NOT_OFFERED", "That choice is no longer available");
        }
        applyChoice(ctx, handle);
        return { descriptor: await continueAfterChoice(ctx, handle), ctx };
      }

      const text = body.text ?? "";
      const message = normalizeMessage(text, today);
      if (message.language) ctx.language = message.language;
      ctx.messageDate = message.date;
      const signal = AbortSignal.timeout(deps.turnBudgetMs ?? TURN_BUDGET_MS);

      const openIntent = conversation.step === "idle" || otherPath ? null : conversation.intent;
      const asPatient = caller.role === "patient" ? await readAsPatient(ctx, text, openIntent) : null;
      const reading = asPatient?.reading;
      if (reading?.refusal) {
        drop(ctx);
        return { descriptor: fixedReply(reading.refusal, ctx.language), ctx };
      }

      const onModel = (meta: ExtractionMeta) => {
        metrics.rounds = 1;
        metrics.provider = meta.provider;
        metrics.model = meta.model;
        metrics.promptVersion = meta.promptVersion;
        metrics.inputTokens = meta.inputTokens ?? 0;
        metrics.outputTokens = meta.outputTokens ?? 0;
      };
      const input = {
        text, message, signal, onModel, asked: open, shown: otherPath ? undefined : conversation.lastReply?.draft,
        onUnread: () => void (unread = true),
        note: (code: string) => void (metrics.notes = [...(metrics.notes ?? []), code].slice(0, 12)),
      };
      try {
        const descriptor = asPatient ? await runPatientTurn(ctx, deps.patientExtraction!, { ...input, ...asPatient }) : await runExtractionTurn(ctx, deps.staffExtraction!, input);
        return { descriptor, ctx };
      } catch (error) {
        if (!isLlmError(error)) throw error;
        if (error.code === "bad_output") return failed(fixedReply("question.rephrase", ctx.language));
        return failed(fixedReply("error.ai_unavailable", ctx.language, { errorCode: "ai_unavailable" }));
      }
    } catch (error) {
      if (error instanceof AppError && error.code === "CHOICE_NOT_OFFERED") throw error;
      // A read failed (database, or a record that vanished mid-turn), or something unexpected. Only a code is logged.
      console.error(`[ai] turn failed: ${errorCode(error)}`);
      return failed(fixedReply("error.tool_failed", ctx.language, { errorCode: "tool_failed" }));
    }
  }
}

type Metrics = {
  rounds: number;
  tools: { name: ToolName; ok: boolean; ms: number }[];
  inputTokens: number;
  outputTokens: number;
  retries: number;
  provider: string | null;
  model: string | null;
  /* Logged, not stored. */
  promptVersion?: string;
  /* Plan 95: codes such as "corrected_when" or "patient:unconfirmed". Logged, not stored. */
  notes?: string[];
};

export type AssistantService = ReturnType<typeof createAssistantService>;
