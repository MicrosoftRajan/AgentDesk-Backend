-- =============================================================================================
-- dev-seed-demo-past-visits.sql — two PAST, COMPLETED visits for the demo patient
-- (prompts/32-demo-doctors-and-appointments.md, revision 3, checkpoint H). DEV DATABASE ONLY.
--
-- Why SQL: no authorized API can create or complete a past visit (only book/reschedule/cancel
-- exist, and booking refuses past dates). Upcoming, rescheduled and cancelled visits are NEVER
-- written here — they go through the API only.
--
-- Run ONLY through the guard wrapper (one transaction; no begin/commit here):
--   sh backend/scripts/dev-db-run.sh backend/sql/dev-seed-demo-past-visits.sql
--
-- Inserts exactly 2 appointments rows (fixed IDs …d0ce, …d0cf), status 'completed'.
-- Inserts NO action_history, notifications or ai_actions rows: no booking, rescheduling or
-- completion event is invented. Requires dev-seed-demo-doctors.sql and the demo patient
-- (demo.patient@agentdesk.invalid, created through sign-up + profile setup).
-- =============================================================================================

-- ---- Guard ------------------------------------------------------------------------------------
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

-- ---- Insert, with every rule checked first ------------------------------------------------------
do $$
declare
  demo_email constant text := 'demo.patient@agentdesk.invalid';
  asha  constant uuid := '00000000-0000-4000-8000-00000000d0c4';
  tphys constant uuid := '00000000-0000-4000-8000-00000000d0c2';
  visit_a constant uuid := '00000000-0000-4000-8000-00000000d0ce';
  visit_b constant uuid := '00000000-0000-4000-8000-00000000d0cf';
  clinic_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_user_id uuid;
  v_patient_id uuid;
  n int;
  date_a date;  -- most recent Mon–Fri on or before clinic_today - 14, Asha Menon 10:00–10:15
  date_b date;  -- most recent Mon–Fri on or before clinic_today - 28, Test Physician 09:00–09:15
begin
  -- Exact-match patient lookup (users_email_lower_unique allows at most one).
  select count(*) into n from public.users where lower(email) = demo_email;
  if n <> 1 then raise exception 'Refusing: expected exactly one user %, found %', demo_email, n; end if;
  select id into v_user_id from public.users where lower(email) = demo_email;

  select count(*) into n from public.patients where profile_id = v_user_id;
  if n <> 1 then raise exception 'Refusing: the demo patient has no patient record yet (complete profile setup first)'; end if;
  select id into v_patient_id from public.patients where profile_id = v_user_id;

  if (select count(*) from public.doctors where id in (asha, tphys) and is_active) <> 2 then
    raise exception 'Refusing: run dev-seed-demo-doctors.sql first';
  end if;

  date_a := clinic_today - 14;
  date_a := date_a - (case extract(dow from date_a)::int when 0 then 2 when 6 then 1 else 0 end);
  date_b := clinic_today - 28;
  date_b := date_b - (case extract(dow from date_b)::int when 0 then 2 when 6 then 1 else 0 end);

  if date_a >= clinic_today or date_b >= clinic_today then
    raise exception 'Refusing: past-visit dates must be before the clinic date';
  end if;

  -- The slot must not already be held by a different active visit (the partial unique index would also stop it).
  if exists (select 1 from public.appointments
              where status not in ('cancelled', 'rescheduled') and id not in (visit_a, visit_b)
                and ((doctor_id = asha  and appointment_date = date_a and start_time = '10:00')
                  or (doctor_id = tphys and appointment_date = date_b and start_time = '09:00'))) then
    raise exception 'Refusing: a past demo slot is already taken by another visit';
  end if;

  -- A fixed ID that exists for someone else means stale data: clean up first.
  if exists (select 1 from public.appointments where id in (visit_a, visit_b) and appointments.patient_id <> v_patient_id) then
    raise exception 'Refusing: a past-visit ID belongs to a different patient; run dev-cleanup-demo-data.sql first';
  end if;

  insert into public.appointments
    (id, patient_id, doctor_id, appointment_date, start_time, end_time, status, reason, booked_by)
  values
    (visit_a, v_patient_id, asha,  date_a, '10:00', '10:15', 'completed', 'Demo visit (DEV)', v_user_id),
    (visit_b, v_patient_id, tphys, date_b, '09:00', '09:15', 'completed', 'Demo visit (DEV)', v_user_id)
  on conflict (id) do nothing;

  -- Post-check.
  select count(*) into n from public.appointments
   where id in (visit_a, visit_b) and status = 'completed' and appointments.patient_id = v_patient_id
     and appointment_date < clinic_today;
  if n <> 2 then raise exception 'Post-check failed: expected 2 completed demo visits, found %', n; end if;
end $$;
