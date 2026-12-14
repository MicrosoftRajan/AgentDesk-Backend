import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, smallint, text, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import { aiConversations } from "./ai-conversations";
import { createdAt } from "./columns";
import { userRole } from "./enums";
import { profiles } from "./profiles";

/* Plan 70c (sql/011): one metrics row per assistant message. No text and no tool arguments. Kept 90
days. Unique per conversation and client message id, so a retried message is recognised. */
export const aiRequests = pgTable(
  "ai_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id").references(() => aiConversations.id, { onDelete: "set null" }),
    profileId: uuid("profile_id").references(() => profiles.id, { onDelete: "set null" }),
    role: userRole("role").notNull(),
    surface: text("surface").notNull(),
    clientMessageId: uuid("client_message_id").notNull(),
    provider: varchar("provider", { length: 100 }),
    model: varchar("model", { length: 100 }),
    rounds: smallint("rounds").notNull().default(0),
    tools: jsonb("tools").notNull().default([]),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    latencyMs: integer("latency_ms"),
    retries: integer("retries").notNull().default(0),
    outcome: varchar("outcome", { length: 40 }).notNull().default("in_progress"),
    createdAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    unique("ai_requests_conversation_message_unique").on(t.conversationId, t.clientMessageId),
    check("ai_requests_rounds_check", sql`${t.rounds} between 0 and 8`),
    index("idx_ai_requests_created_at").on(t.createdAt),
    index("idx_ai_requests_profile_created").on(t.profileId, t.createdAt),
  ],
);

export type AiRequest = typeof aiRequests.$inferSelect;
