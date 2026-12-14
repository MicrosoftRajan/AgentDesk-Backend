import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns";
import { userRole } from "./enums";
import { profiles } from "./profiles";

/* Plan 70c (sql/011): one short-lived row per user and surface. Workflow state only: no typed text,
names, phone numbers or notes. The server deletes it 24 hours after the last activity.

last_reply is a reply descriptor (src/modules/ai/reply-descriptor.ts), never rendered text. The two
generated columns copy its template and kind so the database can tie them to ai_reply_templates
with a composite foreign key (declared in sql/011 only; the registry has no model). */
export const aiConversations = pgTable(
  "ai_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    role: userRole("role").notNull(),
    surface: text("surface").notNull(),
    language: text("language").notNull(),
    step: text("step").notNull().default("idle"),
    intent: text("intent"),
    state: jsonb("state").notNull().default({}),
    version: integer("version").notNull().default(0),
    lastClientMessageId: uuid("last_client_message_id"),
    lastReply: jsonb("last_reply"),
    lastReplyTemplate: text("last_reply_template").generatedAlwaysAs(sql`(last_reply ->> 'template')`),
    lastReplyKind: text("last_reply_kind").generatedAlwaysAs(sql`(last_reply ->> 'kind')`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("ai_conversations_one_per_surface").on(t.profileId, t.surface),
    check("ai_conversations_surface_check", sql`${t.surface} in ('staff', 'doctor', 'patient')`),
    check("ai_conversations_version_check", sql`${t.version} >= 0`),
    index("idx_ai_conversations_expires_at").on(t.expiresAt),
  ],
);

export type AiConversation = typeof aiConversations.$inferSelect;
