import { sql } from "drizzle-orm";
import { check, pgTable, smallint, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { appointments } from "./appointments";
import { createdAt, updatedAt } from "./columns";

/* Plan 48a (sql/007). One prescription per appointment, created on the doctor's first explicit Save:
a row here always means "saved". The draft lives only in the doctor's screen memory. The doctor and
patient are reached through the appointment (no copied IDs). */
export const prescriptions = pgTable("prescriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  appointmentId: uuid("appointment_id")
    .notNull()
    .unique("prescriptions_appointment_id_unique")
    .references(() => appointments.id, { onDelete: "restrict" }),
  savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/* One row per medicine. A save replaces the whole list in one transaction. */
export const PRESCRIPTION_MAX_ITEMS = 20;
export const PRESCRIPTION_FIELD_MAX = 120;
export const PRESCRIPTION_INSTRUCTIONS_MAX = 500;

export const prescriptionItems = pgTable(
  "prescription_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    prescriptionId: uuid("prescription_id")
      .notNull()
      .references(() => prescriptions.id, { onDelete: "cascade" }),
    position: smallint("position").notNull(),
    medicine: text("medicine").notNull(),
    dose: text("dose").notNull(),
    frequency: text("frequency").notNull(),
    duration: text("duration").notNull(),
    instructions: text("instructions"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("prescription_items_position_unique").on(t.prescriptionId, t.position),
    check("prescription_items_position_check", sql`${t.position} between 0 and 19`),
    check("prescription_items_medicine_check", sql`char_length(btrim(${t.medicine})) between 1 and 120`),
    check("prescription_items_dose_check", sql`char_length(btrim(${t.dose})) between 1 and 120`),
    check("prescription_items_frequency_check", sql`char_length(btrim(${t.frequency})) between 1 and 120`),
    check("prescription_items_duration_check", sql`char_length(btrim(${t.duration})) between 1 and 120`),
    check(
      "prescription_items_instructions_check",
      sql`${t.instructions} is null or char_length(btrim(${t.instructions})) between 1 and 500`,
    ),
  ],
);

export type Prescription = typeof prescriptions.$inferSelect;
export type NewPrescription = typeof prescriptions.$inferInsert;
export type PrescriptionItem = typeof prescriptionItems.$inferSelect;
export type NewPrescriptionItem = typeof prescriptionItems.$inferInsert;
