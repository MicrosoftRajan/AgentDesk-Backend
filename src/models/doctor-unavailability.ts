import { sql } from "drizzle-orm";
import { check, date, index, pgTable, text, time, timestamp, uuid } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns";
import { doctors } from "./doctors";
import { absenceKind, absenceStatus } from "./enums";
import { profiles } from "./profiles";

/* Days off and, since plan 55 (sql/010), the one place for leave, blocked time and emergencies.

- No times: whole days from start_date to end_date. Times: a window on one date (start_date = end_date).
- kind: leave (whole days), blocked_time (always a window) or emergency (either).
- status: approved rows block free times, and so does a pending emergency. Pending leave and blocked
  time block nothing until an admin approves them. A block never cancels or moves an appointment.
- Every row saved before 010 reads as approved whole-day leave with no requester: today's behaviour.
- reason is the doctor's own words; it is shown to admins and that doctor only. */
export const doctorUnavailability = pgTable(
  "doctor_unavailability",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    reason: text("reason"),
    /* Plan 55 (sql/010). */
    startTime: time("start_time"),
    endTime: time("end_time"),
    kind: absenceKind("kind").notNull().default("leave"),
    status: absenceStatus("status").notNull().default("approved"),
    requestedBy: uuid("requested_by").references(() => profiles.id),
    decidedBy: uuid("decided_by").references(() => profiles.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("doctor_unavailability_date_order_check", sql`${t.endDate} >= ${t.startDate}`),
    check(
      "doctor_unavailability_times_check",
      sql`(${t.startTime} is null) = (${t.endTime} is null) and (${t.startTime} is null or (${t.endTime} > ${t.startTime} and ${t.startDate} = ${t.endDate}))`,
    ),
    check(
      "doctor_unavailability_kind_times_check",
      sql`(${t.kind} = 'leave' and ${t.startTime} is null) or (${t.kind} = 'blocked_time' and ${t.startTime} is not null) or ${t.kind} = 'emergency'`,
    ),
    check(
      "doctor_unavailability_decided_check",
      sql`(${t.status} = 'pending' and ${t.decidedAt} is null) or ${t.status} = 'approved' or (${t.status} in ('rejected', 'withdrawn') and ${t.decidedAt} is not null)`,
    ),
    check("doctor_unavailability_note_length_check", sql`${t.decisionNote} is null or char_length(${t.decisionNote}) <= 500`),
    index("idx_unavailability_doctor_dates").on(t.doctorId, t.startDate, t.endDate),
    index("idx_unavailability_doctor_status_dates").on(t.doctorId, t.status, t.startDate, t.endDate),
  ],
);

export type DoctorUnavailability = typeof doctorUnavailability.$inferSelect;
export type NewDoctorUnavailability = typeof doctorUnavailability.$inferInsert;
