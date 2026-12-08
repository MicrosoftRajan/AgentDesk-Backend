import { index, pgTable, unique, uuid } from "drizzle-orm/pg-core";
import { createdAt } from "./columns";
import { doctors } from "./doctors";
import { patients } from "./patients";

/* Plan 54 (sql/009). One row per doctor a patient has hearted. unique (patient_id, doctor_id) makes a
duplicate impossible. RLS is on, with policies for agentdesk_app only; which patient a caller may reach
is checked by the server in each query (the patient comes from the login token). A favourite is a
personal preference, so no action_history row is written for it. */
export const patientFavouriteDoctors = pgTable(
  "patient_favourite_doctors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("patient_favourite_doctors_unique").on(t.patientId, t.doctorId),
    index("patient_favourite_doctors_doctor_idx").on(t.doctorId),
  ],
);

export type PatientFavouriteDoctor = typeof patientFavouriteDoctors.$inferSelect;
