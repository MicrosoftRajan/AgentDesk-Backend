import { z } from "zod";
import { uuid } from "../../common/schemas";

/* /patients/me/favourite-doctors takes no query keys at all. */
export const listFavouritesQuery = z.strictObject({});

export const doctorParams = z.strictObject({ doctorId: uuid });
export type DoctorParams = z.infer<typeof doctorParams>;
