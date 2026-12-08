-- 009 — Patients' favourite doctors (plan 54).
-- Run once, as postgres, in the Supabase SQL Editor: the STAGING project first, and only after you
-- have reviewed this file and authorized running it. Run 008 before this. Live only after the
-- staging check passes, and before deploying the plan 54 backend.
--
-- It only ADDS. Nothing is dropped, renamed or deleted, and no existing row changes.
-- It's safe to run twice: every statement checks first. It ends with a self-check that aborts the
-- whole file (nothing is kept) if RLS, the policies or the grants are not exactly right.
--
-- 1. patient_favourite_doctors: one row per (patient, doctor) a patient has hearted.
--    unique (patient_id, doctor_id) makes a duplicate impossible; the server adds with
--    "on conflict do nothing", so a second tap is a no-op. Rows go when the patient or doctor goes.
--    A favourite is a personal preference, not a clinic record: no action_history type is added
--    and no history row is written (plan 54 decision).
-- 2. RLS is ON, as in 008. The backend's role agentdesk_app gets three policies (select, insert,
--    delete) scoped TO agentdesk_app only. Which patient's favourites a caller may touch stays
--    enforced in Express: the patient always comes from the login token, inside each query.
--    anon, authenticated and service_role get no table privileges and no policies.
--
-- Undo (removes every saved favourite):
--   drop table public.patient_favourite_doctors;

begin;

-- Stop here if 008 hasn't run: it is the file that set the RLS pattern this table copies.
do $$
begin
  if to_regclass('public.medical_records') is null then
    raise exception '009 needs 008 first: table medical_records is missing';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'agentdesk_app') then
    raise exception '009 needs the agentdesk_app role';
  end if;
end $$;

-- 1. Table -------------------------------------------------------------------------------------

create table if not exists public.patient_favourite_doctors (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients (id) on delete cascade,
  doctor_id uuid not null references public.doctors (id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint patient_favourite_doctors_unique unique (patient_id, doctor_id)
);

-- The unique constraint's index already serves "this patient's favourites" (patient_id first).
-- This one serves the doctor-side cascade.
create index if not exists patient_favourite_doctors_doctor_idx on public.patient_favourite_doctors (doctor_id);

-- 2. RLS, grants, policies ---------------------------------------------------------------------

alter table public.patient_favourite_doctors enable row level security;

revoke all on table public.patient_favourite_doctors from public, anon, authenticated, service_role;
-- No update: a favourite is added or removed, never changed.
grant select, insert, delete on public.patient_favourite_doctors to agentdesk_app;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'patient_favourite_doctors' and policyname = 'patient_favourite_doctors_app_select') then
    create policy patient_favourite_doctors_app_select on public.patient_favourite_doctors for select to agentdesk_app using (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'patient_favourite_doctors' and policyname = 'patient_favourite_doctors_app_insert') then
    create policy patient_favourite_doctors_app_insert on public.patient_favourite_doctors for insert to agentdesk_app with check (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'patient_favourite_doctors' and policyname = 'patient_favourite_doctors_app_delete') then
    create policy patient_favourite_doctors_app_delete on public.patient_favourite_doctors for delete to agentdesk_app using (true);
  end if;
end $$;

-- 3. Self-check: any failure raises, and the whole file rolls back ---------------------------

do $$
declare
  r text;
  p text;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.patient_favourite_doctors'::regclass) then
    raise exception '009 check: RLS is not enabled on patient_favourite_doctors';
  end if;

  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'patient_favourite_doctors') <> 3
     or exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'patient_favourite_doctors' and roles <> array['agentdesk_app']::name[]) then
    raise exception '009 check: patient_favourite_doctors must have exactly the three agentdesk_app policies';
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'patient_favourite_doctors_unique' and conrelid = 'public.patient_favourite_doctors'::regclass and contype = 'u'
  ) then
    raise exception '009 check: unique (patient_id, doctor_id) is missing';
  end if;

  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
        if has_table_privilege(r, 'public.patient_favourite_doctors', p) then
          raise exception '009 check: % still has % on patient_favourite_doctors', r, p;
        end if;
      end loop;
    end if;
  end loop;

  foreach p in array array['SELECT', 'INSERT', 'DELETE'] loop
    if not has_table_privilege('agentdesk_app', 'public.patient_favourite_doctors', p) then
      raise exception '009 check: agentdesk_app is missing % on patient_favourite_doctors', p;
    end if;
  end loop;
  foreach p in array array['UPDATE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
    if has_table_privilege('agentdesk_app', 'public.patient_favourite_doctors', p) then
      raise exception '009 check: agentdesk_app must not have % on patient_favourite_doctors', p;
    end if;
  end loop;
end $$;

commit;

-- Read-only check after running (expected results on the right):
--   select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.patient_favourite_doctors'::regclass;  -- true, false
--   select policyname, cmd, roles from pg_policies where tablename = 'patient_favourite_doctors' order by 1;            -- 3 rows, {agentdesk_app}
--   select grantee, string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
--     where table_name = 'patient_favourite_doctors' group by 1 order by 1;   -- agentdesk_app: DELETE,INSERT,SELECT (+ postgres as owner)
--   select count(*) from public.patient_favourite_doctors;                                                            -- 0
