/* Plan 54: a patient's favourite doctors.

A favourite is a personal preference, not a clinic record, so no action_history row is written
(plan 54 decision). The patient always comes from the login token, never from the request, and
every query is scoped to that patient. Adding and removing are idempotent; the database's
unique (patient_id, doctor_id) makes a duplicate impossible even under concurrent taps.
Logs carry error codes only, never names or IDs. */
import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import type { LiveHub } from "../live/live.hub";
import type { FavouritesRepository } from "./favourites.repository";
import type { Caller, FavouritesView } from "./favourites.types";

export type FavouritesServiceDeps = {
  repo: FavouritesRepository;
  live?: { hub: LiveHub };
};

export function createFavouritesService(deps: FavouritesServiceDeps) {
  const { repo } = deps;

  async function ownPatientId(caller: Caller): Promise<string> {
    const id = caller.role === "patient" ? await repo.patientIdForProfile(caller.userId) : undefined;
    if (!id) throw new AppError(404, "PATIENT_NOT_FOUND", "Finish your patient profile first");
    return id;
  }

  /* After the write: the patient's other devices refetch. Never throws. */
  function announce(patientProfileId: string) {
    try {
      deps.live?.hub.publish({ type: "favourites.changed", patientProfileId });
    } catch (error) {
      console.error(`Live publish favourites.changed failed: ${errorCode(error)}`);
    }
  }

  return {
    async list(caller: Caller): Promise<FavouritesView> {
      const patientId = await ownPatientId(caller);
      return { doctorIds: await repo.listDoctorIds(patientId) };
    },

    async add(caller: Caller, doctorId: string): Promise<void> {
      const patientId = await ownPatientId(caller);
      // Same answer for "no such doctor" and "inactive", like the doctors API.
      if (!(await repo.isBookableDoctor(doctorId))) throw new AppError(404, "DOCTOR_NOT_FOUND", "Doctor not found");
      if (await repo.add(patientId, doctorId)) announce(caller.userId);
    },

    async remove(caller: Caller, doctorId: string): Promise<void> {
      const patientId = await ownPatientId(caller);
      if (await repo.remove(patientId, doctorId)) announce(caller.userId);
    },
  };
}

export type FavouritesService = ReturnType<typeof createFavouritesService>;
