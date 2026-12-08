-- 008 — Medical records uploaded by patients (plan 49a).
-- Run once, as postgres, in the Supabase SQL Editor: the STAGING project first, and only after you
-- have reviewed this file and authorized running it. Run 004 before this. Live only after the
-- staging check passes, and before deploying the 49b backend.
--
-- It only ADDS. Nothing is dropped, renamed or deleted, and no existing row changes.
-- It's safe to run twice: every statement checks first. It ends with a self-check that aborts the
-- whole file (nothing is kept) if RLS, the policies, the grants or the bucket are not exactly right.
--
-- 1. medical_record_type, medical_record_status: new enums.
--    action_type gains 'upload_record' and 'delete_record' for action_history rows. The 004 CHECK
--    ai_actions_booking_actions_only keeps them off AI approval cards.
-- 2. medical_records: one row per uploaded file. The file itself lives in the private Storage bucket
--    (section 4) under storage_key; the database never holds file bytes.
--    status is the two-phase lifecycle that keeps rows and files consistent (no orphans):
--      upload: insert 'pending' → put the object → mark 'ready' with its history row (one transaction).
--              If the put fails, the row is removed. If the last step fails, the object is removed too.
--      delete: mark 'deleting' (hidden at once) → remove the object → delete the row + history row.
--      A server sweeper finishes 'pending' / 'deleting' rows older than an hour.
--    The server only ever shows 'ready' rows.
-- 3. RLS is ON (unlike 002–007, by your decision for this table). The backend's role agentdesk_app
--    has no BYPASSRLS, so it gets four policies scoped TO agentdesk_app only. Postgres can't know
--    which app user is calling, so WHICH patient's records a caller may touch stays enforced in
--    Express, inside each query (patients.profile_id = the caller, or a doctor with a visit).
--    anon, authenticated and service_role get no table privileges and no policies: blocked twice.
--    (service_role is used by the server for Storage only, never for this table.)
-- 4. Storage bucket 'medical-records': private (public = false), 10 MB, PDF / JPEG / PNG only.
--    No storage.objects policies are created, so no client can list, read or write it. Only the
--    server, with the service-role key kept in backend env, reaches it.
--
-- Not here, on purpose: no medical notes (they stay in patients.medical_notes), no file content.
--
-- Undo (only while the table is empty; enum values can't easily be removed):
--   drop table public.medical_records; drop type public.medical_record_status; drop type public.medical_record_type;
--   delete from storage.buckets where id = 'medical-records';   -- only when the bucket is empty

begin;

-- Stop here if 004 hasn't run: its CHECK is what keeps the new action types off AI approval cards.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'ai_actions_booking_actions_only' and conrelid = 'public.ai_actions'::regclass
  ) then
    raise exception '008 needs 004 first: constraint ai_actions_booking_actions_only is missing';
  end if;
end $$;

-- 1. Enums -------------------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_type where typname = 'medical_record_type' and typnamespace = 'public'::regnamespace) then
    create type public.medical_record_type as enum ('blood_test', 'imaging', 'outside_prescription', 'discharge_summary', 'other');
  end if;
  if not exists (select 1 from pg_type where typname = 'medical_record_status' and typnamespace = 'public'::regnamespace) then
    create type public.medical_record_status as enum ('pending', 'ready', 'deleting');
  end if;
end $$;

alter type public.action_type add value if not exists 'upload_record';
alter type public.action_type add value if not exists 'delete_record';

-- 2. Table -------------------------------------------------------------------------------------

create table if not exists public.medical_records (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients (id) on delete restrict,
  uploaded_by uuid not null references public.profiles (id),
  title text not null,
  record_type public.medical_record_type not null,
  record_date date,
  file_name text not null,
  mime_type text not null,
  size_bytes integer not null,
  storage_key text not null,
  status public.medical_record_status not null default 'pending',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint medical_records_storage_key_unique unique (storage_key),
  constraint medical_records_title_check check (char_length(btrim(title)) between 1 and 120),
  -- The server also refuses future dates (a CHECK shouldn't depend on today's date).
  constraint medical_records_record_date_check check (record_date is null or record_date >= date '1900-01-01'),
  constraint medical_records_file_name_check check (char_length(btrim(file_name)) between 1 and 255),
  constraint medical_records_mime_type_check check (mime_type in ('application/pdf', 'image/jpeg', 'image/png')),
  constraint medical_records_size_bytes_check check (size_bytes between 1 and 10485760),
  constraint medical_records_storage_key_check
    check (char_length(storage_key) between 1 and 200 and position('..' in storage_key) = 0 and left(storage_key, 1) <> '/')
);

-- The patient's list, newest first.
create index if not exists medical_records_patient_created_idx on public.medical_records (patient_id, created_at desc);

-- 3. RLS, grants, policies ---------------------------------------------------------------------

alter table public.medical_records enable row level security;

revoke all on table public.medical_records from public, anon, authenticated, service_role;
-- update: status changes (pending → ready → deleting). delete: removing a record. Nothing else.
grant select, insert, update, delete on public.medical_records to agentdesk_app;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'medical_records' and policyname = 'medical_records_app_select') then
    create policy medical_records_app_select on public.medical_records for select to agentdesk_app using (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'medical_records' and policyname = 'medical_records_app_insert') then
    create policy medical_records_app_insert on public.medical_records for insert to agentdesk_app with check (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'medical_records' and policyname = 'medical_records_app_update') then
    create policy medical_records_app_update on public.medical_records for update to agentdesk_app using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'medical_records' and policyname = 'medical_records_app_delete') then
    create policy medical_records_app_delete on public.medical_records for delete to agentdesk_app using (true);
  end if;
end $$;

-- 4. Private Storage bucket --------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('medical-records', 'medical-records', false, 10485760, array['application/pdf', 'image/jpeg', 'image/png'])
on conflict (id) do nothing;

-- 5. Self-check: any failure raises, and the whole file rolls back ---------------------------

do $$
declare
  r text;
  p text;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.medical_records'::regclass) then
    raise exception '008 check: RLS is not enabled on medical_records';
  end if;

  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'medical_records') <> 4
     or exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'medical_records' and roles <> array['agentdesk_app']::name[]) then
    raise exception '008 check: medical_records must have exactly the four agentdesk_app policies';
  end if;

  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
        if has_table_privilege(r, 'public.medical_records', p) then
          raise exception '008 check: % still has % on medical_records', r, p;
        end if;
      end loop;
    end if;
  end loop;

  foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] loop
    if not has_table_privilege('agentdesk_app', 'public.medical_records', p) then
      raise exception '008 check: agentdesk_app is missing % on medical_records', p;
    end if;
  end loop;
  foreach p in array array['TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
    if has_table_privilege('agentdesk_app', 'public.medical_records', p) then
      raise exception '008 check: agentdesk_app must not have % on medical_records', p;
    end if;
  end loop;

  if not exists (select 1 from storage.buckets where id = 'medical-records' and public = false) then
    raise exception '008 check: bucket medical-records is missing or public';
  end if;
  if exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and (coalesce(qual, '') like '%medical-records%' or coalesce(with_check, '') like '%medical-records%')
  ) then
    raise exception '008 check: a storage.objects policy mentions medical-records; clients must have no access';
  end if;
end $$;

commit;

-- Read-only check after running (expected results on the right):
--   select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.medical_records'::regclass;  -- true, false
--   select policyname, cmd, roles from pg_policies where tablename = 'medical_records' order by 1;            -- 4 rows, {agentdesk_app}
--   select grantee, string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
--     where table_name = 'medical_records' group by 1 order by 1;          -- agentdesk_app: DELETE,INSERT,SELECT,UPDATE (+ postgres as owner)
--   select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'medical-records';  -- public = false
--   select count(*) from public.medical_records;                                                             -- 0
