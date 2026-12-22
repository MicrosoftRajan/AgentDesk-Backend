-- 012 — Account disabling, instant sign-out and security history (plan 82).
-- Run once, as postgres, in the Supabase SQL Editor: the STAGING project first, and only after you
-- have reviewed this file and authorized running it. Run it before deploying the plan 82 backend,
-- which refuses to start without it. The older backend keeps working after 012.
--
-- It only ADDS. Nothing is dropped, renamed or deleted, and no existing row changes meaning.
-- It's safe to run twice: every statement checks first. It ends with a self-check that aborts the
-- whole file (nothing is kept) if anything is not exactly right.
--
-- 1. users.disabled_at: when an admin disabled the account. Empty means active.
-- 2. users.token_version: every access token carries it. Raising it stops all earlier tokens at once.
-- 3. security_events: what happened, who did it, whose account it was, and when. Never a name, email,
--    phone number, address or anything a person typed. The server may only add rows: it can't read,
--    change or delete them. Read them here in the SQL Editor:
--      select * from public.security_events order by created_at desc limit 100;
--
-- Undo (loses which accounts are disabled, and the security history):
--   drop table public.security_events;
--   alter table public.users drop column disabled_at, drop column token_version;

begin;

do $$
begin
  if to_regclass('public.users') is null or to_regclass('public.ai_conversations') is null then
    raise exception '012 needs 011 first';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'agentdesk_app') then
    raise exception '012 needs the agentdesk_app role';
  end if;
end $$;

-- 1 and 2. Columns ------------------------------------------------------------------------------

alter table public.users add column if not exists disabled_at timestamptz;
alter table public.users add column if not exists token_version integer not null default 0;

-- 3. Security history ---------------------------------------------------------------------------

create table if not exists public.security_events (
  id uuid primary key default gen_random_uuid(),
  event text not null constraint security_events_event_check check (event in (
    'signin_failed', 'refresh_token_reused', 'password_reset', 'stale_role_token', 'staff_created',
    'staff_role_changed', 'staff_disabled', 'staff_enabled', 'medical_notes_updated')),
  actor_id uuid references public.users (id) on delete set null,
  target_id uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists security_events_created_idx on public.security_events (created_at desc);

alter table public.security_events enable row level security;
revoke all on table public.security_events from public, anon, authenticated, service_role;
grant insert on public.security_events to agentdesk_app;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'security_events' and policyname = 'security_events_app_insert') then
    create policy security_events_app_insert on public.security_events for insert to agentdesk_app with check (true);
  end if;
end $$;

-- 4. Self-check ---------------------------------------------------------------------------------

do $$
declare
  r text;
  p text;
begin
  if (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'users'
      and ((column_name = 'disabled_at' and data_type = 'timestamp with time zone' and is_nullable = 'YES')
        or (column_name = 'token_version' and data_type = 'integer' and is_nullable = 'NO' and column_default = '0'))) <> 2 then
    raise exception '012 check: users.disabled_at or users.token_version is not as expected';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.security_events'::regclass) then
    raise exception '012 check: RLS is not enabled on security_events';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'security_events') <> 1
     or exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'security_events' and (roles <> array['agentdesk_app']::name[] or cmd <> 'INSERT')) then
    raise exception '012 check: security_events must have exactly one policy, insert for agentdesk_app';
  end if;
  foreach r in array array['anon', 'authenticated', 'service_role', 'agentdesk_app'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
        if has_table_privilege(r, 'public.security_events', p) <> (r = 'agentdesk_app' and p = 'INSERT') then
          raise exception '012 check: wrong % privilege on security_events for %', p, r;
        end if;
      end loop;
    end if;
  end loop;
end $$;

commit;
