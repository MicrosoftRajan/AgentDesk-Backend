/* Plan 70d (Q1, a soft gate): is migration 011 present? One read-only catalog query at startup.

Unlike the 010 check (config/schema-check.ts), a missing 011 does not stop the server: the assistant
reports itself unavailable (503) and every other route keeps working. So this code can be deployed
before 011 runs on a project. */
import { sql } from "drizzle-orm";
import type { Database } from "../../config/database";

export const AI_SCHEMA_QUERY = sql`
  select
    to_regclass('public.ai_conversations') is not null
    and to_regclass('public.ai_requests') is not null
    and to_regclass('public.ai_reply_templates') is not null
    and to_regprocedure('public.ai_reply_descriptor_ok(jsonb)') is not null
    and exists (
      select 1 from pg_catalog.pg_attribute
      where attrelid = 'public.ai_actions'::regclass and attname = 'draft_token_hash' and not attisdropped
    ) as "ready"`;

/* False on any error: the assistant then stays off, and nothing else is affected. */
export async function readAiSchemaReady(db: Pick<Database["db"], "execute">): Promise<boolean> {
  try {
    const result = await db.execute(AI_SCHEMA_QUERY);
    return (result.rows[0] as { ready?: boolean } | undefined)?.ready === true;
  } catch {
    return false;
  }
}
