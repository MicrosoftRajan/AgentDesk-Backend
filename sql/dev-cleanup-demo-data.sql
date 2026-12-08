-- =============================================================================================
-- dev-cleanup-demo-data.sql — DELETES the plan-32 demo dataset, by exact IDs only
-- (prompts/32-demo-doctors-and-appointments.md, revision 3, checkpoint J). DEV DATABASE ONLY.
--
-- Run ONLY through the guard wrapper (one transaction; no begin/commit here):
--   sh backend/scripts/dev-db-run.sh backend/sql/dev-cleanup-demo-data.sql
--
-- THE DEMO SET (nothing is matched by email suffix or name pattern):
--   - the 6 fixed demo doctors (doctors ids …d0c2 … …d0cc) and their 6 fixed users/profiles ids
--     (…d0c1 … …d0cb); their schedules and leave cascade with the doctor;
--   - the user whose lower(email) EQUALS 'demo.patient@agentdesk.invalid', its profile, and the
--     patients row with that profile_id;
--   - the user whose lower(email) EQUALS 'demo.ownership@agentdesk.invalid' (only exists if the
--     optional ownership check was used), its profile and patients row;
--   - appointments whose doctor is a demo doctor or whose patient is a demo patient, and the
--     action_history / notifications rows of those appointments or of those profiles.
--
-- FAILS CLOSED: it changes nothing if any demo record is linked to a non-demo record, and it rolls
-- everything back if any row outside the demo set changes. Running it twice is a no-op.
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

-- ---- The demo set, resolved once -------------------------------------------------------------------
create temporary table demo_doctors (id uuid primary key) on commit drop;
insert into demo_doctors (id) values
  ('00000000-0000-4000-8000-00000000d0c2'), ('00000000-0000-4000-8000-00000000d0c4'),
  ('00000000-0000-4000-8000-00000000d0c6'), ('00000000-0000-4000-8000-00000000d0c8'),
  ('00000000-0000-4000-8000-00000000d0ca'), ('00000000-0000-4000-8000-00000000d0cc');

create temporary table demo_users (id uuid primary key) on commit drop;
insert into demo_users (id) values
  ('00000000-0000-4000-8000-00000000d0c1'), ('00000000-0000-4000-8000-00000000d0c3'),
  ('00000000-0000-4000-8000-00000000d0c5'), ('00000000-0000-4000-8000-00000000d0c7'),
  ('00000000-0000-4000-8000-00000000d0c9'), ('00000000-0000-4000-8000-00000000d0cb');
insert into demo_users (id)
  select u.id from public.users u
   where lower(u.email) in ('demo.patient@agentdesk.invalid', 'demo.ownership@agentdesk.invalid')
on conflict do nothing;

create temporary table demo_patients (id uuid primary key) on commit drop;
insert into demo_patients (id)
  select p.id from public.patients p where p.profile_id in (select id from demo_users);

create temporary table demo_appts (id uuid primary key) on commit drop;
insert into demo_appts (id)
  select a.id from public.appointments a
   where a.doctor_id in (select id from demo_doctors) or a.patient_id in (select id from demo_patients);

-- A demo doctor id must belong to a demo profile; otherwise these IDs were reused for something else.
do $$ begin
  if exists (select 1 from public.doctors d
              where d.id in (select id from demo_doctors) and d.profile_id not in (select id from demo_users)) then
    raise exception 'Abort: a demo doctor id is linked to a non-demo profile; nothing was changed';
  end if;
end $$;

-- ---- Abort if anything in the set is tied to something outside it -------------------------------
do $$ begin
  if exists (select 1 from public.appointments a
              where a.doctor_id in (select id from demo_doctors) and a.patient_id not in (select id from demo_patients)) then
    raise exception 'Abort: a demo doctor has a visit with a non-demo patient; nothing was changed';
  end if;
  if exists (select 1 from public.appointments a
              where a.patient_id in (select id from demo_patients) and a.doctor_id not in (select id from demo_doctors)) then
    raise exception 'Abort: a demo patient has a visit with a non-demo doctor; nothing was changed';
  end if;
  if exists (select 1 from public.appointments a
              where a.id not in (select id from demo_appts) and a.rescheduled_from in (select id from demo_appts)) then
    raise exception 'Abort: a non-demo visit was rescheduled from a demo visit; nothing was changed';
  end if;
  if exists (select 1 from public.appointments a
              where a.id in (select id from demo_appts) and a.rescheduled_from is not null
                and a.rescheduled_from not in (select id from demo_appts)) then
    raise exception 'Abort: a demo visit was rescheduled from a non-demo visit; nothing was changed';
  end if;
  if exists (select 1 from public.appointments a
              where a.id not in (select id from demo_appts) and a.booked_by in (select id from demo_users)) then
    raise exception 'Abort: a demo account booked a non-demo visit; nothing was changed';
  end if;
  if exists (select 1 from public.action_history h
              where (h.appointment_id in (select id from demo_appts)
                     or h.performed_by in (select id from demo_users)
                     or h.approved_by in (select id from demo_users))
                and (h.appointment_id is null
                     or h.appointment_id not in (select id from demo_appts)
                     or h.ai_action_id is not null
                     or h.performed_by not in (select id from demo_users)
                     or (h.approved_by is not null and h.approved_by not in (select id from demo_users)))) then
    raise exception 'Abort: history links demo and non-demo records; nothing was changed';
  end if;
  if exists (select 1 from public.notifications n
              where (n.related_appointment_id in (select id from demo_appts) or n.user_id in (select id from demo_users))
                and (n.user_id not in (select id from demo_users)
                     or (n.related_appointment_id is not null and n.related_appointment_id not in (select id from demo_appts))
                     or n.related_ai_action_id is not null)) then
    raise exception 'Abort: a notification links demo and non-demo records; nothing was changed';
  end if;
  if exists (select 1 from public.ai_actions x
              where x.requested_by in (select id from demo_users)
                 or x.doctor_id in (select id from demo_doctors)
                 or x.related_patient_id in (select id from demo_patients)
                 or x.related_appointment_id in (select id from demo_appts)) then
    raise exception 'Abort: an AI action references demo records; nothing was changed';
  end if;
end $$;

-- ---- Count every row OUTSIDE the demo set, before ---------------------------------------------------
create temporary table outside_counts (tbl text primary key, before_n bigint, after_n bigint) on commit drop;

create temporary view outside_now as
  select 'users' as tbl, count(*) as n from public.users where id not in (select id from demo_users)
  union all select 'profiles', count(*) from public.profiles where id not in (select id from demo_users)
  union all select 'patients', count(*) from public.patients where id not in (select id from demo_patients)
  union all select 'doctors', count(*) from public.doctors where id not in (select id from demo_doctors)
  union all select 'doctor_schedules', count(*) from public.doctor_schedules where doctor_id not in (select id from demo_doctors)
  union all select 'doctor_unavailability', count(*) from public.doctor_unavailability where doctor_id not in (select id from demo_doctors)
  union all select 'appointments', count(*) from public.appointments where id not in (select id from demo_appts)
  union all select 'action_history', count(*) from public.action_history
             where appointment_id is null or appointment_id not in (select id from demo_appts)
  union all select 'notifications', count(*) from public.notifications
             where user_id not in (select id from demo_users)
               and (related_appointment_id is null or related_appointment_id not in (select id from demo_appts))
  union all select 'ai_actions', count(*) from public.ai_actions
  union all select 'refresh_tokens', count(*) from public.refresh_tokens where user_id not in (select id from demo_users)
  union all select 'password_reset_tokens', count(*) from public.password_reset_tokens where user_id not in (select id from demo_users)
  union all select 'email_verification_tokens', count(*) from public.email_verification_tokens where user_id not in (select id from demo_users);

insert into outside_counts (tbl, before_n) select tbl, n from outside_now;

-- ---- Delete, in foreign-key order -------------------------------------------------------------------
delete from public.notifications
 where related_appointment_id in (select id from demo_appts) or user_id in (select id from demo_users);
delete from public.action_history where appointment_id in (select id from demo_appts);
update public.appointments set rescheduled_from = null
 where id in (select id from demo_appts) and rescheduled_from is not null;
delete from public.appointments where id in (select id from demo_appts);
delete from public.patients where id in (select id from demo_patients);
delete from public.doctors where id in (select id from demo_doctors);   -- schedules and leave cascade
delete from public.users where id in (select id from demo_users);       -- profiles and tokens cascade

-- ---- Verify: nothing outside the set changed, and nothing in it remains ----------------------------
update outside_counts c set after_n = o.n from outside_now o where o.tbl = c.tbl;

do $$
declare
  r record;
begin
  for r in select tbl, before_n, after_n from outside_counts order by tbl loop
    if r.after_n is distinct from r.before_n then
      raise exception 'Rolled back: % rows outside the demo set changed (% → %)', r.tbl, r.before_n, r.after_n;
    end if;
  end loop;
  if exists (select 1 from public.users where id in (select id from demo_users))
     or exists (select 1 from public.doctors where id in (select id from demo_doctors))
     or exists (select 1 from public.patients where id in (select id from demo_patients))
     or exists (select 1 from public.appointments where id in (select id from demo_appts))
     or exists (select 1 from public.doctor_unavailability where id = '00000000-0000-4000-8000-00000000d0cd') then
    raise exception 'Rolled back: some demo rows were not removed';
  end if;
  raise notice 'Demo data removed. Rows outside the demo set unchanged.';
end $$;
