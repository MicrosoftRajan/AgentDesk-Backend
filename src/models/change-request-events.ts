import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { appointmentChangeRequests } from "./appointment-change-requests";
import { createdAt } from "./columns";
import { doctorUnavailability } from "./doctor-unavailability";
import { userRole } from "./enums";
import { profiles } from "./profiles";

/* Plan 55 (sql/010). Insert-only audit: one row for every status change of a change request or an
absence (exactly one of the two), with who did it and in which role. details holds IDs, dates and times
only (e.g. the proposal), never names or the doctor's reason. The app role may select and insert, never
update or delete. */
export const changeRequestEvents = pgTable(
  "change_request_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    changeRequestId: uuid("change_request_id").references(() => appointmentChangeRequests.id),
    absenceId: uuid("absence_id").references(() => doctorUnavailability.id),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => profiles.id),
    actorRole: userRole("actor_role").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
    note: text("note"),
    details: jsonb("details"),
    createdAt: createdAt(),
  },
  (t) => [
    check("change_request_events_target_check", sql`num_nonnulls(${t.changeRequestId}, ${t.absenceId}) = 1`),
    check("change_request_events_note_length_check", sql`${t.note} is null or char_length(${t.note}) <= 500`),
    index("idx_change_request_events_request").on(t.changeRequestId, t.createdAt),
    index("idx_change_request_events_absence").on(t.absenceId, t.createdAt),
  ],
);

export type ChangeRequestEvent = typeof changeRequestEvents.$inferSelect;
export type NewChangeRequestEvent = typeof changeRequestEvents.$inferInsert;
