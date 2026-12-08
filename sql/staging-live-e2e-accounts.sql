-- =============================================================================================
-- staging-live-e2e-accounts.sql — test accounts for the plan-46a live-update check (STAGING ONLY)
--
-- WHERE TO RUN: the STAGING project's Supabase SQL Editor only (it runs as postgres). It refuses to
--   run unless public.agentdesk_environment exists (sql/dev-mark-demo-database.sql, which itself
--   refuses on any project that already held data). NEVER in the real-data project.
--
-- BEFORE RUNNING:
--   1. Sign up five accounts through the app or API pointed at STAGING (all start as patients).
--   2. Put their emails on the five marked lines below. Nothing else needs editing.
--
-- WHAT IT DOES (one transaction; any failed check changes nothing)
--   - Marks the five emails verified.
--   - receptionist  -> profiles.role = 'receptionist'
--   - doctor X, Y   -> profiles.role = 'doctor', a doctors row, and weekly hours every day
--                      08:00–22:00 in 30-minute slots (so "today" usually has a free slot)
--   - patient A, B  -> a patients record linked to the login (labelled "(STAGING)")
--
-- IT REFUSES IF
--   - not run as postgres, or the staging marker is missing,
--   - an email was not filled in, is missing, or is used twice,
--   - any of the five accounts is not a plain patient account with no patient/doctor record yet.
-- =============================================================================================

begin;

do $$
declare
  email_patient_a constant text := '<<PATIENT_A_EMAIL>>';  -- <== EDIT
  email_patient_b constant text := '<<PATIENT_B_EMAIL>>';  -- <== EDIT
  email_reception constant text := '<<RECEPTION_EMAIL>>';  -- <== EDIT
  email_doctor_x  constant text := '<<DOCTOR_X_EMAIL>>';   -- <== EDIT
  email_doctor_y  constant text := '<<DOCTOR_Y_EMAIL>>';   -- <== EDIT
  emails text[] := array[email_patient_a, email_patient_b, email_reception, email_doctor_x, email_doctor_y];
  e text;
  uid uuid;
  ids uuid[] := '{}';
  doc_id uuid;
  d int;
begin
  if current_user <> 'postgres' then
    raise exception 'Refusing: run this as postgres in the STAGING project''s SQL Editor';
  end if;
  if to_regclass('public.agentdesk_environment') is null
     or not exists (select 1 from public.agentdesk_environment where name = 'demo') then
    raise exception 'Refusing: staging marker missing (run sql/dev-mark-demo-database.sql on the new, empty project first)';
  end if;

  foreach e in array emails loop
    if e like '<<%' then
      raise exception 'Refusing: fill in all five emails on the marked lines';
    end if;
    select u.id into uid from public.users u where lower(u.email) = lower(e);
    if uid is null then
      raise exception 'Refusing: an email has no account yet (sign it up first)';
    end if;
    if uid = any(ids) then
      raise exception 'Refusing: the same account is listed twice';
    end if;
    if not exists (select 1 from public.profiles p where p.id = uid and p.role = 'patient')
       or exists (select 1 from public.patients pt where pt.profile_id = uid)
       or exists (select 1 from public.doctors dr where dr.profile_id = uid) then
      raise exception 'Refusing: every account must be a fresh patient sign-up with no records yet';
    end if;
    ids := ids || uid;
  end loop;

  update public.users set email_verified_at = coalesce(email_verified_at, now()) where id = any(ids);

  -- Patients A and B: a record linked to their login.
  insert into public.patients (profile_id, full_name, phone, email, date_of_birth, gender)
  values
    (ids[1], 'Patient A (STAGING)', '+919000000001', email_patient_a, '1990-01-01', 'female'),
    (ids[2], 'Patient B (STAGING)', '+919000000002', email_patient_b, '1992-02-02', 'male');

  -- Receptionist.
  update public.profiles set role = 'receptionist' where id = ids[3];

  -- Doctors X and Y, with hours every day.
  update public.profiles set role = 'doctor' where id in (ids[4], ids[5]);
  foreach uid in array array[ids[4], ids[5]] loop
    insert into public.doctors (profile_id, specialization, qualification, experience_years, consultation_fee)
    values (uid, 'General Medicine', 'MBBS (STAGING)', 5, 500)
    returning id into doc_id;
    for d in 0..6 loop
      insert into public.doctor_schedules (doctor_id, day_of_week, start_time, end_time, slot_duration_minutes)
      values (doc_id, d, '08:00', '22:00', 30);
    end loop;
  end loop;
end $$;

commit;

-- Read-only check (optional): roles and records for the staging test accounts.
-- select p.role, (pt.id is not null) as has_patient, (dr.id is not null) as has_doctor
-- from public.profiles p left join public.patients pt on pt.profile_id = p.id
-- left join public.doctors dr on dr.profile_id = p.id order by p.role;
