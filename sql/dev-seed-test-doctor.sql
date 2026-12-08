-- DEV ONLY: one test doctor so booking can be tried locally (prompts/29-appointments-flow.md).
-- Never run this against production. Review it, then run it yourself, e.g.:
--   psql "$DATABASE_URL" -f backend/sql/dev-seed-test-doctor.sql
--
-- Creates:
--   * a users row that can never sign in (the password hash is not a valid hash of anything),
--   * a profiles row with role 'doctor' named "Dr Test Physician (DEV)",
--   * a doctors row (General Medicine, ₹500),
--   * weekly hours Monday–Saturday, 09:00–13:00 and 15:00–18:00, 15-minute slots.
-- Fixed IDs + "on conflict do nothing" make it safe to run more than once.

begin;

insert into public.users (id, email, password_hash, email_verified_at)
values (
  '00000000-0000-4000-8000-00000000d0c1',
  'dev.test.doctor@agentdesk.invalid',
  '!dev-seed-account-cannot-sign-in',
  now()
)
on conflict do nothing;

insert into public.profiles (id, full_name, phone, role)
values ('00000000-0000-4000-8000-00000000d0c1', 'Dr Test Physician (DEV)', null, 'doctor')
on conflict do nothing;

insert into public.doctors (id, profile_id, specialization, qualification, experience_years, consultation_fee, is_active)
values (
  '00000000-0000-4000-8000-00000000d0c2',
  '00000000-0000-4000-8000-00000000d0c1',
  'General Medicine',
  'MBBS (test data)',
  8,
  500.00,
  true
)
on conflict do nothing;

-- day_of_week: 0 = Sunday … 6 = Saturday (clinic time, Asia/Kolkata). No Sunday hours.
insert into public.doctor_schedules (doctor_id, day_of_week, start_time, end_time, slot_duration_minutes)
select '00000000-0000-4000-8000-00000000d0c2', d, b.start_time, b.end_time, 15
from generate_series(1, 6) as d
cross join (values (time '09:00', time '13:00'), (time '15:00', time '18:00')) as b (start_time, end_time)
on conflict do nothing;

commit;

-- CLEANUP (dev only). Removes the test doctor and everything booked with them.
-- Uncomment and run when you no longer need it:
--
-- begin;
-- create temporary table dev_test_appts on commit drop as
--   select id from public.appointments where doctor_id = '00000000-0000-4000-8000-00000000d0c2';
-- delete from public.action_history where appointment_id in (select id from dev_test_appts);
-- update public.notifications set related_appointment_id = null where related_appointment_id in (select id from dev_test_appts);
-- update public.ai_actions set related_appointment_id = null where related_appointment_id in (select id from dev_test_appts);
-- update public.appointments set rescheduled_from = null where id in (select id from dev_test_appts);
-- delete from public.appointments where id in (select id from dev_test_appts);
-- delete from public.doctor_schedules where doctor_id = '00000000-0000-4000-8000-00000000d0c2';
-- delete from public.doctor_unavailability where doctor_id = '00000000-0000-4000-8000-00000000d0c2';
-- delete from public.doctors where id = '00000000-0000-4000-8000-00000000d0c2';
-- delete from public.users where id = '00000000-0000-4000-8000-00000000d0c1'; -- cascades to profiles
-- commit;
