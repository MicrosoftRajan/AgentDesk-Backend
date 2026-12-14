/* Plan 70d-2: storage for approval cards (ai_actions, with sql/011's decision columns).

- A card is created in one transaction with two other writes: its conversation goes back to idle with
  the draft cleared (conditional on the version the draft token names, so a token works once even
  before the unique hash is reached), and every admin except the sender gets an action_pending
  notification.
- ai_summary holds no names (plan 70d Q3): "book · 2026-12-14 10:30". Names are joined at read time.
- user_input is null: the assistant never stores typed text.
- Approve is not here: it runs inside the appointment writer's transaction (AppointmentsTx
  .decideAiAction). Reject and the expiry sweep are conditional updates on status = 'pending'.
Only this module's service calls it, and only when migration 011 is present. */
import { and, count, desc, eq, gt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { uniqueViolation } from "../../common/db-errors";
import type { Database } from "../../config/database";
import { aiActions, aiConversations, appointments, doctors, notifications, patients, profiles } from "../../models";
import type { UserRole } from "../../models/enums";
import { expiresAtFrom } from "./conversation.state";

export type CardAction = "book" | "reschedule" | "cancel";
export type CardStatus = "pending" | "approved" | "rejected" | "expired";

/* What a card carries for its approval: IDs, the target date and time, and a booking's reason. */
export type CardPayload = {
  v: 1;
  action: CardAction;
  patientId: string;
  doctorId: string;
  /* The new time for book and reschedule; the appointment's own time for cancel. */
  date: string;
  startTime: string;
  appointmentId?: string;
  reason?: string;
};

export type NewCard = {
  action: CardAction;
  requestedBy: string;
  doctorId: string;
  patientId: string;
  appointmentId: string | null;
  payload: CardPayload;
  aiSummary: string;
  draftTokenHash: string;
  expiresAt: Date;
};

/* A card with the names joined at read time. status is as stored: the service treats a pending card
past expires_at as expired. */
export type CardRow = {
  id: string;
  action: CardAction;
  status: CardStatus;
  payload: CardPayload;
  requestedBy: string;
  requesterRole: UserRole;
  requesterName: string;
  doctorId: string | null;
  doctorName: string | null;
  specialization: string | null;
  patientId: string | null;
  patientName: string | null;
  appointmentId: string | null;
  /* The appointment as it is now (reschedule and cancel). */
  appointmentDate: string | null;
  appointmentStartTime: string | null;
  decidedBy: string | null;
  deciderName: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  expiresAt: Date;
  createdAt: Date;
};

export type CardNotice = { title: string; message: string };

export type CreateResult = { status: "created"; id: string; notified: string[] } | { status: "draft_invalid" };

export type CardCounts = Record<CardStatus, number>;

export const emptyCounts = (): CardCounts => ({ pending: 0, approved: 0, rejected: 0, expired: 0 });

export interface ActionsRepository {
  create(input: { card: NewCard; release: { conversationId: string; profileId: string; version: number }; notice: CardNotice; now: Date }): Promise<CreateResult>;
  get(id: string): Promise<CardRow | undefined>;
  list(filter: { requestedBy?: string; status?: CardStatus; now: Date; limit: number; offset: number }): Promise<{ rows: CardRow[]; total: number }>;
  /* Plan 70e (Q2): cards by effective status. A pending card past expires_at counts as expired. */
  counts(filter: { requestedBy?: string; now: Date }): Promise<CardCounts>;
  /* Pending and unexpired → rejected. False when it wasn't. */
  reject(id: string, decidedBy: string, note: string | null, now: Date): Promise<boolean>;
  /* Pending cards past expires_at → expired, oldest first, at most `limit`. */
  expireDue(now: Date, limit: number): Promise<Array<{ id: string; requestedBy: string }>>;
}

/* "book · 2026-12-14 10:30": no names (Q3). */
export const cardSummary = (payload: Pick<CardPayload, "action" | "date" | "startTime">) => `${payload.action} · ${payload.date} ${payload.startTime}`;

const hhmm = (time: string | null) => (time ? time.slice(0, 5) : null);

class DraftInvalid extends Error {}

export function createDrizzleActionsRepository(db: Database["db"]): ActionsRepository {
  const requester = alias(profiles, "requester");
  const decider = alias(profiles, "decider");
  const doctorProfile = alias(profiles, "doctor_profile");

  const columns = {
    id: aiActions.id,
    action: aiActions.actionType,
    status: aiActions.status,
    payload: aiActions.payload,
    requestedBy: aiActions.requestedBy,
    requesterRole: requester.role,
    requesterName: requester.fullName,
    doctorId: aiActions.doctorId,
    doctorName: doctorProfile.fullName,
    specialization: doctors.specialization,
    patientId: aiActions.relatedPatientId,
    patientName: patients.fullName,
    appointmentId: aiActions.relatedAppointmentId,
    appointmentDate: appointments.appointmentDate,
    appointmentStartTime: appointments.startTime,
    decidedBy: aiActions.decidedBy,
    deciderName: decider.fullName,
    decidedAt: aiActions.decidedAt,
    decisionNote: aiActions.decisionNote,
    expiresAt: aiActions.expiresAt,
    createdAt: aiActions.createdAt,
  };

  const base = () =>
    db
      .select(columns)
      .from(aiActions)
      .innerJoin(requester, eq(requester.id, aiActions.requestedBy))
      .leftJoin(doctors, eq(doctors.id, aiActions.doctorId))
      .leftJoin(doctorProfile, eq(doctorProfile.id, doctors.profileId))
      .leftJoin(patients, eq(patients.id, aiActions.relatedPatientId))
      .leftJoin(appointments, eq(appointments.id, aiActions.relatedAppointmentId))
      .leftJoin(decider, eq(decider.id, aiActions.decidedBy));

  type Selected = Awaited<ReturnType<ReturnType<typeof base>["execute"]>>[number];
  const toRow = (r: Selected): CardRow => ({
    ...r,
    action: r.action as CardAction,
    payload: r.payload as CardPayload,
    appointmentStartTime: hhmm(r.appointmentStartTime),
  });

  function statusWhere(status: CardStatus | undefined, now: Date): SQL | undefined {
    if (!status) return undefined;
    if (status === "pending") return and(eq(aiActions.status, "pending"), gt(aiActions.expiresAt, now));
    if (status === "expired") return or(eq(aiActions.status, "expired"), and(eq(aiActions.status, "pending"), lte(aiActions.expiresAt, now)));
    return eq(aiActions.status, status);
  }

  return {
    async create({ card, release, notice, now }) {
      try {
        return await db.transaction(async (tx) => {
          const released = await tx
            .update(aiConversations)
            .set({
              step: "idle",
              lastReply: null,
              state: sql`${aiConversations.state} - 'draft'`,
              version: sql`${aiConversations.version} + 1`,
              expiresAt: expiresAtFrom(now),
              updatedAt: now,
            })
            .where(
              and(
                eq(aiConversations.id, release.conversationId),
                eq(aiConversations.profileId, release.profileId),
                eq(aiConversations.version, release.version),
                eq(aiConversations.step, "draft_ready"),
                gt(aiConversations.expiresAt, now),
              ),
            )
            .returning({ id: aiConversations.id });
          if (released.length !== 1) throw new DraftInvalid();

          let id: string;
          try {
            const [row] = await tx
              .insert(aiActions)
              .values({
                actionType: card.action,
                status: "pending",
                requestedBy: card.requestedBy,
                doctorId: card.doctorId,
                relatedPatientId: card.patientId,
                relatedAppointmentId: card.appointmentId,
                payload: card.payload,
                aiSummary: card.aiSummary,
                userInput: null,
                draftTokenHash: card.draftTokenHash,
                expiresAt: card.expiresAt,
                createdAt: now,
                updatedAt: now,
              })
              .returning({ id: aiActions.id });
            id = row!.id;
          } catch (error) {
            if (uniqueViolation(error) === "ai_actions_draft_token_hash_unique") throw new DraftInvalid();
            throw error;
          }

          const admins = await tx
            .select({ id: profiles.id })
            .from(profiles)
            .where(and(eq(profiles.role, "admin"), ne(profiles.id, card.requestedBy)))
            .orderBy(profiles.id);
          for (const admin of admins) {
            await tx.insert(notifications).values({
              userId: admin.id,
              type: "action_pending",
              title: notice.title,
              message: notice.message,
              relatedAppointmentId: card.appointmentId,
              relatedAiActionId: id,
            });
          }
          return { status: "created" as const, id, notified: admins.map((a) => a.id) };
        });
      } catch (error) {
        if (error instanceof DraftInvalid) return { status: "draft_invalid" };
        throw error;
      }
    },

    async get(id) {
      const [row] = await base().where(eq(aiActions.id, id)).limit(1);
      return row ? toRow(row) : undefined;
    },

    async list({ requestedBy, status, now, limit, offset }) {
      const where = and(requestedBy ? eq(aiActions.requestedBy, requestedBy) : undefined, statusWhere(status, now));
      const [rows, [total]] = await Promise.all([
        base().where(where).orderBy(desc(aiActions.createdAt), desc(aiActions.id)).limit(limit).offset(offset),
        db.select({ n: count() }).from(aiActions).where(where),
      ]);
      return { rows: rows.map(toRow), total: total?.n ?? 0 };
    },

    async counts({ requestedBy, now }) {
      const effective = sql<string>`case when ${aiActions.status} = 'pending' and ${aiActions.expiresAt} <= ${now.toISOString()}::timestamptz then 'expired' else ${aiActions.status}::text end`;
      const rows = await db
        .select({ status: effective, n: count() })
        .from(aiActions)
        .where(requestedBy ? eq(aiActions.requestedBy, requestedBy) : undefined)
        // By position: the expression's timestamp is a bind parameter, so it can't be repeated here.
        .groupBy(sql`1`);
      const counts = emptyCounts();
      for (const r of rows) if (r.status in counts) counts[r.status as CardStatus] = Number(r.n);
      return counts;
    },

    async reject(id, decidedBy, note, now) {
      const rows = await db
        .update(aiActions)
        .set({ status: "rejected", decidedBy, decidedAt: now, decisionNote: note, updatedAt: now })
        .where(and(eq(aiActions.id, id), eq(aiActions.status, "pending"), gt(aiActions.expiresAt, now)))
        .returning({ id: aiActions.id });
      return rows.length === 1;
    },

    async expireDue(now, limit) {
      const due = db
        .select({ id: aiActions.id })
        .from(aiActions)
        .where(and(eq(aiActions.status, "pending"), lte(aiActions.expiresAt, now)))
        .orderBy(aiActions.expiresAt)
        .limit(limit)
        .for("update", { skipLocked: true });
      return db
        .update(aiActions)
        .set({ status: "expired", updatedAt: now })
        .where(and(sql`${aiActions.id} in (${due})`, eq(aiActions.status, "pending")))
        .returning({ id: aiActions.id, requestedBy: aiActions.requestedBy });
    },
  };
}
