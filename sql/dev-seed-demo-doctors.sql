-- =============================================================================================
-- dev-seed-demo-doctors.sql — six demo doctors with weekly hours and one leave block
-- (prompts/32-demo-doctors-and-appointments.md, revision 3, checkpoint E). DEV DATABASE ONLY.
--
-- Run ONLY through the guard wrapper, which passes -v expected_ref and wraps this file in one
-- transaction (so this file has no begin/commit):
--   sh backend/scripts/dev-db-run.sh backend/sql/dev-seed-demo-doctors.sql
-- Pasted into an SQL Editor or run without the wrapper, the first line is a syntax error and nothing runs.
--
-- Inserts only, fixed IDs, "on conflict do nothing": safe to run twice. Never updates or deletes.
-- Doctor IDs (users/profiles, doctors) — prefix 00000000-0000-4000-8000-00000000:
--   Test Physician d0c1/d0c2 (same as plan 29), Asha Menon d0c3/d0c4, Vikram Rao d0c5/d0c6,
--   Neha Kapoor d0c7/d0c8, Arjun Iyer d0c9/d0cA, Fatima Shaikh d0cB/d0cC; leave d0cD.
-- Schedules were checked against computeFreeSlots (backend/src/modules/doctors/doctors.availability.ts):
-- every block divides exactly by its slot length. day_of_week: 0 = Sunday … 6 = Saturday.
-- =============================================================================================

-- ---- Guard: the marked demo database, the ref the wrapper confirmed, as postgres ------------
select set_config('agentdesk.expected_ref', :'expected_ref', true);

do $$
declare
  expected text := current_setting('agentdesk.expected_ref', true);
begin
  if expected is null or expected = '' then
    raise exception 'Refusing: run this file only through backend/scripts/dev-db-run.sh';
  end if;
  if current_user <> 'postgres' then
    raise exception 'Refusing: must run as postgres in the dev project';
  end if;
  if to_regclass('public.agentdesk_environment') is null then
    raise exception 'Refusing: not the AgentDesk demo database (no marker)';
  end if;
  if (select count(*) from public.agentdesk_environment) <> 1
     or not exists (select 1 from public.agentdesk_environment where name = 'demo' and project_ref = expected) then
    raise exception 'Refusing: the demo marker does not match this project';
  end if;
end $$;

-- ---- Accounts that can never sign in -------------------------------------------------------
insert into public.users (id, email, password_hash, email_verified_at) values
  ('00000000-0000-4000-8000-00000000d0c1', 'dev.test.doctor@agentdesk.invalid',   '!dev-seed-account-cannot-sign-in', now()),
  ('00000000-0000-4000-8000-00000000d0c3', 'dev.asha.menon@agentdesk.invalid',    '!dev-seed-account-cannot-sign-in', now()),
  ('00000000-0000-4000-8000-00000000d0c5', 'dev.vikram.rao@agentdesk.invalid',    '!dev-seed-account-cannot-sign-in', now()),
  ('00000000-0000-4000-8000-00000000d0c7', 'dev.neha.kapoor@agentdesk.invalid',   '!dev-seed-account-cannot-sign-in', now()),
  ('00000000-0000-4000-8000-00000000d0c9', 'dev.arjun.iyer@agentdesk.invalid',    '!dev-seed-account-cannot-sign-in', now()),
  ('00000000-0000-4000-8000-00000000d0cb', 'dev.fatima.shaikh@agentdesk.invalid', '!dev-seed-account-cannot-sign-in', now())
on conflict do nothing;

insert into public.profiles (id, full_name, phone, role) values
  ('00000000-0000-4000-8000-00000000d0c1', 'Dr Test Physician (DEV)', null, 'doctor'),
  ('00000000-0000-4000-8000-00000000d0c3', 'Dr Asha Menon (DEV)',     null, 'doctor'),
  ('00000000-0000-4000-8000-00000000d0c5', 'Dr Vikram Rao (DEV)',     null, 'doctor'),
  ('00000000-0000-4000-8000-00000000d0c7', 'Dr Neha Kapoor (DEV)',    null, 'doctor'),
  ('00000000-0000-4000-8000-00000000d0c9', 'Dr Arjun Iyer (DEV)',     null, 'doctor'),
  ('00000000-0000-4000-8000-00000000d0cb', 'Dr Fatima Shaikh (DEV)',  null, 'doctor')
on conflict do nothing;

insert into public.doctors (id, profile_id, specialization, qualification, experience_years, consultation_fee, is_active) values
  ('00000000-0000-4000-8000-00000000d0c2', '00000000-0000-4000-8000-00000000d0c1', 'General Medicine', 'MBBS (test data)',                    8,  500.00, true),
  ('00000000-0000-4000-8000-00000000d0c4', '00000000-0000-4000-8000-00000000d0c3', 'Paediatrics',      'MBBS, MD Paediatrics (test data)',   11,  600.00, true),
  ('00000000-0000-4000-8000-00000000d0c6', '00000000-0000-4000-8000-00000000d0c5', 'Cardiology',       'MBBS, DM Cardiology (test data)',    15, 1200.00, true),
  ('00000000-0000-4000-8000-00000000d0c8', '00000000-0000-4000-8000-00000000d0c7', 'Dermatology',      'MBBS, MD Dermatology (test data)',    7,  700.00, true),
  ('00000000-0000-4000-8000-00000000d0ca', '00000000-0000-4000-8000-00000000d0c9', 'Orthopaedics',     'MBBS, MS Orthopaedics (test data)',  12,  900.00, true),
  ('00000000-0000-4000-8000-00000000d0cc', '00000000-0000-4000-8000-00000000d0cb', 'ENT',              'MBBS, MS ENT (test data)',            9,  650.00, true)
on conflict do nothing;

-- ---- Weekly hours (Asia/Kolkata wall clock) --------------------------------------------------
insert into public.doctor_schedules (doctor_id, day_of_week, start_time, end_time, slot_duration_minutes, is_active)
select v.doctor_id::uuid, d.day, v.start_time::time, v.end_time::time, v.slot, true
from (values
  -- Test Physician: Mon–Sat 09:00–13:00 and 15:00–18:00, 15 min (16 + 12 = 28 slots)
  ('00000000-0000-4000-8000-00000000d0c2', '09:00', '13:00', 15, array[1,2,3,4,5,6]),
  ('00000000-0000-4000-8000-00000000d0c2', '15:00', '18:00', 15, array[1,2,3,4,5,6]),
  -- Asha Menon: Mon–Fri 10:00–14:00, 15 min (16)
  ('00000000-0000-4000-8000-00000000d0c4', '10:00', '14:00', 15, array[1,2,3,4,5]),
  -- Vikram Rao: Mon, Wed, Fri 16:00–20:00, 30 min (8)
  ('00000000-0000-4000-8000-00000000d0c6', '16:00', '20:00', 30, array[1,3,5]),
  -- Neha Kapoor: Tue, Thu, Sat 09:30–13:30, 20 min (12)
  ('00000000-0000-4000-8000-00000000d0c8', '09:30', '13:30', 20, array[2,4,6]),
  -- Arjun Iyer: Mon–Sat 17:00–20:00, 20 min (9)
  ('00000000-0000-4000-8000-00000000d0ca', '17:00', '20:00', 20, array[1,2,3,4,5,6]),
  -- Fatima Shaikh: Mon–Fri 09:00–12:00, 15 min (12)
  ('00000000-0000-4000-8000-00000000d0cc', '09:00', '12:00', 15, array[1,2,3,4,5])
) as v (doctor_id, start_time, end_time, slot, days)
cross join lateral unnest(v.days) as d (day)
on conflict do nothing;

-- ---- Leave: Dr Fatima Shaikh, Monday–Wednesday (inclusive) of the first Monday on or after
--      the clinic date + 7. All three are her working days. ------------------------------------
insert into public.doctor_unavailability (id, doctor_id, start_date, end_date, reason)
select '00000000-0000-4000-8000-00000000d0cd', '00000000-0000-4000-8000-00000000d0cc', m.monday, m.monday + 2, 'Demo leave (DEV)'
from (
  select b.base + ((8 - extract(isodow from b.base)::int) % 7) as monday
  from (select (now() at time zone 'Asia/Kolkata')::date + 7 as base) as b
) as m
on conflict do nothing;

-- ---- Post-check: the dataset is exactly what this file describes, or roll everything back -----
do $$
declare
  ids constant uuid[] := array[
    '00000000-0000-4000-8000-00000000d0c2', '00000000-0000-4000-8000-00000000d0c4', '00000000-0000-4000-8000-00000000d0c6',
    '00000000-0000-4000-8000-00000000d0c8', '00000000-0000-4000-8000-00000000d0ca', '00000000-0000-4000-8000-00000000d0cc']::uuid[];
  n int;
begin
  select count(*) into n from public.doctors d join public.profiles p on p.id = d.profile_id
   where d.id = any (ids) and d.is_active and p.role = 'doctor' and p.full_name like '%(DEV)';
  if n <> 6 then raise exception 'Post-check failed: expected 6 active demo doctors, found %', n; end if;

  select count(*) into n from public.doctor_schedules where doctor_id = any (ids) and is_active;
  if n <> 34 then raise exception 'Post-check failed: expected 34 demo schedule rows, found %', n; end if;

  if not exists (
    select 1 from public.doctor_unavailability
     where id = '00000000-0000-4000-8000-00000000d0cd'
       and doctor_id = '00000000-0000-4000-8000-00000000d0cc'
       and extract(isodow from start_date) = 1 and end_date = start_date + 2
  ) then
    raise exception 'Post-check failed: demo leave row missing or not Monday–Wednesday';
  end if;
end $$;
