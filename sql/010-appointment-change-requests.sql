-- 010 — Doctor absences, admin review, patient confirmation and reassignment (plan 55, revision 2).
-- Run once, as postgres, in the Supabase SQL Editor: the STAGING project first, and only after you
-- have reviewed this file and authorized running it. Run 009 before this.
-- ORDER: run 010 on a database BEFORE running the plan 55 backend against it (Drizzle names every
-- model column in an INSERT, so plan 55 code can't write history or notifications without 010).
-- Run it at a quiet time. It gives up after waiting 5 seconds for a lock (or 60 seconds on one
-- statement) instead of making bookings queue behind it; if that happens nothing was kept: run it again.
--
-- It only ADDS. Nothing is dropped, renamed or deleted, and no existing row changes meaning.
-- Running it twice changes nothing the second time: every statement checks first. It starts with a
-- preflight (stops if an earlier draft of 010 was run) and ends with a self-check that aborts the whole
-- file (nothing is kept, enum values included) if any table, column, type, check, foreign key, index,
-- RLS setting, policy, grant or enum value is not exactly as described here.
--
-- 1. Enum values (added, never used in this file, so they're safe inside the transaction):
--      action_type       + 'reassign'                (history row when an accepted change moves a visit to another doctor)
--      notification_type + 'change_request'          (to admins: a doctor can't attend a visit / asks for time off)
--                        + 'change_request_decided'  (to the doctor: approved, rejected, withdrawn; also time-off decisions)
--                        + 'confirmation_needed'     (to the patient: the clinic proposes a change, accept or decline)
--                        + 'patient_responded'       (to admins: the patient accepted or declined)
--                        + 'reassigned'              (to the patient and the replacement doctor: the visit has another doctor)
--                        + 'proposal_withdrawn'      (to the patient: the proposal was pulled back; the visit is unchanged)
--    THESE SEVEN VALUES ARE PERMANENT once committed: Postgres has no ALTER TYPE ... DROP VALUE (see Undo).
-- 2. New types: change_request_kind, change_request_status (pending, under_review,
--    awaiting_patient_confirmation, approved, rejected, withdrawn), absence_kind, absence_status.
-- 3. doctor_unavailability (EXISTING table, existing rows kept) becomes the one place for leave,
--    blocked time and emergencies. New columns: start_time/end_time (null = whole day), kind, status,
--    requested_by, decided_by, decided_at, decision_note. The defaults (kind 'leave', status 'approved',
--    no times, no requester) make every existing row an approved whole-day leave: exactly how it behaves
--    today. The new checks hold for every existing row because the new columns are null or default.
-- 4. appointment_change_requests: one row per affected appointment. The row holds the CURRENT state only:
--      - proposal columns are set exactly while awaiting the patient, and kept once approved;
--      - patient response columns are set only on an approved (accepted) request;
--      - a decline, pull-back or rejection clears the proposal (releasing the held slot); every proposal
--        and every response, accepted or declined, is kept in change_request_events.
--    one_open_change_request  - at most one open (pending / under review / awaiting patient) request per appointment
--    change_request_slot_hold - a slot proposed to a patient is held: two proposals can't hold the same slot
--    The doctor's reason is stored here only, never copied into history, notifications or logs.
--    Nothing expires and nothing changes automatically: an admin proposes, the patient confirms.
-- 5. change_request_events: insert-only audit of every status change of a request or an absence.
-- 6. Nullable link columns, each with a NAMED foreign key: notifications.related_change_request_id /
--    related_absence_id (so a tap opens it) and action_history.change_request_id (unique: one history row
--    per accepted request).
-- 7. RLS is ON for the two new tables, as in 008/009, with policies TO agentdesk_app only. Requests:
--    select/insert/update (no delete, they're an audit record). Events: select/insert only.
--    Who may read or act on a request is enforced in Express.
--
-- Undo (plan 55 §10, Finding 5). Deploy the pre-55 backend and app FIRST (they work on both schemas).
--   Step 1, guard (read-only). Every number must be 0. If not: export the requests and events, and
--   decide with the owner what happens to non-approved or partial-day absences. Dropping the columns
--   would turn a pending, rejected, withdrawn or partial-day absence into a whole-day blocking day off.
--   Notification rows of the new types also need a decision (the pre-55 app has no icon for them).
--     select (select count(*) from public.appointment_change_requests) as requests,
--            (select count(*) from public.change_request_events) as events,
--            (select count(*) from public.doctor_unavailability where status <> 'approved' or start_time is not null) as absences_not_plain,
--            (select count(*) from public.notifications where type::text in ('change_request', 'change_request_decided',
--               'confirmation_needed', 'patient_responded', 'reassigned', 'proposal_withdrawn')) as new_type_notifications;
--   Step 2, in one transaction, in this order (dependents first; the index before the column it uses):
--     begin;
--     alter table public.action_history drop constraint if exists action_history_change_request_id_unique,
--       drop constraint if exists action_history_change_request_id_fkey, drop column if exists change_request_id;
--     alter table public.notifications drop constraint if exists notifications_related_change_request_id_fkey,
--       drop constraint if exists notifications_related_absence_id_fkey,
--       drop column if exists related_change_request_id, drop column if exists related_absence_id;
--     drop table if exists public.change_request_events;
--     drop table if exists public.appointment_change_requests;
--     drop index if exists public.idx_unavailability_doctor_status_dates;
--     alter table public.doctor_unavailability
--       drop constraint if exists doctor_unavailability_times_check, drop constraint if exists doctor_unavailability_kind_times_check,
--       drop constraint if exists doctor_unavailability_decided_check, drop constraint if exists doctor_unavailability_note_length_check,
--       drop constraint if exists doctor_unavailability_requested_by_fkey, drop constraint if exists doctor_unavailability_decided_by_fkey,
--       drop column if exists start_time, drop column if exists end_time, drop column if exists kind, drop column if exists status,
--       drop column if exists requested_by, drop column if exists decided_by, drop column if exists decided_at,
--       drop column if exists decision_note;
--     drop type if exists public.change_request_status, public.change_request_kind, public.absence_status, public.absence_kind;
--     commit;
--   What stays: the seven enum values in section 1 (action_type 'reassign'; notification_type
--   'change_request', 'change_request_decided', 'confirmation_needed', 'patient_responded', 'reassigned',
--   'proposal_withdrawn'). Removing them means swapping the type under action_history, ai_actions (and
--   its CHECK) and notifications, which fails while any row uses them and would rewrite audit rows.
--   Leave them: pre-55 code never writes them. If 010 itself fails or times out, it rolls back
--   completely and these values are not added either.

begin;

-- Fail fast instead of queueing bookings behind this migration's locks (see the header).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- 0. Preflight ---------------------------------------------------------------------------------
-- m010_state records whether this is the first run (doctor_unavailability.kind doesn't exist yet) and
-- how many days off existed before it. It disappears at commit.
create temp table m010_state (first_run boolean not null, legacy_rows bigint not null) on commit drop;

do $$
declare
  spec text;
  typ text;
  expected text;
  v_labels text;
begin
  if to_regclass('public.patient_favourite_doctors') is null then
    raise exception '010 needs 009 first: table patient_favourite_doctors is missing';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'agentdesk_app') then
    raise exception '010 needs the agentdesk_app role';
  end if;

  -- A type that already exists must have exactly these labels, in this order. Anything else means an
  -- earlier draft of 010 was run: stop with a clear message before changing anything.
  foreach spec in array array[
    'change_request_kind:replace_doctor,reschedule',
    'change_request_status:pending,under_review,awaiting_patient_confirmation,approved,rejected,withdrawn',
    'absence_kind:leave,blocked_time,emergency',
    'absence_status:pending,approved,rejected,withdrawn'
  ] loop
    typ := split_part(spec, ':', 1);
    expected := split_part(spec, ':', 2);
    select string_agg(e.enumlabel, ',' order by e.enumsortorder) into v_labels
      from pg_enum e join pg_type ty on ty.oid = e.enumtypid
     where ty.typnamespace = 'public'::regnamespace and ty.typname = typ;
    if v_labels is not null and v_labels <> expected then
      raise exception '010 preflight: an earlier draft of 010 was run (type % has labels %). Nothing was changed.', typ, v_labels;
    end if;
  end loop;
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'appointment_change_requests' and column_name = 'block_day') then
    raise exception '010 preflight: an earlier draft of 010 was run (appointment_change_requests.block_day exists). Nothing was changed.';
  end if;

  insert into m010_state (first_run, legacy_rows)
  select not exists (select 1 from information_schema.columns
                      where table_schema = 'public' and table_name = 'doctor_unavailability' and column_name = 'kind'),
         (select count(*) from public.doctor_unavailability);
end $$;

-- 1. Enum values -------------------------------------------------------------------------------

alter type public.action_type add value if not exists 'reassign';
alter type public.notification_type add value if not exists 'change_request';
alter type public.notification_type add value if not exists 'change_request_decided';
alter type public.notification_type add value if not exists 'confirmation_needed';
alter type public.notification_type add value if not exists 'patient_responded';
alter type public.notification_type add value if not exists 'reassigned';
alter type public.notification_type add value if not exists 'proposal_withdrawn';

-- 2. New types ---------------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_type where typname = 'change_request_kind' and typnamespace = 'public'::regnamespace) then
    create type public.change_request_kind as enum ('replace_doctor', 'reschedule');
  end if;
  if not exists (select 1 from pg_type where typname = 'change_request_status' and typnamespace = 'public'::regnamespace) then
    create type public.change_request_status as enum ('pending', 'under_review', 'awaiting_patient_confirmation', 'approved', 'rejected', 'withdrawn');
  end if;
  if not exists (select 1 from pg_type where typname = 'absence_kind' and typnamespace = 'public'::regnamespace) then
    create type public.absence_kind as enum ('leave', 'blocked_time', 'emergency');
  end if;
  if not exists (select 1 from pg_type where typname = 'absence_status' and typnamespace = 'public'::regnamespace) then
    create type public.absence_status as enum ('pending', 'approved', 'rejected', 'withdrawn');
  end if;
end $$;

-- 3. doctor_unavailability: leave, blocked time and emergencies --------------------------------
-- Plain columns first; their foreign keys are added below by name, so a second run never adds a copy.

alter table public.doctor_unavailability
  add column if not exists start_time time,
  add column if not exists end_time time,
  add column if not exists kind public.absence_kind not null default 'leave',
  add column if not exists status public.absence_status not null default 'approved',
  add column if not exists requested_by uuid,
  add column if not exists decided_by uuid,
  add column if not exists decided_at timestamptz,
  add column if not exists decision_note text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'doctor_unavailability_requested_by_fkey' and conrelid = 'public.doctor_unavailability'::regclass) then
    alter table public.doctor_unavailability add constraint doctor_unavailability_requested_by_fkey
      foreign key (requested_by) references public.profiles (id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'doctor_unavailability_decided_by_fkey' and conrelid = 'public.doctor_unavailability'::regclass) then
    alter table public.doctor_unavailability add constraint doctor_unavailability_decided_by_fkey
      foreign key (decided_by) references public.profiles (id);
  end if;
  -- Both times or neither; a time window is on one date and ends after it starts.
  if not exists (select 1 from pg_constraint where conname = 'doctor_unavailability_times_check' and conrelid = 'public.doctor_unavailability'::regclass) then
    alter table public.doctor_unavailability add constraint doctor_unavailability_times_check
      check ((start_time is null) = (end_time is null) and (start_time is null or (end_time > start_time and start_date = end_date)));
  end if;
  -- Leave is whole days; blocked time always has times; an emergency may be either.
  if not exists (select 1 from pg_constraint where conname = 'doctor_unavailability_kind_times_check' and conrelid = 'public.doctor_unavailability'::regclass) then
    alter table public.doctor_unavailability add constraint doctor_unavailability_kind_times_check
      check ((kind = 'leave' and start_time is null) or (kind = 'blocked_time' and start_time is not null) or kind = 'emergency');
  end if;
  -- Pending has no decision yet; rejected and withdrawn always have one. Approved may have none
  -- (every day off saved before 010 is approved with no decision row).
  if not exists (select 1 from pg_constraint where conname = 'doctor_unavailability_decided_check' and conrelid = 'public.doctor_unavailability'::regclass) then
    alter table public.doctor_unavailability add constraint doctor_unavailability_decided_check
      check ((status = 'pending' and decided_at is null) or status = 'approved' or (status in ('rejected', 'withdrawn') and decided_at is not null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'doctor_unavailability_note_length_check' and conrelid = 'public.doctor_unavailability'::regclass) then
    alter table public.doctor_unavailability add constraint doctor_unavailability_note_length_check
      check (decision_note is null or char_length(decision_note) <= 500);
  end if;
end $$;

create index if not exists idx_unavailability_doctor_status_dates on public.doctor_unavailability (doctor_id, status, start_date, end_date);

-- 4. appointment_change_requests ---------------------------------------------------------------

create table if not exists public.appointment_change_requests (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete restrict,
  doctor_id uuid not null references public.doctors (id) on delete restrict,
  requested_by uuid not null references public.profiles (id),
  absence_id uuid references public.doctor_unavailability (id),
  kind public.change_request_kind not null,
  is_emergency boolean not null default false,
  reason text not null,
  suggested_date date,
  suggested_start_time time,
  status public.change_request_status not null default 'pending',
  reviewer_id uuid references public.profiles (id),
  review_started_at timestamptz,
  proposed_doctor_id uuid references public.doctors (id),
  proposed_date date,
  proposed_start_time time,
  proposed_end_time time,
  proposed_by uuid references public.profiles (id),
  proposed_at timestamptz,
  patient_response_by uuid references public.profiles (id),
  patient_response_at timestamptz,
  confirmation_method text,
  decided_by uuid references public.profiles (id),
  decided_at timestamptz,
  decision_note text,
  result_appointment_id uuid references public.appointments (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint change_requests_reason_length_check check (char_length(reason) between 1 and 500),
  constraint change_requests_note_length_check check (decision_note is null or char_length(decision_note) <= 500),
  constraint change_requests_suggested_time_check check (suggested_start_time is null or suggested_date is not null),
  constraint change_requests_review_check check (num_nulls(reviewer_id, review_started_at) in (0, 2)),
  constraint change_requests_proposal_complete_check check (num_nulls(proposed_doctor_id, proposed_date, proposed_start_time, proposed_end_time, proposed_by, proposed_at) in (0, 6)),
  constraint change_requests_proposal_time_check check (proposed_end_time is null or proposed_end_time > proposed_start_time),
  -- A proposal exists exactly while awaiting the patient, and is kept once accepted.
  constraint change_requests_proposal_status_check check ((proposed_doctor_id is not null) = (status in ('awaiting_patient_confirmation', 'approved'))),
  -- The row's response columns describe only an accepted proposal; declines live in change_request_events.
  constraint change_requests_response_status_check check ((patient_response_at is not null) = (status = 'approved')),
  constraint change_requests_approved_check check (status <> 'approved' or result_appointment_id is not null),
  constraint change_requests_response_check check (num_nulls(patient_response_by, patient_response_at, confirmation_method) in (0, 3) and (confirmation_method is null or confirmation_method in ('in_app', 'phone'))),
  constraint change_requests_decided_check check ((status in ('approved', 'rejected', 'withdrawn')) = (decided_at is not null))
);

create unique index if not exists one_open_change_request on public.appointment_change_requests (appointment_id)
  where status in ('pending', 'under_review', 'awaiting_patient_confirmation');
create unique index if not exists change_request_slot_hold on public.appointment_change_requests (proposed_doctor_id, proposed_date, proposed_start_time)
  where status = 'awaiting_patient_confirmation';
create index if not exists idx_change_requests_status_created on public.appointment_change_requests (status, created_at);
create index if not exists idx_change_requests_doctor_created on public.appointment_change_requests (doctor_id, created_at);
create index if not exists idx_change_requests_absence on public.appointment_change_requests (absence_id);

-- 5. change_request_events (insert-only audit) -------------------------------------------------

create table if not exists public.change_request_events (
  id uuid primary key default gen_random_uuid(),
  change_request_id uuid references public.appointment_change_requests (id),
  absence_id uuid references public.doctor_unavailability (id),
  actor_id uuid not null references public.profiles (id),
  actor_role public.user_role not null,
  from_status text,
  to_status text not null,
  note text,
  details jsonb,
  created_at timestamptz not null default now(),
  constraint change_request_events_target_check check (num_nonnulls(change_request_id, absence_id) = 1),
  constraint change_request_events_note_length_check check (note is null or char_length(note) <= 500)
);

create index if not exists idx_change_request_events_request on public.change_request_events (change_request_id, created_at);
create index if not exists idx_change_request_events_absence on public.change_request_events (absence_id, created_at);

-- 6. Link columns, then their named foreign keys ----------------------------------------------

alter table public.notifications
  add column if not exists related_change_request_id uuid,
  add column if not exists related_absence_id uuid;
alter table public.action_history
  add column if not exists change_request_id uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'notifications_related_change_request_id_fkey' and conrelid = 'public.notifications'::regclass) then
    alter table public.notifications add constraint notifications_related_change_request_id_fkey
      foreign key (related_change_request_id) references public.appointment_change_requests (id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'notifications_related_absence_id_fkey' and conrelid = 'public.notifications'::regclass) then
    alter table public.notifications add constraint notifications_related_absence_id_fkey
      foreign key (related_absence_id) references public.doctor_unavailability (id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'action_history_change_request_id_fkey' and conrelid = 'public.action_history'::regclass) then
    alter table public.action_history add constraint action_history_change_request_id_fkey
      foreign key (change_request_id) references public.appointment_change_requests (id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'action_history_change_request_id_unique' and conrelid = 'public.action_history'::regclass) then
    alter table public.action_history add constraint action_history_change_request_id_unique unique (change_request_id);
  end if;
end $$;

create index if not exists idx_notifications_change_request on public.notifications (related_change_request_id);
create index if not exists idx_notifications_absence on public.notifications (related_absence_id);

-- 7. RLS, grants, policies ---------------------------------------------------------------------

alter table public.appointment_change_requests enable row level security;
alter table public.change_request_events enable row level security;

revoke all on table public.appointment_change_requests from public, anon, authenticated, service_role;
revoke all on table public.change_request_events from public, anon, authenticated, service_role;
-- No delete: a request is an audit record. It is decided or withdrawn, never removed.
grant select, insert, update on public.appointment_change_requests to agentdesk_app;
-- Insert-only audit: events are never changed or removed.
grant select, insert on public.change_request_events to agentdesk_app;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'appointment_change_requests' and policyname = 'appointment_change_requests_app_select') then
    create policy appointment_change_requests_app_select on public.appointment_change_requests for select to agentdesk_app using (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'appointment_change_requests' and policyname = 'appointment_change_requests_app_insert') then
    create policy appointment_change_requests_app_insert on public.appointment_change_requests for insert to agentdesk_app with check (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'appointment_change_requests' and policyname = 'appointment_change_requests_app_update') then
    create policy appointment_change_requests_app_update on public.appointment_change_requests for update to agentdesk_app using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'change_request_events' and policyname = 'change_request_events_app_select') then
    create policy change_request_events_app_select on public.change_request_events for select to agentdesk_app using (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'change_request_events' and policyname = 'change_request_events_app_insert') then
    create policy change_request_events_app_insert on public.change_request_events for insert to agentdesk_app with check (true);
  end if;
end $$;

-- 8. Self-check: any failure raises, and the whole file rolls back ---------------------------
-- It checks what "if not exists" would silently skip on a second run: exact type labels, column
-- types / nullability / defaults, every named check and foreign key, the two partial unique indexes.

do $$
declare
  r text;
  p text;
  v text;
  t text;
  spec text;
  v_labels text;
  v_first_run boolean;
  v_legacy_rows bigint;
begin
  -- Read from the catalog, not by casting: a value added in this transaction can't be cast yet.
  foreach v in array array[
    'action_type:reassign',
    'notification_type:change_request', 'notification_type:change_request_decided',
    'notification_type:confirmation_needed', 'notification_type:patient_responded',
    'notification_type:reassigned', 'notification_type:proposal_withdrawn'
  ] loop
    if not exists (
      select 1 from pg_enum e join pg_type ty on ty.oid = e.enumtypid
      where ty.typnamespace = 'public'::regnamespace and ty.typname = split_part(v, ':', 1) and e.enumlabel = split_part(v, ':', 2)
    ) then
      raise exception '010 check: enum value % is missing', v;
    end if;
  end loop;

  -- The four new types have exactly these labels, in this order.
  foreach spec in array array[
    'change_request_kind:replace_doctor,reschedule',
    'change_request_status:pending,under_review,awaiting_patient_confirmation,approved,rejected,withdrawn',
    'absence_kind:leave,blocked_time,emergency',
    'absence_status:pending,approved,rejected,withdrawn'
  ] loop
    select string_agg(e.enumlabel, ',' order by e.enumsortorder) into v_labels
      from pg_enum e join pg_type ty on ty.oid = e.enumtypid
     where ty.typnamespace = 'public'::regnamespace and ty.typname = split_part(spec, ':', 1);
    if v_labels is distinct from split_part(spec, ':', 2) then
      raise exception '010 check: type % has labels %', split_part(spec, ':', 1), v_labels;
    end if;
  end loop;

  -- New columns on existing tables: table.column : udt : nullable : default prefix ('-' = no default).
  -- The stored default reads e.g. 'leave'::absence_kind, so the prefix is the quoted label alone.
  foreach spec in array array[
    'doctor_unavailability.start_time:time:YES:-',
    'doctor_unavailability.end_time:time:YES:-',
    'doctor_unavailability.kind:absence_kind:NO:''leave''',
    'doctor_unavailability.status:absence_status:NO:''approved''',
    'doctor_unavailability.requested_by:uuid:YES:-',
    'doctor_unavailability.decided_by:uuid:YES:-',
    'doctor_unavailability.decided_at:timestamptz:YES:-',
    'doctor_unavailability.decision_note:text:YES:-',
    'notifications.related_change_request_id:uuid:YES:-',
    'notifications.related_absence_id:uuid:YES:-',
    'action_history.change_request_id:uuid:YES:-'
  ] loop
    if not exists (
      select 1 from information_schema.columns c
       where c.table_schema = 'public'
         and c.table_name = split_part(split_part(spec, ':', 1), '.', 1)
         and c.column_name = split_part(split_part(spec, ':', 1), '.', 2)
         and c.udt_name = split_part(spec, ':', 2)
         and c.is_nullable = split_part(spec, ':', 3)
         and (case when split_part(spec, ':', 4) = '-' then c.column_default is null
                   else c.column_default like split_part(spec, ':', 4) || '%' end)
    ) then
      raise exception '010 check: column % is missing or has the wrong type, nullability or default', split_part(spec, ':', 1);
    end if;
  end loop;

  -- Every named check, and the named foreign keys added outside CREATE TABLE.
  foreach spec in array array[
    'doctor_unavailability:doctor_unavailability_times_check:c',
    'doctor_unavailability:doctor_unavailability_kind_times_check:c',
    'doctor_unavailability:doctor_unavailability_decided_check:c',
    'doctor_unavailability:doctor_unavailability_note_length_check:c',
    'doctor_unavailability:doctor_unavailability_requested_by_fkey:f',
    'doctor_unavailability:doctor_unavailability_decided_by_fkey:f',
    'appointment_change_requests:change_requests_reason_length_check:c',
    'appointment_change_requests:change_requests_note_length_check:c',
    'appointment_change_requests:change_requests_suggested_time_check:c',
    'appointment_change_requests:change_requests_review_check:c',
    'appointment_change_requests:change_requests_proposal_complete_check:c',
    'appointment_change_requests:change_requests_proposal_time_check:c',
    'appointment_change_requests:change_requests_proposal_status_check:c',
    'appointment_change_requests:change_requests_response_status_check:c',
    'appointment_change_requests:change_requests_approved_check:c',
    'appointment_change_requests:change_requests_response_check:c',
    'appointment_change_requests:change_requests_decided_check:c',
    'change_request_events:change_request_events_target_check:c',
    'change_request_events:change_request_events_note_length_check:c',
    'notifications:notifications_related_change_request_id_fkey:f',
    'notifications:notifications_related_absence_id_fkey:f',
    'action_history:action_history_change_request_id_fkey:f',
    'action_history:action_history_change_request_id_unique:u'
  ] loop
    if not exists (
      select 1 from pg_constraint
       where conrelid = ('public.' || split_part(spec, ':', 1))::regclass
         and conname = split_part(spec, ':', 2)
         and contype = split_part(spec, ':', 3)::"char"
    ) then
      raise exception '010 check: constraint % on % is missing', split_part(spec, ':', 2), split_part(spec, ':', 1);
    end if;
  end loop;

  -- Existing days off: on the FIRST run every row is a day off saved before 010. Each must now read
  -- as approved whole-day leave with no requester, and none may have been added or lost. (Later runs
  -- skip this: rows written by plan 55 since then are allowed to be anything the checks permit.)
  select m.first_run, m.legacy_rows into v_first_run, v_legacy_rows from m010_state m;
  if v_first_run then
    if (select count(*) from public.doctor_unavailability) <> v_legacy_rows then
      raise exception '010 check: the number of days off changed during the migration';
    end if;
    if exists (select 1 from public.doctor_unavailability
                where status <> 'approved' or kind <> 'leave' or start_time is not null or end_time is not null or requested_by is not null) then
      raise exception '010 check: an existing day off no longer reads as approved whole-day leave';
    end if;
  end if;

  foreach t in array array['appointment_change_requests', 'change_request_events'] loop
    if not (select relrowsecurity from pg_class where oid = ('public.' || t)::regclass) then
      raise exception '010 check: RLS is not enabled on %', t;
    end if;
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and roles <> array['agentdesk_app']::name[]) then
      raise exception '010 check: a policy on % is not TO agentdesk_app only', t;
    end if;
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
          if has_table_privilege(r, 'public.' || t, p) then
            raise exception '010 check: % still has % on %', r, p, t;
          end if;
        end loop;
      end if;
    end loop;
  end loop;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'appointment_change_requests') <> 3 then
    raise exception '010 check: appointment_change_requests must have exactly three policies';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'change_request_events') <> 2 then
    raise exception '010 check: change_request_events must have exactly two policies';
  end if;

  foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
    if not has_table_privilege('agentdesk_app', 'public.appointment_change_requests', p) then
      raise exception '010 check: agentdesk_app is missing % on appointment_change_requests', p;
    end if;
  end loop;
  foreach p in array array['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
    if has_table_privilege('agentdesk_app', 'public.appointment_change_requests', p) then
      raise exception '010 check: agentdesk_app must not have % on appointment_change_requests', p;
    end if;
  end loop;
  foreach p in array array['SELECT', 'INSERT'] loop
    if not has_table_privilege('agentdesk_app', 'public.change_request_events', p) then
      raise exception '010 check: agentdesk_app is missing % on change_request_events', p;
    end if;
  end loop;
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
    if has_table_privilege('agentdesk_app', 'public.change_request_events', p) then
      raise exception '010 check: agentdesk_app must not have % on change_request_events', p;
    end if;
  end loop;

  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and tablename = 'appointment_change_requests' and indexname = 'one_open_change_request'
      and indexdef ilike '%unique%' and indexdef ilike '%awaiting_patient_confirmation%'
  ) then
    raise exception '010 check: the one-open-request-per-appointment index is missing';
  end if;
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and tablename = 'appointment_change_requests' and indexname = 'change_request_slot_hold'
      and indexdef ilike '%unique%' and indexdef ilike '%where%awaiting_patient_confirmation%'
  ) then
    raise exception '010 check: the slot-hold index is missing';
  end if;
end $$;

commit;

-- Read-only check after running (expected results on the right):
--   select unnest(enum_range(null::public.action_type));                -- includes reassign
--   select unnest(enum_range(null::public.notification_type));          -- includes the six new values
--   select kind, status, count(*) from public.doctor_unavailability group by 1, 2;   -- existing rows: leave, approved; same count as before
--   select id, doctor_id, start_date, end_date, reason from public.doctor_unavailability where reason is not null;
--     -- review: from plan 55b, admins and that doctor will see these reasons
--   select relname, relrowsecurity, relforcerowsecurity from pg_class
--     where relname in ('appointment_change_requests', 'change_request_events');      -- true, false for both
--   select tablename, policyname, cmd, roles from pg_policies
--     where tablename in ('appointment_change_requests', 'change_request_events') order by 1, 2;  -- 3 + 2 rows, {agentdesk_app}
--   select table_name, grantee, string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
--     where table_name in ('appointment_change_requests', 'change_request_events') group by 1, 2 order by 1, 2;
--     -- agentdesk_app: INSERT,SELECT,UPDATE on requests; INSERT,SELECT on events (+ postgres as owner)
