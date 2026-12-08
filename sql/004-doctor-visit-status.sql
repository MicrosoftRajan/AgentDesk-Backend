-- 004 — Doctor visit status: "in consultation", and history rows for status changes (plan 39a).
-- Run once, as postgres, in the Supabase SQL Editor, BEFORE deploying the 39a backend.
-- Approved by you on 2026-12-04 (plan 39, Q5: schema changes).
--
-- It only ADDS. Nothing is dropped, renamed or deleted, and no existing row changes.
-- It's safe to run twice: every statement checks first.
--
-- 1. appointment_status gains 'in_consultation'. The doctor moves today's visit
--    scheduled → in_consultation → completed, or scheduled → no_show.
--    unique_active_doctor_slot still counts it (it excludes only cancelled and rescheduled),
--    so an in-consultation visit keeps its slot and can't be double-booked.
-- 2. action_type gains 'start_consultation', 'complete' and 'mark_no_show', so every status change
--    writes an action_history row like book / reschedule / cancel do.
-- 3. ai_actions shares action_type. A CHECK keeps AI approval cards to the three booking actions,
--    so the database itself refuses an AI card that tries to complete a visit (AGENTS.md: Cohere
--    may only book, reschedule and cancel).
--
-- Postgres can't remove enum values easily. Undoing 1–2 would mean recreating the types, so check
-- this file before running it. 3 can be undone with:
--   alter table public.ai_actions drop constraint ai_actions_booking_actions_only;

begin;

alter type public.appointment_status add value if not exists 'in_consultation';

alter type public.action_type add value if not exists 'start_consultation';
alter type public.action_type add value if not exists 'complete';
alter type public.action_type add value if not exists 'mark_no_show';

-- Uses only the three existing values, so it's allowed in the same transaction as the new values above.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'ai_actions_booking_actions_only' and conrelid = 'public.ai_actions'::regclass
  ) then
    alter table public.ai_actions
      add constraint ai_actions_booking_actions_only
      check (action_type in ('book', 'reschedule', 'cancel'));
  end if;
end $$;

commit;

-- Check (should list the new values and the constraint):
--   select unnest(enum_range(null::public.appointment_status));
--   select unnest(enum_range(null::public.action_type));
--   select conname from pg_constraint where conname = 'ai_actions_booking_actions_only';
