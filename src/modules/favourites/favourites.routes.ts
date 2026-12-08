import type { Router } from "express";
import type { Protection } from "../../middleware/protect";
import { createFavouritesController } from "./favourites.controller";
import type { FavouritesService } from "./favourites.service";
import { doctorParams, listFavouritesQuery } from "./favourites.validation";

/* Mounted at /api/v1/patients/me/favourite-doctors (plan 54). Token → role → validation → handler.
Patients only; the patient comes from the token.
- GET    /           the patient's favourite doctor IDs (active doctors only)
- POST   /:doctorId  add (idempotent, 204). POST, not PUT: CORS allows GET, POST, PATCH, DELETE only.
- DELETE /:doctorId  remove (idempotent, 204) */
export function createFavouritesRouter(deps: { service: FavouritesService; protection: Protection }): Router {
  const { protectedRouter, protect } = deps.protection;
  const c = createFavouritesController(deps.service);
  const router = protectedRouter();

  router.get("/", ...protect(["patient"], { query: listFavouritesQuery }), c.list);
  router.post("/:doctorId", ...protect(["patient"], { params: doctorParams }), c.add);
  router.delete("/:doctorId", ...protect(["patient"], { params: doctorParams }), c.remove);

  return router;
}
