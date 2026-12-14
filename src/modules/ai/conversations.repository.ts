/* Plan 70c: storage for assistant conversations (ai_conversations) and request metrics (ai_requests).

Nothing calls this yet: plan 70d adds the conversations API that uses it.

Rules it enforces (docs/09 §10):
- one conversation per user and surface: creating one replaces the old row (a new id, so drafts and
  stale tabs from the old conversation stop matching);
- a conversation is live until expires_at; an expired row reads as missing even before the sweeper
  removes it, and an update never revives it;
- every update is conditional on the version the caller read, and moves expires_at to now + 24 h;
- state and last_reply are validated with zod on every write and every read. last_reply is written
  only through serializeReplyDescriptor, so raw JSON never reaches the column;
- a metrics row is inserted before any model call, unique per conversation and client message id, so a
  retried message is recognised (in progress, or finished with a stored reply). */
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../config/database";
import { aiConversations, aiRequests } from "../../models";
import type { Intent, Language } from "./assistant.envelope";
import {
  ConversationMeta,
  ConversationState,
  expiresAtFrom,
  type ConversationStateValue,
  type Step,
  type Surface,
} from "./conversation.state";
import { readReplyDescriptor, serializeReplyDescriptor, type ReplyDescriptor } from "./reply-descriptor";
import { TOOL_NAMES } from "./tools/specs";

export type Role = "admin" | "receptionist" | "doctor" | "patient";

export type ConversationRecord = {
  id: string;
  profileId: string;
  role: Role;
  surface: Surface;
  language: Language;
  step: Step;
  intent: Intent | null;
  state: ConversationStateValue;
  version: number;
  lastClientMessageId: string | null;
  lastReply: ReplyDescriptor | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export type ConversationPatch = {
  language?: Language;
  step?: Step;
  intent?: Intent | null;
  state?: ConversationStateValue;
  lastClientMessageId?: string | null;
  lastReply?: ReplyDescriptor | null;
};

export type UpdateResult = { status: "updated"; conversation: ConversationRecord } | { status: "stale" } | { status: "not_found" };

export type StartRequestResult =
  | { status: "started"; requestId: string }
  | { status: "in_progress" }
  | { status: "duplicate"; outcome: string; lastReply: ReplyDescriptor | null };

/* What a finished request records. No text and no tool arguments: tool names, success and time only. */
export const RequestMetrics = z
  .object({
    outcome: z.union([z.enum(["answer", "question", "draft", "refused"]), z.string().regex(/^error:[a-z_]{1,33}$/)]),
    provider: z.string().max(100).nullable(),
    model: z.string().max(100).nullable(),
    rounds: z.number().int().min(0).max(8),
    tools: z.array(z.object({ name: z.enum(TOOL_NAMES), ok: z.boolean(), ms: z.number().int().min(0) }).strict()).max(16),
    inputTokens: z.number().int().min(0).nullable(),
    outputTokens: z.number().int().min(0).nullable(),
    latencyMs: z.number().int().min(0).nullable(),
    retries: z.number().int().min(0),
  })
  .strict();
export type RequestMetricsValue = z.infer<typeof RequestMetrics>;

export interface ConversationsRepository {
  /* Replaces any conversation this user has on this surface. Two parallel creates leave one row. */
  create(input: { profileId: string; role: Role; surface: Surface; language: Language }, now: Date): Promise<ConversationRecord>;
  /* Null when missing, not this user's, expired (even before the sweep) or holding invalid state. */
  get(id: string, profileId: string, now: Date): Promise<ConversationRecord | null>;
  update(id: string, profileId: string, expectedVersion: number, patch: ConversationPatch, now: Date): Promise<UpdateResult>;
  /* Ends (deletes) the conversation. False when there was nothing to end. */
  end(id: string, profileId: string): Promise<boolean>;
  startRequest(
    input: { conversationId: string; profileId: string; role: Role; surface: Surface; clientMessageId: string },
    now: Date,
  ): Promise<StartRequestResult>;
  finishRequest(requestId: string, metrics: RequestMetricsValue, now: Date): Promise<void>;
  /* The sweeper's two deletes, in batches. Each returns how many rows it removed. */
  deleteExpiredConversations(now: Date, limit: number): Promise<number>;
  deleteRequestsBefore(cutoff: Date, limit: number): Promise<number>;
}

/* Validates a patch and turns it into column values. Throws (a zod error) before anything is written. */
export function preparePatch(patch: ConversationPatch) {
  const values: {
    language?: Language;
    step?: Step;
    intent?: Intent | null;
    state?: ConversationStateValue;
    lastClientMessageId?: string | null;
    lastReply?: ReplyDescriptor | null;
  } = {};
  const meta = ConversationMeta.partial().parse({
    ...(patch.language !== undefined ? { language: patch.language } : {}),
    ...(patch.step !== undefined ? { step: patch.step } : {}),
    ...(patch.intent !== undefined ? { intent: patch.intent } : {}),
  });
  Object.assign(values, meta);
  if (patch.state !== undefined) values.state = ConversationState.parse(patch.state);
  if (patch.lastClientMessageId !== undefined) values.lastClientMessageId = patch.lastClientMessageId === null ? null : z.uuid().parse(patch.lastClientMessageId);
  if (patch.lastReply !== undefined) values.lastReply = patch.lastReply === null ? null : serializeReplyDescriptor(patch.lastReply);
  return values;
}

type ConversationRow = typeof aiConversations.$inferSelect;

/* Null when the stored row doesn't pass validation (it is then treated as missing). */
export function toRecord(row: ConversationRow): ConversationRecord | null {
  const state = ConversationState.safeParse(row.state);
  const meta = ConversationMeta.safeParse({ language: row.language, step: row.step, intent: row.intent });
  if (!state.success || !meta.success) return null;
  return {
    id: row.id,
    profileId: row.profileId,
    role: row.role,
    surface: row.surface as Surface,
    language: meta.data.language,
    step: meta.data.step,
    intent: meta.data.intent,
    state: state.data,
    version: row.version,
    lastClientMessageId: row.lastClientMessageId,
    lastReply: readReplyDescriptor(row.lastReply),
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createDrizzleConversationsRepository(db: Database["db"]): ConversationsRepository {
  return {
    async create(input, now) {
      const meta = ConversationMeta.parse({ language: input.language, step: "idle", intent: null });
      return db.transaction(async (tx) => {
        await tx
          .delete(aiConversations)
          .where(and(eq(aiConversations.profileId, input.profileId), eq(aiConversations.surface, input.surface)));
        const [inserted] = await tx
          .insert(aiConversations)
          .values({
            profileId: input.profileId,
            role: input.role,
            surface: input.surface,
            language: meta.language,
            step: meta.step,
            intent: null,
            state: ConversationState.parse({}),
            version: 0,
            expiresAt: expiresAtFrom(now),
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: [aiConversations.profileId, aiConversations.surface] })
          .returning();
        /* A parallel create committed first: both callers get that one row. */
        const row =
          inserted ??
          (
            await tx
              .select()
              .from(aiConversations)
              .where(and(eq(aiConversations.profileId, input.profileId), eq(aiConversations.surface, input.surface)))
          )[0];
        const record = row ? toRecord(row) : null;
        if (!record) throw new Error("Conversation was not created");
        return record;
      });
    },

    async get(id, profileId, now) {
      const [row] = await db
        .select()
        .from(aiConversations)
        .where(and(eq(aiConversations.id, id), eq(aiConversations.profileId, profileId), gt(aiConversations.expiresAt, now)));
      return row ? toRecord(row) : null;
    },

    async update(id, profileId, expectedVersion, patch, now) {
      const values = preparePatch(patch);
      const [row] = await db
        .update(aiConversations)
        .set({ ...values, version: sql`${aiConversations.version} + 1`, expiresAt: expiresAtFrom(now), updatedAt: now })
        .where(
          and(
            eq(aiConversations.id, id),
            eq(aiConversations.profileId, profileId),
            eq(aiConversations.version, expectedVersion),
            gt(aiConversations.expiresAt, now),
          ),
        )
        .returning();
      if (row) {
        const conversation = toRecord(row);
        return conversation ? { status: "updated", conversation } : { status: "not_found" };
      }
      const [current] = await db
        .select({ expiresAt: aiConversations.expiresAt })
        .from(aiConversations)
        .where(and(eq(aiConversations.id, id), eq(aiConversations.profileId, profileId)));
      return current && current.expiresAt.getTime() > now.getTime() ? { status: "stale" } : { status: "not_found" };
    },

    async end(id, profileId) {
      const removed = await db
        .delete(aiConversations)
        .where(and(eq(aiConversations.id, id), eq(aiConversations.profileId, profileId)))
        .returning({ id: aiConversations.id });
      return removed.length > 0;
    },

    async startRequest(input, now) {
      const [row] = await db
        .insert(aiRequests)
        .values({
          conversationId: input.conversationId,
          profileId: input.profileId,
          role: input.role,
          surface: input.surface,
          clientMessageId: z.uuid().parse(input.clientMessageId),
          createdAt: now,
        })
        .onConflictDoNothing({ target: [aiRequests.conversationId, aiRequests.clientMessageId] })
        .returning({ id: aiRequests.id });
      if (row) return { status: "started", requestId: row.id };
      const [existing] = await db
        .select({ outcome: aiRequests.outcome })
        .from(aiRequests)
        .where(and(eq(aiRequests.conversationId, input.conversationId), eq(aiRequests.clientMessageId, input.clientMessageId)));
      if (!existing || existing.outcome === "in_progress") return { status: "in_progress" };
      const [conversation] = await db
        .select({ lastReply: aiConversations.lastReply })
        .from(aiConversations)
        .where(
          and(
            eq(aiConversations.id, input.conversationId),
            eq(aiConversations.profileId, input.profileId),
            eq(aiConversations.lastClientMessageId, input.clientMessageId),
          ),
        );
      return { status: "duplicate", outcome: existing.outcome, lastReply: readReplyDescriptor(conversation?.lastReply) };
    },

    async finishRequest(requestId, metrics, now) {
      const m = RequestMetrics.parse(metrics);
      await db
        .update(aiRequests)
        .set({
          outcome: m.outcome,
          provider: m.provider,
          model: m.model,
          rounds: m.rounds,
          tools: m.tools,
          inputTokens: m.inputTokens,
          outputTokens: m.outputTokens,
          latencyMs: m.latencyMs,
          retries: m.retries,
          completedAt: now,
        })
        .where(eq(aiRequests.id, requestId));
    },

    async deleteExpiredConversations(now, limit) {
      const result = await db.execute(sql`
        delete from ai_conversations where id in (
          select id from ai_conversations where expires_at <= ${now} order by expires_at limit ${limit})`);
      return result.rowCount ?? 0;
    },

    async deleteRequestsBefore(cutoff, limit) {
      const result = await db.execute(sql`
        delete from ai_requests where id in (
          select id from ai_requests where created_at < ${cutoff} order by created_at limit ${limit})`);
      return result.rowCount ?? 0;
    },
  };
}
