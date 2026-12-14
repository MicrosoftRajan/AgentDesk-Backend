/* Plan 70c: an in-memory ConversationsRepository with the same rules as the Drizzle one (expiry,
versions, one row per user and surface, zod on every write and read). The shared contract in
conversation-contract.ts runs against both, so the unit suite and the PostgreSQL suite test the same
behaviour. */
import { randomUUID } from "node:crypto";
import { expiresAtFrom, isLive } from "../../src/modules/ai/conversation.state";
import {
  preparePatch,
  RequestMetrics,
  toRecord,
  type ConversationsRepository,
} from "../../src/modules/ai/conversations.repository";
import { readReplyDescriptor } from "../../src/modules/ai/reply-descriptor";

type Row = Parameters<typeof toRecord>[0];
type RequestRow = { id: string; conversationId: string | null; profileId: string | null; clientMessageId: string; outcome: string; createdAt: Date };

export function createMemoryConversationsRepository() {
  const conversations = new Map<string, Row>();
  const requests = new Map<string, RequestRow>();
  const writes: string[] = [];

  const repo: ConversationsRepository = {
    async create(input, now) {
      for (const [id, row] of conversations) {
        if (row.profileId === input.profileId && row.surface === input.surface) conversations.delete(id);
      }
      const row: Row = {
        id: randomUUID(),
        profileId: input.profileId,
        role: input.role,
        surface: input.surface,
        language: input.language,
        step: "idle",
        intent: null,
        state: { handles: {}, entities: {}, turns: [] },
        version: 0,
        lastClientMessageId: null,
        lastReply: null,
        lastReplyTemplate: null,
        lastReplyKind: null,
        expiresAt: expiresAtFrom(now),
        createdAt: now,
        updatedAt: now,
      };
      conversations.set(row.id, row);
      writes.push("create");
      return toRecord(row)!;
    },
    async get(id, profileId, now) {
      const row = conversations.get(id);
      if (!row || row.profileId !== profileId || !isLive(row.expiresAt, now)) return null;
      return toRecord(row);
    },
    async update(id, profileId, expectedVersion, patch, now) {
      const values = preparePatch(patch);
      const row = conversations.get(id);
      if (!row || row.profileId !== profileId || !isLive(row.expiresAt, now)) return { status: "not_found" };
      if (row.version !== expectedVersion) return { status: "stale" };
      const next: Row = { ...row, ...values, version: row.version + 1, expiresAt: expiresAtFrom(now), updatedAt: now };
      conversations.set(id, next);
      writes.push("update");
      return { status: "updated", conversation: toRecord(next)! };
    },
    async end(id, profileId) {
      const row = conversations.get(id);
      if (!row || row.profileId !== profileId) return false;
      conversations.delete(id);
      return true;
    },
    async startRequest(input, now) {
      const existing = [...requests.values()].find(
        (r) => r.conversationId === input.conversationId && r.clientMessageId === input.clientMessageId,
      );
      if (!existing) {
        const id = randomUUID();
        requests.set(id, { id, conversationId: input.conversationId, profileId: input.profileId, clientMessageId: input.clientMessageId, outcome: "in_progress", createdAt: now });
        writes.push("startRequest");
        return { status: "started", requestId: id };
      }
      if (existing.outcome === "in_progress") return { status: "in_progress" };
      const conversation = conversations.get(input.conversationId);
      const lastReply =
        conversation && conversation.profileId === input.profileId && conversation.lastClientMessageId === input.clientMessageId
          ? readReplyDescriptor(conversation.lastReply)
          : null;
      return { status: "duplicate", outcome: existing.outcome, lastReply };
    },
    async finishRequest(requestId, metrics) {
      const m = RequestMetrics.parse(metrics);
      const row = requests.get(requestId);
      if (row) row.outcome = m.outcome;
    },
    async deleteExpiredConversations(now, limit) {
      let removed = 0;
      for (const [id, row] of conversations) {
        if (removed >= limit) break;
        if (!isLive(row.expiresAt, now)) {
          conversations.delete(id);
          removed++;
        }
      }
      return removed;
    },
    async deleteRequestsBefore(cutoff, limit) {
      let removed = 0;
      for (const [id, row] of requests) {
        if (removed >= limit) break;
        if (row.createdAt.getTime() < cutoff.getTime()) {
          requests.delete(id);
          removed++;
        }
      }
      return removed;
    },
  };

  /* Plan 70d-2: what the actions repository does in its transaction when a card is created. */
  function releaseDraft(id: string, profileId: string, version: number, now: Date): boolean {
    const row = conversations.get(id);
    if (!row || row.profileId !== profileId || row.version !== version || row.step !== "draft_ready" || !isLive(row.expiresAt, now)) return false;
    const { draft: _draft, ...state } = row.state as Record<string, unknown>;
    conversations.set(id, { ...row, step: "idle", lastReply: null, lastReplyTemplate: null, lastReplyKind: null, state, version: row.version + 1, expiresAt: expiresAtFrom(now), updatedAt: now });
    writes.push("releaseDraft");
    return true;
  }

  return {
    repo,
    releaseDraft,
    writes,
    count: () => ({ conversations: conversations.size, requests: requests.size }),
    rawConversation: (id: string) => conversations.get(id),
  };
}
