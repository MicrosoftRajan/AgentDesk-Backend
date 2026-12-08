-- 007 — Prescriptions written during a consultation (plan 48a).
-- Run once, as postgres, in the Supabase SQL Editor: the STAGING project first, then live only after
-- the staging check passes, and BEFORE deploying the 48b backend. Run 004 and 005 before this.
-- Approved by you on 2026-12-06 (plan 48, Q2 = history row; plan 39 Q5 = prescriptions table).
--
-- It only ADDS. Nothing is dropped, renamed or deleted, and no existing row changes.
-- It's safe to run twice: every statement checks first.
--
-- 1. prescriptions: one row per appointment, made the first time the doctor taps Save.
--    A row here means "explicitly saved". Unsaved edits (the draft) live only in the doctor's
--    screen memory and never reach the database, so the patient can only ever read saved data.
--    The doctor and the patient are reached through appointment_id. No copied IDs.
-- 2. prescription_items: one row per medicine. A save replaces the whole list in one transaction
--    (delete and insert the items, update saved_at, write the history row).
-- 3. action_type gains 'prescribe', so every save writes an action_history row with the
--    before and after lists. The 004 CHECK ai_actions_booking_actions_only already stops an AI card
--    from carrying it.
--
-- Not here, on purpose: medical notes stay in patients.medical_notes (no change). Who may read or
-- write is enforced in Express, like every other table (RLS off, see 002).
--
-- Undo (only while both tables are empty; the enum value can't easily be removed):
--   drop table public.prescription_items; drop table public.prescriptions;

begin;

-- Stop here if 004 hasn't run: its CHECK is what keeps 'prescribe' off AI approval cards.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'ai_actions_booking_actions_only' and conrelid = 'public.ai_actions'::regclass
  ) then
    raise exception '007 needs 004 first: constraint ai_actions_booking_actions_only is missing';
  end if;
end $$;

alter type public.action_type add value if not exists 'prescribe';

create table if not exists public.prescriptions (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete restrict,
  saved_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint prescriptions_appointment_id_unique unique (appointment_id)
);

create table if not exists public.prescription_items (
  id uuid primary key default gen_random_uuid(),
  prescription_id uuid not null references public.prescriptions (id) on delete cascade,
  position smallint not null,
  medicine text not null,
  dose text not null,
  frequency text not null,
  duration text not null,
  instructions text,
  created_at timestamptz not null default now(),
  constraint prescription_items_position_unique unique (prescription_id, position),
  constraint prescription_items_position_check check (position between 0 and 19),
  constraint prescription_items_medicine_check check (char_length(btrim(medicine)) between 1 and 120),
  constraint prescription_items_dose_check check (char_length(btrim(dose)) between 1 and 120),
  constraint prescription_items_frequency_check check (char_length(btrim(frequency)) between 1 and 120),
  constraint prescription_items_duration_check check (char_length(btrim(duration)) between 1 and 120),
  constraint prescription_items_instructions_check
    check (instructions is null or char_length(btrim(instructions)) between 1 and 500)
);

-- Row Level Security off and grants, like 002: access is enforced in Express.
alter table public.prescriptions disable row level security;
alter table public.prescription_items disable row level security;

revoke all on table public.prescriptions, public.prescription_items from public, anon, authenticated;
-- A prescription row is never deleted by the server (its history rows point at the appointment).
grant select, insert, update on public.prescriptions to agentdesk_app;
-- Items are replaced as a whole list on each save, so the server deletes and inserts, never updates.
grant select, insert, delete on public.prescription_items to agentdesk_app;

commit;

-- Check (should show the new value, two empty tables, and the grants):
--   select unnest(enum_range(null::public.action_type));
--   select count(*) from public.prescriptions;
--   select count(*) from public.prescription_items;
--   select table_name, privilege_type from information_schema.role_table_grants
--     where table_name in ('prescriptions', 'prescription_items') and grantee = 'agentdesk_app'
--     order by 1, 2;
