import type { FavouritesRepository } from "../../src/modules/favourites/favourites.repository";

/* In-memory favourites. `rows` mirrors patient_favourite_doctors with its unique (patient, doctor). */
export class FakeFavouritesRepository implements FavouritesRepository {
  /** profiles.id (the login's user ID) → patients.id. */
  readonly patients = new Map<string, string>();
  /** doctors.id → is_active. */
  readonly doctors = new Map<string, boolean>();
  readonly rows: { patientId: string; doctorId: string }[] = [];

  async patientIdForProfile(profileId: string) {
    return this.patients.get(profileId);
  }

  async listDoctorIds(patientId: string) {
    return this.rows.filter((r) => r.patientId === patientId && this.doctors.get(r.doctorId) === true).map((r) => r.doctorId);
  }

  async isBookableDoctor(doctorId: string) {
    return this.doctors.get(doctorId) === true;
  }

  async add(patientId: string, doctorId: string) {
    if (this.rows.some((r) => r.patientId === patientId && r.doctorId === doctorId)) return false;
    this.rows.push({ patientId, doctorId });
    return true;
  }

  async remove(patientId: string, doctorId: string) {
    const i = this.rows.findIndex((r) => r.patientId === patientId && r.doctorId === doctorId);
    if (i < 0) return false;
    this.rows.splice(i, 1);
    return true;
  }
}
