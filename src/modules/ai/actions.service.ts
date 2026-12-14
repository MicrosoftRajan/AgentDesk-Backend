/* Plan 70d-2: approval cards (docs/09 §8, plan 70d §8–§9).

A staff member's verified draft becomes a pending card; a different admin approves or rejects it;
an unattended card expires after 30 minutes. Only an approval changes an appointment, through the
same writer as a direct change (day lock, row lock, slot recheck, appointment and history row), with
the card flipped to approved inside that same transaction.

- Create: the draft token must be genuine and unexpired, name the caller's live conversation at the
  same version with a ready draft, and the draft's records must still pass the database checks (slot
  free, doctor active, appointment upcoming and scheduled). The card, the conversation going back to
  idle, and the admins' notifications commit together. The token's sha256 is unique, so one draft
  makes one card.
- Approve: admins only, never the sender. A double approve or a race with expiry saves nothing
  (ACTION_NOT_PENDING); a slot taken since the card was made gives 409 SLOT_NOT_AVAILABLE with
  alternatives, and the card stays pending.
- Reject: admins only, never the sender; the appointment isn't touched.
- Reads: an admin sees every card, anyone else only their own. Names are joined at read time.
Live events go out only after commit. Nothing here logs text, names or tokens. */
import { AppError } from "../../common/http";
import { pageInfo } from "../../common/schemas";
import type { UserRole } from "../../models/enums";
import { timeToMinutes } from "../../utils/clinic-time";
import { notificationDate } from "../../utils/notification-date";
import { createChangeAnnouncer, safely, type AppointmentNotifier } from "../appointments/appointments.announce";
import type { AppointmentsRepository, AppointmentsTx } from "../appointments/appointments.repository";
import type { AppointmentView, CommittedChange } from "../appointments/appointments.types";
import { createAppointmentWriter, type Actor, type WriteOptions } from "../appointments/appointments.writer";
import type { LiveHub } from "../live/live.hub";
import { cardSummary, type ActionsRepository, type CardAction, type CardPayload, type CardRow, type CardStatus } from "./actions.repository";
import type { CreateActionBody, ListActionsQuery, RejectBody } from "./actions.validation";
import { draftTokenHash, issueDraftToken, verifyDraftToken } from "./assistant.draft-token";
import type { Caller } from "./assistant.service";
import type { ConversationStateValue } from "./conversation.state";
import type { ConversationsRepository } from "./conversations.repository";

type Draft = NonNullable<ConversationStateValue["draft"]>;
import type { ClinicReader } from "./tools/clinic";
import { resolveHandle } from "./tools/handles";

export const CARD_TTL_MS = 30 * 60_000;
export const CARD_LIMIT = { max: 10, windowMs: 10 * 60_000 };

export type ActionsServiceDeps = {
  actions: ActionsRepository;
  conversations: ConversationsRepository;
  appointmentsRepo: AppointmentsRepository;
  readerFor: (caller: Caller) => ClinicReader;
  draftKey: Buffer;
  clock: () => Date;
  timeZone: string;
  /* Migration 011 is present. Cards need no model, so the provider and its breaker don't gate them. */
  schemaReady: () => boolean;
  live?: { hub: LiveHub };
  notifier?: AppointmentNotifier;
  limit?: { max: number; windowMs: number };
};

/* What the app gets for one card. No login IDs: the sender is a name and a role. */
export type CardView = {
  id: string;
  action: CardAction;
  status: CardStatus;
  createdAt: string;
  expiresAt: string;
  requestedBy: { name: string; role: UserRole };
  sentByMe: boolean;
  canDecide: boolean;
  doctor: { id: string; name: string; specialization: string } | null;
  patient: { id: string; name: string } | null;
  /* The new time for book and reschedule; the visit's own time for cancel. */
  date: string;
  startTime: string;
  /* The visit as it is now (reschedule and cancel). */
  appointment: { id: string; date: string | null; startTime: string | null } | null;
  reason: string | null;
  decidedBy: { name: string } | null;
  decidedAt: string | null;
  decisionNote: string | null;
};

const invalid = () => new AppError(400, "DRAFT_INVALID", "This draft can't be sent any more. Ask the assistant again.");
const notFound = () => new AppError(404, "ACTION_NOT_FOUND", "Approval request not found");
const notPending = () => new AppError(409, "ACTION_NOT_PENDING", "This request has already been decided or has expired");
const selfDecision = () => new AppError(403, "SELF_DECISION", "Another admin must decide a request you sent");
const slotGone = () => new AppError(409, "SLOT_NOT_AVAILABLE", "That time is not available any more");
const notChangeable = () => new AppError(409, "APPOINTMENT_NOT_CHANGEABLE", "Only an upcoming scheduled appointment can be changed");

const VERB: Record<CardAction, string> = { book: "booking", reschedule: "time change", cancel: "cancellation" };

/* The admins' notification: no names (plan 70d Q3), just what and when. */
export const cardNotice = (payload: Pick<CardPayload, "action" | "date" | "startTime">) => ({
  title: "Approval needed",
  message: `A ${VERB[payload.action]} for ${notificationDate(payload.date)} at ${payload.startTime} is waiting for approval.`,
});

export function createActionsService(deps: ActionsServiceDeps) {
  const writer = createAppointmentWriter({ repo: deps.appointmentsRepo, clock: deps.clock, timeZone: deps.timeZone });
  const announceChange = createChangeAnnouncer(deps);
  const limit = deps.limit ?? CARD_LIMIT;
  const recent = new Map<string, number[]>();

  function assertReady() {
    if (!deps.schemaReady()) throw new AppError(503, "AI_UNAVAILABLE", "The assistant isn't available right now");
  }

  function takeSlot(userId: string) {
    const now = deps.clock().getTime();
    const kept = (recent.get(userId) ?? []).filter((t) => now - t < limit.windowMs);
    if (kept.length >= limit.max) {
      recent.set(userId, kept);
      throw new AppError(429, "AI_RATE_LIMITED", "Too many requests sent for approval. Try again in a few minutes.");
    }
    kept.push(now);
    recent.set(userId, kept);
  }

  const effective = (card: CardRow, now: Date): CardStatus =>
    card.status === "pending" && card.expiresAt.getTime() <= now.getTime() ? "expired" : card.status;

  function view(card: CardRow, caller: Caller, now: Date): CardView {
    const status = effective(card, now);
    const sentByMe = card.requestedBy === caller.userId;
    return {
      id: card.id,
      action: card.action,
      status,
      createdAt: card.createdAt.toISOString(),
      expiresAt: card.expiresAt.toISOString(),
      requestedBy: { name: card.requesterName, role: card.requesterRole },
      sentByMe,
      canDecide: caller.role === "admin" && !sentByMe && status === "pending",
      doctor: card.doctorId && card.doctorName ? { id: card.doctorId, name: card.doctorName, specialization: card.specialization ?? "" } : null,
      patient: card.patientId && card.patientName ? { id: card.patientId, name: card.patientName } : null,
      date: card.payload.date,
      startTime: card.payload.startTime,
      appointment: card.appointmentId ? { id: card.appointmentId, date: card.appointmentDate, startTime: card.appointmentStartTime } : null,
      reason: card.payload.reason ?? null,
      decidedBy: card.deciderName ? { name: card.deciderName } : null,
      decidedAt: card.decidedAt ? card.decidedAt.toISOString() : null,
      decisionNote: card.decisionNote,
    };
  }

  function publish(card: { id: string; requestedBy: string }, notified: readonly string[] = []) {
    const hub = deps.live?.hub;
    if (!hub) return;
    safely("Live publish ai_action.changed", () => hub.publish({ type: "ai_action.changed", actionId: card.id, requestedBy: card.requestedBy }));
    for (const userId of new Set(notified)) {
      safely("Live publish notifications.changed", () => hub.publish({ type: "notifications.changed", userId }));
    }
  }

  /* A card the caller may see: an admin sees all, anyone else only their own. */
  async function visible(caller: Caller, id: string): Promise<CardRow> {
    const card = await deps.actions.get(id);
    if (!card || (caller.role !== "admin" && card.requestedBy !== caller.userId)) throw notFound();
    return card;
  }

  /* A card an admin (not its sender) may decide now. */
  async function decidable(caller: Caller, id: string): Promise<CardRow> {
    if (caller.role !== "admin") throw notFound();
    const card = await visible(caller, id);
    if (card.requestedBy === caller.userId) throw selfDecision();
    if (effective(card, deps.clock()) !== "pending") throw notPending();
    return card;
  }

  /* The draft, checked again against the database right now. */
  async function verifiedPayload(caller: Caller, state: ConversationStateValue, draft: Draft): Promise<CardPayload> {
    const reader = deps.readerFor(caller);
    const now = reader.now();
    const r = resolveDraft(state, draft);
    const upcoming = (a: { date: string; startTime: string }) => a.date > now.date || (a.date === now.date && timeToMinutes(a.startTime) > now.minutes);

    const doctorId = r.doctor?.id;
    if (!doctorId) throw invalid();
    const [doctor] = await reader.doctors([doctorId]);
    if (!doctor?.isActive) throw invalid();

    if (draft.action === "book") {
      if (!r.patient || !r.slot || r.slot.doctorId !== doctorId) throw invalid();
      const [patient] = await reader.patients([r.patient.id]);
      if (!patient) throw invalid();
      if (!(await reader.freeSlots(doctorId, r.slot.date)).includes(r.slot.startTime)) throw slotGone();
      return { v: 1, action: "book", patientId: patient.id, doctorId, date: r.slot.date, startTime: r.slot.startTime };
    }

    if (!r.appointment) throw invalid();
    const [appointment] = await reader.appointments([r.appointment.id]);
    if (!appointment || !appointment.patientId || appointment.doctorId !== doctorId) throw invalid();
    if (appointment.status !== "scheduled" || !upcoming(appointment)) throw notChangeable();

    if (draft.action === "cancel") {
      return { v: 1, action: "cancel", patientId: appointment.patientId, doctorId, date: appointment.date, startTime: appointment.startTime, appointmentId: appointment.id };
    }
    if (!r.slot || r.slot.doctorId !== doctorId) throw invalid();
    if (r.slot.date === appointment.date && r.slot.startTime === appointment.startTime) throw invalid();
    if (!(await reader.freeSlots(doctorId, r.slot.date)).includes(r.slot.startTime)) throw slotGone();
    return { v: 1, action: "reschedule", patientId: appointment.patientId, doctorId, date: r.slot.date, startTime: r.slot.startTime, appointmentId: appointment.id };
  }

  return {
    async create(caller: Caller, body: CreateActionBody): Promise<CardView> {
      if (caller.role !== "admin" && caller.role !== "receptionist") throw new AppError(403, "AI_SURFACE_NOT_AVAILABLE", "The assistant isn't available for this account yet");
      assertReady();
      takeSlot(caller.userId);
      const now = deps.clock();

      const claims = verifyDraftToken(deps.draftKey, body.draftToken, now);
      if (!claims) throw invalid();
      const conversation = await deps.conversations.get(claims.conversationId, caller.userId, now);
      if (!conversation || conversation.version !== claims.version || conversation.step !== "draft_ready") throw invalid();
      const draft = conversation.state.draft;
      const shown = conversation.lastReply?.draft;
      if (!draft || !shown || JSON.stringify(draft) !== JSON.stringify(shown)) throw invalid();
      // The token must be the one this exact saved conversation issues (expiry from its updatedAt).
      if (issueDraftToken(deps.draftKey, { conversationId: conversation.id, version: conversation.version, updatedAt: conversation.updatedAt }) !== body.draftToken) throw invalid();

      const checked = await verifiedPayload(caller, conversation.state, draft);
      const payload: CardPayload = checked.action === "book" && body.reason ? { ...checked, reason: body.reason } : checked;

      const created = await deps.actions.create({
        card: {
          action: payload.action,
          requestedBy: caller.userId,
          doctorId: payload.doctorId,
          patientId: payload.patientId,
          appointmentId: payload.appointmentId ?? null,
          payload,
          aiSummary: cardSummary(payload),
          draftTokenHash: draftTokenHash(body.draftToken),
          expiresAt: new Date(now.getTime() + CARD_TTL_MS),
        },
        release: { conversationId: conversation.id, profileId: caller.userId, version: conversation.version },
        notice: cardNotice(payload),
        now,
      });
      if (created.status !== "created") throw invalid();
      publish({ id: created.id, requestedBy: caller.userId }, created.notified);
      const card = await deps.actions.get(created.id);
      if (!card) throw notFound();
      return view(card, caller, now);
    },

    async list(caller: Caller, query: ListActionsQuery) {
      assertReady();
      const now = deps.clock();
      // Admins see every card; a receptionist sees their own. Counts follow the same scope (plan 70e Q2).
      const requestedBy = caller.role === "admin" ? undefined : caller.userId;
      const [{ rows, total }, counts] = await Promise.all([
        deps.actions.list({ requestedBy, status: query.status, now, limit: query.pageSize, offset: (query.page - 1) * query.pageSize }),
        deps.actions.counts({ requestedBy, now }),
      ]);
      return { actions: rows.map((row) => view(row, caller, now)), counts, pagination: pageInfo(query, total) };
    },

    async get(caller: Caller, id: string): Promise<CardView> {
      assertReady();
      return view(await visible(caller, id), caller, deps.clock());
    },

    async approve(caller: Caller, id: string): Promise<{ action: CardView; appointment: AppointmentView }> {
      assertReady();
      const card = await decidable(caller, id);
      const p = card.payload;
      const actor: Actor = { userId: card.requestedBy, role: card.requesterRole, approvedBy: caller.userId, aiActionId: card.id };
      const options: WriteOptions = {
        inTx: async (tx: AppointmentsTx) => {
          if (!(await tx.decideAiAction(card.id, caller.userId, deps.clock()))) throw notPending();
        },
      };
      let change: CommittedChange;
      if (p.action === "book") {
        change = await writer.book(actor, { patientId: p.patientId, doctorId: p.doctorId, date: p.date, startTime: p.startTime, reason: p.reason ?? null }, options);
      } else if (p.action === "reschedule") {
        change = await writer.reschedule(actor, p.appointmentId!, { date: p.date, startTime: p.startTime }, options);
      } else {
        change = await writer.cancel(actor, p.appointmentId!, options);
      }
      announceChange(change);
      publish(card);
      const decided = await deps.actions.get(card.id);
      return { action: view(decided ?? card, caller, deps.clock()), appointment: change.view };
    },

    async reject(caller: Caller, id: string, body: RejectBody): Promise<CardView> {
      assertReady();
      const card = await decidable(caller, id);
      const now = deps.clock();
      if (!(await deps.actions.reject(card.id, caller.userId, body.note ?? null, now))) throw notPending();
      publish(card);
      const decided = await deps.actions.get(card.id);
      return view(decided ?? card, caller, now);
    },
  };
}

/* The draft's handles resolved through the conversation's own handle table. */
function resolveDraft(state: ConversationStateValue, draft: Draft) {
  return {
    doctor: resolveHandle(state, draft.doctor, "doctor"),
    slot: resolveHandle(state, draft.slot, "slot"),
    patient: resolveHandle(state, draft.patient, "patient"),
    appointment: resolveHandle(state, draft.appointment, "appointment"),
  };
}

export type ActionsService = ReturnType<typeof createActionsService>;
