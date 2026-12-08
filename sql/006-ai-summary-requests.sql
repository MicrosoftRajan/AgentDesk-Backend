-- 006 — Audit history for doctor "Ask AI" patient summaries (plan 39e).
-- Run once, as postgres, in the Supabase SQL Editor (staging first, then live),
-- BEFORE deploying the 39e backend. Approved by you on 2026-12-04 (plan 39 revision: "New
-- ai_summary_requests table").
--
-- It only ADDS one table. Nothing is dropped, renamed or deleted, and no existing row changes.
-- Safe to run twice (`if not exists`).
--
-- One row per summary request: who asked, about which patient, which model, and the outcome.
-- It never stores the summary text, the notes or any visit details.
--   status: requested → ok | failed | unavailable (no Cohere key on the server).
--
-- Undo (only if no audit rows need keeping):
--   drop table public.ai_summary_requests;

begin;

create table if not exists public.ai_summary_requests (
  id uuid primary key default gen_random_uuid(),
  requested_by uuid not null references public.profiles (id),
  patient_id uuid not null references public.patients (id),
  status varchar(20) not null default 'requested',
  model varchar(100) not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint ai_summary_requests_status_check
    check (status in ('requested', 'ok', 'failed', 'unavailable'))
);
create index if not exists idx_ai_summary_requests_requested_by
  on public.ai_summary_requests (requested_by, created_at);
create index if not exists idx_ai_summary_requests_patient
  on public.ai_summary_requests (patient_id);

-- Row Level Security off and grants, like 002: access is enforced in Express.
alter table public.ai_summary_requests disable row level security;

revoke all on table public.ai_summary_requests from public, anon, authenticated;
-- The server only adds rows and records their outcome. It never deletes audit rows.
grant select, insert, update on public.ai_summary_requests to agentdesk_app;

commit;

-- Check (should show the table with no rows, and the grant):
--   select count(*) from public.ai_summary_requests;
--   select privilege_type from information_schema.role_table_grants
--     where table_name = 'ai_summary_requests' and grantee = 'agentdesk_app';
