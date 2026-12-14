import { check, index, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { appointments } from "./appointments";
import { createdAt, updatedAt } from "./columns";
import { doctors } from "./doctors";
import { sql } from "drizzle-orm";
import { actionStatus, actionType } from "./enums";
import { patients } from "./patients";
import { profiles } from "./profiles";

export const aiActions = pgTable(
  "ai_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actionType: actionType("action_type").notNull(),
    status: actionStatus("status").notNull().default("pending"),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => profiles.id),
    doctorId: uuid("doctor_id").references(() => doctors.id),
    relatedPatientId: uuid("related_patient_id").references(() => patients.id),
    relatedAppointmentId: uuid("related_appointment_id").references(() => appointments.id),
    payload: jsonb("payload").notNull(),
    aiSummary: text("ai_summary").notNull(),

    /* Legacy (plan 41). sql/011 made it nullable; the assistant (70d) never stores typed text, so it
    writes null. */
    userInput: text("user_input"),

    /* sql/011 (plan 70d-2): who decided the card and when (both or neither), the optional reject note,
    and the sha256 of the single-use draft token (unique, so one draft makes at most one card). */
    decidedBy: uuid("decided_by").references(() => profiles.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    draftTokenHash: text("draft_token_hash"),

    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    /* Plan 39a (sql/004): AI cards stay limited to the booking actions. */
    check("ai_actions_booking_actions_only", sql`${t.actionType} in ('book', 'reschedule', 'cancel')`),
    /* sql/011. */
    check("ai_actions_decided_check", sql`(${t.decidedBy} is null) = (${t.decidedAt} is null)`),
    check("ai_actions_decision_note_length_check", sql`${t.decisionNote} is null or char_length(${t.decisionNote}) <= 500`),
    unique("ai_actions_draft_token_hash_unique").on(t.draftTokenHash),
    index("idx_ai_actions_status").on(t.status),
    index("idx_ai_actions_requested_by").on(t.requestedBy),
    index("idx_ai_actions_doctor").on(t.doctorId),
  ],
);

export type AiAction = typeof aiActions.$inferSelect;
export type NewAiAction = typeof aiActions.$inferInsert;
