-- Adds the clinic tables to a database that already has the login tables (plan 23).
-- Run once, as postgres, in the Supabase SQL Editor.
--
-- Use this when 001-agentdesk-schema.sql cannot run because users, profiles and the token tables
-- already hold accounts. It only ADDS: nothing is dropped, altered or deleted. Every statement is
-- in one transaction, so if any check or statement fails, nothing is changed.
--
-- The tables, types, indexes and grants are copied from 001-agentdesk-schema.sql and match
-- backend/src/models.

begin;

-- 1. Safety checks: the login tables must exist, and none of the clinic tables may exist yet.
do $$
declare
  missing text;
  present text;
begin
  select string_agg(t, ', ') into missing
  from unnest(array['users', 'profiles', 'refresh_tokens', 'password_reset_tokens', 'email_verification_tokens']) as t
  where to_regclass('public.' || t) is null;
  if missing is not null then
    raise exception 'login tables missing (%); use 001-agentdesk-schema.sql on an empty database instead', missing;
  end if;

  if to_regtype('public.user_role') is null then
    raise exception 'type public.user_role is missing; the login tables do not match the code';
  end if;

  select string_agg(t, ', ') into present
  from unnest(array['doctors', 'doctor_schedules', 'doctor_unavailability', 'patients', 'appointments',
                    'ai_actions', 'action_history', 'notifications']) as t
  where to_regclass('public.' || t) is not null;
  if present is not null then
    raise exception 'clinic tables already exist (%); nothing was changed', present;
  end if;
end
$$;

-- 2. Types the clinic tables need. Each is created only if it does not exist yet.
do $$
begin
  if to_regtype('public.gender') is null then
    create type public.gender as enum ('male', 'female', 'other');
  end if;
  if to_regtype('public.appointment_status') is null then
    create type public.appointment_status as enum ('scheduled', 'completed', 'cancelled', 'no_show', 'rescheduled');
  end if;
  if to_regtype('public.action_type') is null then
    create type public.action_type as enum ('book', 'reschedule', 'cancel');
  end if;
  if to_regtype('public.action_status') is null then
    create type public.action_status as enum ('pending', 'approved', 'rejected', 'expired');
  end if;
  if to_regtype('public.notification_type') is null then
    create type public.notification_type as enum ('booked', 'rescheduled', 'cancelled', 'reminder', 'action_pending');
  end if;
end
$$;

-- 3. The clinic tables (same as 001-agentdesk-schema.sql).
create table public.doctors (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null constraint doctors_profile_id_unique unique references public.profiles (id),
  specialization varchar(100) not null,
  qualification varchar(200) not null,
  experience_years integer not null,
  consultation_fee numeric(10, 2) not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint doctors_experience_years_check check (experience_years >= 0),
  constraint doctors_consultation_fee_check check (consultation_fee > 0)
);
create index idx_doctors_specialization on public.doctors (specialization);
create index idx_doctors_is_active on public.doctors (is_active);

create table public.doctor_schedules (
  id uuid primary key default gen_random_uuid(),
  doctor_id uuid not null references public.doctors (id) on delete cascade,
  day_of_week smallint not null,
  start_time time not null,
  end_time time not null,
  slot_duration_minutes integer not null default 30,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint doctor_schedules_day_of_week_check check (day_of_week between 0 and 6),
  constraint doctor_schedules_time_order_check check (end_time > start_time),
  constraint doctor_schedules_doctor_day_start_unique unique (doctor_id, day_of_week, start_time)
);
create index idx_schedules_doctor_day on public.doctor_schedules (doctor_id, day_of_week);

create table public.doctor_unavailability (
  id uuid primary key default gen_random_uuid(),
  doctor_id uuid not null references public.doctors (id) on delete cascade,
  start_date date not null,
  end_date date not null,
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint doctor_unavailability_date_order_check check (end_date >= start_date)
);
create index idx_unavailability_doctor_dates on public.doctor_unavailability (doctor_id, start_date, end_date);

create table public.patients (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid constraint patients_profile_id_unique unique references public.profiles (id),
  full_name varchar(100) not null,
  phone varchar(15) not null,
  email varchar(100),
  date_of_birth date not null,
  gender public.gender not null,
  address text,
  medical_notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_patients_phone on public.patients (phone);
create index idx_patients_name on public.patients (full_name);

create table public.appointments (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients (id) on delete restrict,
  doctor_id uuid not null references public.doctors (id) on delete restrict,
  appointment_date date not null,
  start_time time not null,
  end_time time not null,
  status public.appointment_status not null default 'scheduled',
  reason text,
  notes text,
  booked_by uuid not null references public.profiles (id),
  rescheduled_from uuid constraint appointments_rescheduled_from_unique unique references public.appointments (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint appointments_time_order_check check (end_time > start_time)
);
create unique index unique_active_doctor_slot on public.appointments (doctor_id, appointment_date, start_time)
  where status not in ('cancelled', 'rescheduled');
create index idx_appointments_patient on public.appointments (patient_id);
create index idx_appointments_doctor_date on public.appointments (doctor_id, appointment_date);
create index idx_appointments_status on public.appointments (status);
create index idx_appointments_date on public.appointments (appointment_date);

create table public.ai_actions (
  id uuid primary key default gen_random_uuid(),
  action_type public.action_type not null,
  status public.action_status not null default 'pending',
  requested_by uuid not null references public.profiles (id),
  doctor_id uuid references public.doctors (id),
  related_patient_id uuid references public.patients (id),
  related_appointment_id uuid references public.appointments (id),
  payload jsonb not null,
  ai_summary text not null,
  user_input text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_ai_actions_status on public.ai_actions (status);
create index idx_ai_actions_requested_by on public.ai_actions (requested_by);
create index idx_ai_actions_doctor on public.ai_actions (doctor_id);

create table public.action_history (
  id uuid primary key default gen_random_uuid(),
  ai_action_id uuid constraint action_history_ai_action_id_unique unique references public.ai_actions (id),
  action_type public.action_type not null,
  performed_by uuid not null references public.profiles (id),
  approved_by uuid references public.profiles (id),
  appointment_id uuid references public.appointments (id),
  before_state jsonb,
  after_state jsonb not null,
  description text not null,
  executed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index idx_history_performed_by on public.action_history (performed_by);
create index idx_history_executed_at on public.action_history (executed_at);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id),
  title varchar(200) not null,
  message text not null,
  type public.notification_type not null,
  is_read boolean not null default false,
  related_appointment_id uuid references public.appointments (id),
  related_ai_action_id uuid references public.ai_actions (id),
  created_at timestamptz not null default now()
);
create index idx_notifications_user_unread on public.notifications (user_id, is_read) where is_read = false;
create index idx_notifications_ai_action on public.notifications (related_ai_action_id);

-- 4. Row Level Security off, like the login tables. Newer Supabase projects turn RLS on for every
--    table created in the SQL Editor; with no policies that blocks agentdesk_app (not the owner, no
--    BYPASSRLS) with 42501. Access is enforced in Express and by the grants below; per-user RLS is a
--    pending decision (docs/03-architecture.md §12).
alter table public.doctors               disable row level security;
alter table public.doctor_schedules      disable row level security;
alter table public.doctor_unavailability disable row level security;
alter table public.patients              disable row level security;
alter table public.appointments          disable row level security;
alter table public.ai_actions            disable row level security;
alter table public.action_history        disable row level security;
alter table public.notifications         disable row level security;

-- 5. Access: no access for Supabase's public roles; least privilege for the server role
--    (same grants as 001-agentdesk-schema.sql).
revoke all on table
  public.doctors,
  public.doctor_schedules,
  public.doctor_unavailability,
  public.patients,
  public.appointments,
  public.ai_actions,
  public.action_history,
  public.notifications
from public, anon, authenticated;

grant select, insert, update on public.doctors, public.patients to agentdesk_app;
grant select, insert, update, delete on public.doctor_schedules, public.doctor_unavailability to agentdesk_app;
grant select, insert, update on public.appointments, public.ai_actions, public.notifications to agentdesk_app;
grant select, insert on public.action_history to agentdesk_app;

commit;
