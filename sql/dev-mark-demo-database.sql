-- =============================================================================================
-- dev-mark-demo-database.sql — marks a NEW, EMPTY Supabase project as the AgentDesk demo database
-- (prompts/32-demo-doctors-and-appointments.md, revision 3, checkpoint D).
--
-- WHERE TO RUN: the DEV project's Supabase SQL Editor only (it runs as postgres), after
--   sql/000-app-runtime-role.sql and sql/001-agentdesk-schema.sql. NEVER in the current project.
--
-- BEFORE RUNNING: replace <<DEV_PROJECT_REF>> on the marked line below with the dev project's ref
--   (the 20-character id in its dashboard URL). Nothing else needs editing.
--
-- WHAT IT DOES
--   Creates public.agentdesk_environment with exactly one row ('demo', <dev ref>). Every other
--   plan-32 SQL file refuses to run unless this row exists and matches the ref the wrapper passes.
--   The table gets no grants: not agentdesk_app, anon, authenticated, or service_role.
--
-- IT REFUSES (and changes nothing) IF
--   - it is not run as postgres,
--   - the ref was not filled in or is not 20 lowercase letters/digits,
--   - the schema from 001 is missing,
--   - the marker table already exists,
--   - public.users, public.patients, public.doctors or public.appointments has ANY row
--     (a brand-new dev project has none; the current project does).
-- =============================================================================================

begin;

do $$
declare
  dev_ref constant text := '<<DEV_PROJECT_REF>>';  -- <== EDIT THIS LINE ONLY
begin
  if current_user <> 'postgres' then
    raise exception 'Refusing: run this as postgres in the dev project''s SQL Editor';
  end if;
  if dev_ref !~ '^[a-z0-9]{20}$' then
    raise exception 'Refusing: put the dev project ref (20 lowercase letters/digits) on the marked line';
  end if;
  if to_regclass('public.users') is null or to_regclass('public.patients') is null
     or to_regclass('public.doctors') is null or to_regclass('public.appointments') is null then
    raise exception 'Refusing: run sql/000 and sql/001 in this project first';
  end if;
  if to_regclass('public.agentdesk_environment') is not null then
    raise exception 'Refusing: the marker table already exists';
  end if;
  if exists (select 1 from public.users) or exists (select 1 from public.patients)
     or exists (select 1 from public.doctors) or exists (select 1 from public.appointments) then
    raise exception 'Refusing: this project already holds data; the demo database must start empty';
  end if;

  create table public.agentdesk_environment (
    name text primary key,
    project_ref text not null,
    created_at timestamptz not null default now(),
    constraint agentdesk_environment_name_check check (name = 'demo')
  );
  alter table public.agentdesk_environment enable row level security;
  revoke all on public.agentdesk_environment from public;
  revoke all on public.agentdesk_environment from anon, authenticated, service_role;
  revoke all on public.agentdesk_environment from agentdesk_app;

  insert into public.agentdesk_environment (name, project_ref) values ('demo', dev_ref);
end $$;

commit;

-- Read-only check (optional): should return one row, name = demo.
-- select name, left(project_ref, 4) || '…' as ref, created_at from public.agentdesk_environment;
