/* Who the caller is, from the verified token only. */
export type Caller = { userId: string; role: string };

/* GET /patients/me/favourite-doctors. Doctor IDs only: the app already has the directory. */
export type FavouritesView = { doctorIds: string[] };
