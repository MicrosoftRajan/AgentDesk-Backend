/* Plan 55b. A read-only check, run once at startup, that the database has migration 010. The models
make Drizzle name 010's columns in every notifications and action_history insert, so without 010
bookings, cancellations, completed visits, prescriptions and uploads would fail one by one. Refusing
to start makes that loud instead. One SELECT on the catalog; it never writes. */
import { sql } from "drizzle-orm";
import type { Database } from "./database";

export type SchemaFacts = {
  requestsTable: boolean;
  eventsTable: boolean;
  reassignValue: boolean;
  openIndex: boolean;
  holdIndex: boolean;
};

/* What is missing, in plain words; empty when the schema is new enough. Pure, so it is unit-tested. */
export function missingFromSchema(facts: SchemaFacts): string[] {
  const missing: string[] = [];
  if (!facts.requestsTable) missing.push("table appointment_change_requests");
  if (!facts.eventsTable) missing.push("table change_request_events");
  if (!facts.reassignValue) missing.push("action_type value 'reassign'");
  if (!facts.openIndex) missing.push("index one_open_change_request");
  if (!facts.holdIndex) missing.push("index change_request_slot_hold");
  return missing;
}

export const SCHEMA_FACTS_QUERY = sql`
  select
    to_regclass('public.appointment_change_requests') is not null as "requestsTable",
    to_regclass('public.change_request_events') is not null as "eventsTable",
    exists (
      select 1 from pg_catalog.pg_enum e
      join pg_catalog.pg_type t on t.oid = e.enumtypid
      join pg_catalog.pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public' and t.typname = 'action_type' and e.enumlabel = 'reassign'
    ) as "reassignValue",
    to_regclass('public.one_open_change_request') is not null as "openIndex",
    to_regclass('public.change_request_slot_hold') is not null as "holdIndex"`;

export async function readSchemaFacts(db: Pick<Database["db"], "execute">): Promise<SchemaFacts> {
  const result = await db.execute(SCHEMA_FACTS_QUERY);
  const row = (result as unknown as { rows: SchemaFacts[] }).rows[0];
  if (!row) throw new Error("Schema check returned no row");
  return row;
}

export class SchemaOutdatedError extends Error {
  constructor(readonly missing: string[]) {
    super(`Database schema is older than migration 010 (missing: ${missing.join(", ")}). Run backend/sql/010-appointment-change-requests.sql first.`);
    this.name = "SchemaOutdatedError";
  }
}

/* Throws SchemaOutdatedError when the schema is older than migration 010. */
export async function assertSchemaReady(db: Pick<Database["db"], "execute">): Promise<void> {
  const missing = missingFromSchema(await readSchemaFacts(db));
  if (missing.length > 0) throw new SchemaOutdatedError(missing);
}
