import { sql } from "drizzle-orm";
import { check, index, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt } from "./columns";
import { patients } from "./patients";
import { profiles } from "./profiles";

/* Plan 39e (sql/006): one audit row per doctor "Ask AI" summary request. It never holds the
summary text, notes or visit details: only who asked, about whom, which model, and the outcome. */
export const AI_SUMMARY_STATUSES = ["requested", "ok", "failed", "unavailable"] as const;
export type AiSummaryStatus = (typeof AI_SUMMARY_STATUSES)[number];

export const aiSummaryRequests = pgTable(
  "ai_summary_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => profiles.id),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id),
    status: varchar("status", { length: 20 }).$type<AiSummaryStatus>().notNull().default("requested"),
    model: varchar("model", { length: 100 }).notNull(),
    createdAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    check("ai_summary_requests_status_check", sql`${t.status} in ('requested', 'ok', 'failed', 'unavailable')`),
    index("idx_ai_summary_requests_requested_by").on(t.requestedBy, t.createdAt),
    index("idx_ai_summary_requests_patient").on(t.patientId),
  ],
);

export type AiSummaryRequest = typeof aiSummaryRequests.$inferSelect;
