import { and, asc, eq } from "drizzle-orm";
import type { Database } from "../../config/database";
import { doctors, patientFavouriteDoctors, patients } from "../../models";

export interface FavouritesRepository {
  /* The patients row linked to this login (patients.profile_id = the token's user ID). */
  patientIdForProfile(profileId: string): Promise<string | undefined>;
  /* Active doctors only, oldest favourite first. A doctor made inactive drops out of the list
  (the row stays, and comes back if the doctor is made active again). */
  listDoctorIds(patientId: string): Promise<string[]>;
  /* True only for a doctor a patient may see (exists and is active). */
  isBookableDoctor(doctorId: string): Promise<boolean>;
  /* Idempotent: "on conflict do nothing" on unique (patient_id, doctor_id). True if a row was added. */
  add(patientId: string, doctorId: string): Promise<boolean>;
  /* Idempotent. Always scoped to the patient, so nobody can remove another patient's row. True if a row went. */
  remove(patientId: string, doctorId: string): Promise<boolean>;
}

type Db = Database["db"];

export function createDrizzleFavouritesRepository(db: Db): FavouritesRepository {
  return {
    async patientIdForProfile(profileId) {
      const [row] = await db.select({ id: patients.id }).from(patients).where(eq(patients.profileId, profileId)).limit(1);
      return row?.id;
    },

    async listDoctorIds(patientId) {
      const rows = await db
        .select({ doctorId: patientFavouriteDoctors.doctorId })
        .from(patientFavouriteDoctors)
        .innerJoin(doctors, eq(doctors.id, patientFavouriteDoctors.doctorId))
        .where(and(eq(patientFavouriteDoctors.patientId, patientId), eq(doctors.isActive, true)))
        .orderBy(asc(patientFavouriteDoctors.createdAt), asc(patientFavouriteDoctors.id));
      return rows.map((r) => r.doctorId);
    },

    async isBookableDoctor(doctorId) {
      const [row] = await db
        .select({ id: doctors.id })
        .from(doctors)
        .where(and(eq(doctors.id, doctorId), eq(doctors.isActive, true)))
        .limit(1);
      return row !== undefined;
    },

    async add(patientId, doctorId) {
      const added = await db
        .insert(patientFavouriteDoctors)
        .values({ patientId, doctorId })
        .onConflictDoNothing({ target: [patientFavouriteDoctors.patientId, patientFavouriteDoctors.doctorId] })
        .returning({ id: patientFavouriteDoctors.id });
      return added.length > 0;
    },

    async remove(patientId, doctorId) {
      const removed = await db
        .delete(patientFavouriteDoctors)
        .where(and(eq(patientFavouriteDoctors.patientId, patientId), eq(patientFavouriteDoctors.doctorId, doctorId)))
        .returning({ id: patientFavouriteDoctors.id });
      return removed.length > 0;
    },
  };
}
