import { sql } from "drizzle-orm";

/* Plan 82: a doctor can be booked while an admin keeps them active AND their account isn't disabled. Every
query that decides who is bookable uses this instead of doctors.is_active alone, so enabling the account
again restores exactly the earlier setting. Written as plain SQL because Drizzle drops table names in
single-table selects; every query using it reads from "doctors" without an alias. */
export const doctorAvailable = sql<boolean>`("doctors"."is_active" and not exists (select 1 from "users" "du" where "du"."id" = "doctors"."profile_id" and "du"."disabled_at" is not null))`;
