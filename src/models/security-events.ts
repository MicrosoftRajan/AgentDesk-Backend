import { sql } from "drizzle-orm";
import { check, index, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt } from "./columns";
import { users } from "./users";

/* Plan 82 (sql/012). The permanent copy of security events. The server may only add rows. */
export const STORED_SECURITY_EVENTS = [
  "signin_failed",
  "refresh_token_reused",
  "password_reset",
  "stale_role_token",
  "staff_created",
  "staff_role_changed",
  "staff_disabled",
  "staff_enabled",
  "medical_notes_updated",
] as const;

export const securityEvents = pgTable(
  "security_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    event: text("event", { enum: STORED_SECURITY_EVENTS }).notNull(),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    targetId: uuid("target_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "security_events_event_check",
      sql`${t.event} in ('signin_failed', 'refresh_token_reused', 'password_reset', 'stale_role_token', 'staff_created', 'staff_role_changed', 'staff_disabled', 'staff_enabled', 'medical_notes_updated')`,
    ),
    index("security_events_created_idx").on(t.createdAt.desc()),
  ],
);
