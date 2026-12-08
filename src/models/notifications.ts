import { sql } from "drizzle-orm";
import { boolean, index, pgTable, text, uuid, varchar } from "drizzle-orm/pg-core";
import { aiActions } from "./ai-actions";
import { appointmentChangeRequests } from "./appointment-change-requests";
import { appointments } from "./appointments";
import { createdAt } from "./columns";
import { doctorUnavailability } from "./doctor-unavailability";
import { notificationType } from "./enums";
import { profiles } from "./profiles";

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id),
    title: varchar("title", { length: 200 }).notNull(),
    message: text("message").notNull(),
    type: notificationType("type").notNull(),
    isRead: boolean("is_read").notNull().default(false),
    relatedAppointmentId: uuid("related_appointment_id").references(() => appointments.id),
    relatedAiActionId: uuid("related_ai_action_id").references(() => aiActions.id),
    /* Plan 55 (sql/010): the change request this notification is about, so a tap opens it. */
    relatedChangeRequestId: uuid("related_change_request_id").references(() => appointmentChangeRequests.id),
    /* Plan 55 (sql/010): the time-off or emergency report this notification is about. */
    relatedAbsenceId: uuid("related_absence_id").references(() => doctorUnavailability.id),
    createdAt: createdAt(),
  },
  (t) => [
    index("idx_notifications_user_unread")
      .on(t.userId, t.isRead)
      .where(sql`${t.isRead} = false`),
    index("idx_notifications_ai_action").on(t.relatedAiActionId),
    index("idx_notifications_change_request").on(t.relatedChangeRequestId),
    index("idx_notifications_absence").on(t.relatedAbsenceId),
  ],
);

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
