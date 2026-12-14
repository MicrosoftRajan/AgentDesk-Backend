-- 011 — AI conversation state, request metrics, reply registry and card decision columns (plan 70c).
-- Run once, as postgres, in the Supabase SQL Editor: the STAGING project first, and only after:
--   1. you have reviewed this file and authorized running it (approval A2 for staging, A3 for production);
--   2. sql/check-011-prerequisites.sql (the read-only G0) shows every row ok on THAT project.
-- A staging G0 says nothing about production: production gets its own G0 on the day you run it there.
-- ORDER: 010 must be fully applied first. Nothing in the running app uses these objects until plan 70d.
-- Run it at a quiet time. It gives up after waiting 5 seconds for a lock (or 60 seconds on one
-- statement); if that happens nothing was kept: run it again.
--
-- One transaction. It adds no enum values, so every statement rolls back on failure.
--   0. Preflight: the requirement manifest (the same bytes as G0 Part B) must be ok on every row:
--      010 fully applied as written (columns, CHECK definitions, foreign keys, indexes, RLS, policies,
--      grants), ai_actions as 001/004 left it, and 011's own objects absent (or exactly as 011 makes them).
--   1. ai_actions is locked and its id, user_input, ai_summary and status are snapshotted.
--   2. ai_reply_descriptor_ok(jsonb): the structural check for ai_conversations.last_reply.
--   3. ai_reply_templates: the closed template registry ("<kind>.<name>" keys), seeded.
--   4. ai_conversations: workflow state only (no typed text), one row per user and surface, deleted
--      24 h after the last activity by the server. last_reply is a reply descriptor only: template key,
--      language, handles, dates, times, small integers. A composite (template, kind) foreign key ties
--      it to the registry.
--   5. ai_requests: text-free metrics, kept 90 days by the server.
--   6. ai_actions: decided_by, decided_at, decision_note, draft_token_hash (unique); user_input becomes
--      nullable (legacy only: AI cards never write it). Existing rows keep every value.
--   7. RLS on the three new tables, policies TO agentdesk_app only; the registry is read-only for it.
--   8. Self-check: any difference raises and nothing is kept, including an ai_actions row whose
--      user_input, ai_summary or status changed, or a row added or lost.
--
-- Undo (plan 70c §3). Deploy a pre-70d backend first (it works on both schemas).
--   Step 1, guard (read-only). Decide with the owner what to keep if any number is above 0:
--     select (select count(*) from public.ai_conversations) as conversations,
--            (select count(*) from public.ai_requests) as request_metrics,
--            (select count(*) from public.ai_actions where decided_at is not null or draft_token_hash is not null) as decided_cards,
--            (select count(*) from public.ai_actions where user_input is null) as cards_without_user_input;
--   Step 2, in one transaction, in this order:
--     begin;
--     drop table if exists public.ai_conversations;   -- ephemeral workflow state
--     drop table if exists public.ai_requests;        -- loses the metrics history
--     drop table if exists public.ai_reply_templates; -- holds no user data
--     drop function if exists public.ai_reply_descriptor_ok(jsonb);
--     alter table public.ai_actions drop constraint if exists ai_actions_draft_token_hash_unique,
--       drop constraint if exists ai_actions_decision_note_length_check, drop constraint if exists ai_actions_decided_check,
--       drop constraint if exists ai_actions_decided_by_fkey,
--       drop column if exists draft_token_hash, drop column if exists decision_note,
--       drop column if exists decided_at, drop column if exists decided_by;  -- loses card decisions recorded since 70d
--     commit;
--   Leave ai_actions.user_input nullable. Re-adding NOT NULL fails once 70d has written a card, and
--   backfilling text would rewrite audit rows.

begin;

-- Fail fast instead of queueing bookings behind this migration's locks (see the header).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- 0. Preflight -----------------------------------------------------------------------------------
-- The manifest below is byte-identical to Part B of sql/check-011-prerequisites.sql (a unit test
-- compares them). It only reads the catalog. The temp table disappears at commit.

create temp table m011_prereq on commit drop as
-- BEGIN PREREQ MANIFEST
with
app as (select oid from pg_roles where rolname = 'agentdesk_app'),
-- Tables 011 depends on (009 and earlier) and the two tables 010 creates.
spec_tables (name) as (values
  ('profiles'), ('patients'), ('doctors'), ('appointments'), ('doctor_unavailability'), ('notifications'),
  ('action_history'), ('ai_actions'), ('patient_favourite_doctors'), ('appointment_change_requests'), ('change_request_events')),
spec_enum_values (type_name, label) as (values
  ('action_type', 'book'), ('action_type', 'reschedule'), ('action_type', 'cancel'), ('action_type', 'reassign'),
  ('notification_type', 'change_request'), ('notification_type', 'change_request_decided'),
  ('notification_type', 'confirmation_needed'), ('notification_type', 'patient_responded'),
  ('notification_type', 'reassigned'), ('notification_type', 'proposal_withdrawn')),
spec_labels (type_name, labels) as (values
  ('change_request_kind', 'replace_doctor,reschedule'),
  ('change_request_status', 'pending,under_review,awaiting_patient_confirmation,approved,rejected,withdrawn'),
  ('absence_kind', 'leave,blocked_time,emergency'),
  ('absence_status', 'pending,approved,rejected,withdrawn')),
-- table, column, "type[ not null][ default <expr>]" exactly as 010 (and 001/004 for ai_actions) define it.
spec_columns (table_name, column_name, expected) as (values
  ('doctor_unavailability', 'start_time', 'time'),
  ('doctor_unavailability', 'end_time', 'time'),
  ('doctor_unavailability', 'kind', 'absence_kind not null default ''leave''::absence_kind'),
  ('doctor_unavailability', 'status', 'absence_status not null default ''approved''::absence_status'),
  ('doctor_unavailability', 'requested_by', 'uuid'),
  ('doctor_unavailability', 'decided_by', 'uuid'),
  ('doctor_unavailability', 'decided_at', 'timestamptz'),
  ('doctor_unavailability', 'decision_note', 'text'),
  ('notifications', 'related_change_request_id', 'uuid'),
  ('notifications', 'related_absence_id', 'uuid'),
  ('action_history', 'change_request_id', 'uuid'),
  ('appointment_change_requests', 'id', 'uuid not null default gen_random_uuid()'),
  ('appointment_change_requests', 'appointment_id', 'uuid not null'),
  ('appointment_change_requests', 'doctor_id', 'uuid not null'),
  ('appointment_change_requests', 'requested_by', 'uuid not null'),
  ('appointment_change_requests', 'absence_id', 'uuid'),
  ('appointment_change_requests', 'kind', 'change_request_kind not null'),
  ('appointment_change_requests', 'is_emergency', 'bool not null default false'),
  ('appointment_change_requests', 'reason', 'text not null'),
  ('appointment_change_requests', 'suggested_date', 'date'),
  ('appointment_change_requests', 'suggested_start_time', 'time'),
  ('appointment_change_requests', 'status', 'change_request_status not null default ''pending''::change_request_status'),
  ('appointment_change_requests', 'reviewer_id', 'uuid'),
  ('appointment_change_requests', 'review_started_at', 'timestamptz'),
  ('appointment_change_requests', 'proposed_doctor_id', 'uuid'),
  ('appointment_change_requests', 'proposed_date', 'date'),
  ('appointment_change_requests', 'proposed_start_time', 'time'),
  ('appointment_change_requests', 'proposed_end_time', 'time'),
  ('appointment_change_requests', 'proposed_by', 'uuid'),
  ('appointment_change_requests', 'proposed_at', 'timestamptz'),
  ('appointment_change_requests', 'patient_response_by', 'uuid'),
  ('appointment_change_requests', 'patient_response_at', 'timestamptz'),
  ('appointment_change_requests', 'confirmation_method', 'text'),
  ('appointment_change_requests', 'decided_by', 'uuid'),
  ('appointment_change_requests', 'decided_at', 'timestamptz'),
  ('appointment_change_requests', 'decision_note', 'text'),
  ('appointment_change_requests', 'result_appointment_id', 'uuid'),
  ('appointment_change_requests', 'created_at', 'timestamptz not null default now()'),
  ('appointment_change_requests', 'updated_at', 'timestamptz not null default now()'),
  ('change_request_events', 'id', 'uuid not null default gen_random_uuid()'),
  ('change_request_events', 'change_request_id', 'uuid'),
  ('change_request_events', 'absence_id', 'uuid'),
  ('change_request_events', 'actor_id', 'uuid not null'),
  ('change_request_events', 'actor_role', 'user_role not null'),
  ('change_request_events', 'from_status', 'text'),
  ('change_request_events', 'to_status', 'text not null'),
  ('change_request_events', 'note', 'text'),
  ('change_request_events', 'details', 'jsonb'),
  ('change_request_events', 'created_at', 'timestamptz not null default now()'),
  ('ai_actions', 'ai_summary', 'text not null'),
  ('ai_actions', 'status', 'action_status not null default ''pending''::action_status')),
spec_column_counts (table_name, n) as (values ('appointment_change_requests', 28), ('change_request_events', 10)),
spec_primary_keys (table_name, cols) as (values ('appointment_change_requests', 'id'), ('change_request_events', 'id')),
-- The 17 CHECK constraints 010 creates, plus ai_actions_booking_actions_only (004): 18 definitions.
-- pg_get_constraintdef text with whitespace collapsed and "public." removed.
spec_checks (table_name, conname, def) as (values
  ('doctor_unavailability', 'doctor_unavailability_times_check', 'CHECK ((((start_time IS NULL) = (end_time IS NULL)) AND ((start_time IS NULL) OR ((end_time > start_time) AND (start_date = end_date)))))'),
  ('doctor_unavailability', 'doctor_unavailability_kind_times_check', 'CHECK ((((kind = ''leave''::absence_kind) AND (start_time IS NULL)) OR ((kind = ''blocked_time''::absence_kind) AND (start_time IS NOT NULL)) OR (kind = ''emergency''::absence_kind)))'),
  ('doctor_unavailability', 'doctor_unavailability_decided_check', 'CHECK ((((status = ''pending''::absence_status) AND (decided_at IS NULL)) OR (status = ''approved''::absence_status) OR ((status = ANY (ARRAY[''rejected''::absence_status, ''withdrawn''::absence_status])) AND (decided_at IS NOT NULL))))'),
  ('doctor_unavailability', 'doctor_unavailability_note_length_check', 'CHECK (((decision_note IS NULL) OR (char_length(decision_note) <= 500)))'),
  ('appointment_change_requests', 'change_requests_reason_length_check', 'CHECK (((char_length(reason) >= 1) AND (char_length(reason) <= 500)))'),
  ('appointment_change_requests', 'change_requests_note_length_check', 'CHECK (((decision_note IS NULL) OR (char_length(decision_note) <= 500)))'),
  ('appointment_change_requests', 'change_requests_suggested_time_check', 'CHECK (((suggested_start_time IS NULL) OR (suggested_date IS NOT NULL)))'),
  ('appointment_change_requests', 'change_requests_review_check', 'CHECK ((num_nulls(reviewer_id, review_started_at) = ANY (ARRAY[0, 2])))'),
  ('appointment_change_requests', 'change_requests_proposal_complete_check', 'CHECK ((num_nulls(proposed_doctor_id, proposed_date, proposed_start_time, proposed_end_time, proposed_by, proposed_at) = ANY (ARRAY[0, 6])))'),
  ('appointment_change_requests', 'change_requests_proposal_time_check', 'CHECK (((proposed_end_time IS NULL) OR (proposed_end_time > proposed_start_time)))'),
  ('appointment_change_requests', 'change_requests_proposal_status_check', 'CHECK (((proposed_doctor_id IS NOT NULL) = (status = ANY (ARRAY[''awaiting_patient_confirmation''::change_request_status, ''approved''::change_request_status]))))'),
  ('appointment_change_requests', 'change_requests_response_status_check', 'CHECK (((patient_response_at IS NOT NULL) = (status = ''approved''::change_request_status)))'),
  ('appointment_change_requests', 'change_requests_approved_check', 'CHECK (((status <> ''approved''::change_request_status) OR (result_appointment_id IS NOT NULL)))'),
  ('appointment_change_requests', 'change_requests_response_check', 'CHECK (((num_nulls(patient_response_by, patient_response_at, confirmation_method) = ANY (ARRAY[0, 3])) AND ((confirmation_method IS NULL) OR (confirmation_method = ANY (ARRAY[''in_app''::text, ''phone''::text])))))'),
  ('appointment_change_requests', 'change_requests_decided_check', 'CHECK (((status = ANY (ARRAY[''approved''::change_request_status, ''rejected''::change_request_status, ''withdrawn''::change_request_status])) = (decided_at IS NOT NULL)))'),
  ('change_request_events', 'change_request_events_target_check', 'CHECK ((num_nonnulls(change_request_id, absence_id) = 1))'),
  ('change_request_events', 'change_request_events_note_length_check', 'CHECK (((note IS NULL) OR (char_length(note) <= 500)))'),
  ('ai_actions', 'ai_actions_booking_actions_only', 'CHECK ((action_type = ANY (ARRAY[''book''::action_type, ''reschedule''::action_type, ''cancel''::action_type])))')),
spec_check_counts (table_name, n) as (values ('appointment_change_requests', 11), ('change_request_events', 2)),
-- Every single-column foreign key of the two 010 tables, plus the five named ones 010 adds elsewhere.
spec_fks (table_name, column_name, expected) as (values
  ('appointment_change_requests', 'appointment_id', 'appointments(id) on delete restrict'),
  ('appointment_change_requests', 'doctor_id', 'doctors(id) on delete restrict'),
  ('appointment_change_requests', 'requested_by', 'profiles(id)'),
  ('appointment_change_requests', 'absence_id', 'doctor_unavailability(id)'),
  ('appointment_change_requests', 'reviewer_id', 'profiles(id)'),
  ('appointment_change_requests', 'proposed_doctor_id', 'doctors(id)'),
  ('appointment_change_requests', 'proposed_by', 'profiles(id)'),
  ('appointment_change_requests', 'patient_response_by', 'profiles(id)'),
  ('appointment_change_requests', 'decided_by', 'profiles(id)'),
  ('appointment_change_requests', 'result_appointment_id', 'appointments(id)'),
  ('change_request_events', 'change_request_id', 'appointment_change_requests(id)'),
  ('change_request_events', 'absence_id', 'doctor_unavailability(id)'),
  ('change_request_events', 'actor_id', 'profiles(id)'),
  ('doctor_unavailability', 'requested_by', 'profiles(id)'),
  ('doctor_unavailability', 'decided_by', 'profiles(id)'),
  ('notifications', 'related_change_request_id', 'appointment_change_requests(id)'),
  ('notifications', 'related_absence_id', 'doctor_unavailability(id)'),
  ('action_history', 'change_request_id', 'appointment_change_requests(id)')),
spec_named (table_name, conname, expected) as (values
  ('doctor_unavailability', 'doctor_unavailability_requested_by_fkey', 'f (requested_by)'),
  ('doctor_unavailability', 'doctor_unavailability_decided_by_fkey', 'f (decided_by)'),
  ('notifications', 'notifications_related_change_request_id_fkey', 'f (related_change_request_id)'),
  ('notifications', 'notifications_related_absence_id_fkey', 'f (related_absence_id)'),
  ('action_history', 'action_history_change_request_id_fkey', 'f (change_request_id)'),
  ('action_history', 'action_history_change_request_id_unique', 'u (change_request_id)')),
-- Indexes: "unique|non-unique (key columns)[ where status: <labels named in the predicate>]".
spec_indexes (table_name, index_name, expected) as (values
  ('appointment_change_requests', 'one_open_change_request', 'unique (appointment_id) where status: awaiting_patient_confirmation,pending,under_review'),
  ('appointment_change_requests', 'change_request_slot_hold', 'unique (proposed_doctor_id,proposed_date,proposed_start_time) where status: awaiting_patient_confirmation'),
  ('doctor_unavailability', 'idx_unavailability_doctor_status_dates', 'non-unique (doctor_id,status,start_date,end_date)'),
  ('appointment_change_requests', 'idx_change_requests_status_created', 'non-unique (status,created_at)'),
  ('appointment_change_requests', 'idx_change_requests_doctor_created', 'non-unique (doctor_id,created_at)'),
  ('appointment_change_requests', 'idx_change_requests_absence', 'non-unique (absence_id)'),
  ('change_request_events', 'idx_change_request_events_request', 'non-unique (change_request_id,created_at)'),
  ('change_request_events', 'idx_change_request_events_absence', 'non-unique (absence_id,created_at)'),
  ('notifications', 'idx_notifications_change_request', 'non-unique (related_change_request_id)'),
  ('notifications', 'idx_notifications_absence', 'non-unique (related_absence_id)')),
spec_policies (table_name, policy_name, expected) as (values
  ('appointment_change_requests', 'appointment_change_requests_app_select', 'select permissive to agentdesk_app using (true)'),
  ('appointment_change_requests', 'appointment_change_requests_app_insert', 'insert permissive to agentdesk_app with check (true)'),
  ('appointment_change_requests', 'appointment_change_requests_app_update', 'update permissive to agentdesk_app using (true) with check (true)'),
  ('change_request_events', 'change_request_events_app_select', 'select permissive to agentdesk_app using (true)'),
  ('change_request_events', 'change_request_events_app_insert', 'insert permissive to agentdesk_app with check (true)')),
spec_policy_counts (table_name, n) as (values ('appointment_change_requests', 3), ('change_request_events', 2)),
spec_privileges (table_name, grantee, expected) as (values
  ('appointment_change_requests', 'agentdesk_app', 'SELECT,INSERT,UPDATE'),
  ('appointment_change_requests', 'anon', 'none'),
  ('appointment_change_requests', 'authenticated', 'none'),
  ('appointment_change_requests', 'service_role', 'none'),
  ('appointment_change_requests', 'PUBLIC', 'none'),
  ('change_request_events', 'agentdesk_app', 'SELECT,INSERT'),
  ('change_request_events', 'anon', 'none'),
  ('change_request_events', 'authenticated', 'none'),
  ('change_request_events', 'service_role', 'none'),
  ('change_request_events', 'PUBLIC', 'none')),
-- 011's own objects: absent before the first run; exactly as 011 creates them on a re-run.
spec_m011_columns (table_name, column_name, expected) as (values
  ('ai_actions', 'decided_by', 'uuid'),
  ('ai_actions', 'decided_at', 'timestamptz'),
  ('ai_actions', 'decision_note', 'text'),
  ('ai_actions', 'draft_token_hash', 'text'),
  ('ai_conversations', 'last_reply_template', 'text stored generated (last_reply ->> ''template''::text)'),
  ('ai_conversations', 'last_reply_kind', 'text stored generated (last_reply ->> ''kind''::text)')),
privilege_names (ord, name) as (values (1, 'SELECT'), (2, 'INSERT'), (3, 'UPDATE'), (4, 'DELETE'), (5, 'TRUNCATE'), (6, 'REFERENCES'), (7, 'TRIGGER')),
-- Rendering helpers.
cols as (
  select c.relname as table_name, a.attname as column_name,
         t.typname || case when a.attnotnull then ' not null' else '' end
           || coalesce(case when a.attgenerated = 's' then ' stored generated ' || pg_get_expr(d.adbin, d.adrelid)
                            else ' default ' || replace(pg_get_expr(d.adbin, d.adrelid), 'public.', '') end, '') as rendered
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid and c.relnamespace = 'public'::regnamespace
  join pg_type t on t.oid = a.atttypid
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attnum > 0 and not a.attisdropped),
fk_rendered as (
  select c.relname as table_name, a.attname as column_name,
         string_agg(r.relname || '(' || ra.attname || ')'
           || case k.confdeltype when 'a' then '' when 'r' then ' on delete restrict' when 'c' then ' on delete cascade'
                                 when 'n' then ' on delete set null' else ' on delete set default' end
           || case k.confupdtype when 'a' then '' else ' on update ' || k.confupdtype::text end
           || case k.confmatchtype when 's' then '' else ' match ' || k.confmatchtype::text end
           || case when k.convalidated then '' else ' not valid' end, ' + ' order by r.relname) as rendered
  from pg_constraint k
  join pg_class c on c.oid = k.conrelid and c.relnamespace = 'public'::regnamespace
  join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
  join pg_class r on r.oid = k.confrelid
  join pg_attribute ra on ra.attrelid = k.confrelid and ra.attnum = k.confkey[1]
  where k.contype = 'f' and cardinality(k.conkey) = 1
  group by c.relname, a.attname),
idx_rendered as (
  select c.relname as table_name, ic.relname as index_name,
         case when i.indisunique then 'unique' else 'non-unique' end
           || ' (' || coalesce((select string_agg(coalesce(a.attname, 'expr'), ',' order by k.ord)
                                from unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
                                left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum), '') || ')'
           || case when i.indpred is null then ''
                   else ' where ' || case when pg_get_expr(i.indpred, i.indrelid) like '%status%' then 'status' else 'other' end || ': '
                        || coalesce((select string_agg(l, ',' order by l)
                                     from unnest(array['pending', 'under_review', 'awaiting_patient_confirmation', 'approved', 'rejected', 'withdrawn']) l
                                     where pg_get_expr(i.indpred, i.indrelid) like '%''' || l || '''%'), 'no status labels') end
           || case when i.indisvalid and i.indisready then '' else ' (invalid)' end as rendered
  from pg_index i
  join pg_class ic on ic.oid = i.indexrelid
  join pg_class c on c.oid = i.indrelid and c.relnamespace = 'public'::regnamespace),
results (check_id, expected, actual, ok) as (
  select 'role:agentdesk_app', 'exists', case when exists (select 1 from app) then 'exists' else 'missing' end, exists (select 1 from app)
  union all
  select 'table:' || s.name, 'ordinary table',
         coalesce((select case c.relkind when 'r' then 'ordinary table' else 'relkind ' || c.relkind::text end
                   from pg_class c where c.oid = to_regclass('public.' || s.name)), 'missing'), null
  from spec_tables s
  union all
  select 'type:user_role', 'enum', case when to_regtype('public.user_role') is null then 'missing' else 'enum' end, null
  union all
  select 'enum:' || s.type_name || ':' || s.label, 'present',
         case when exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
                           where t.typnamespace = 'public'::regnamespace and t.typname = s.type_name and e.enumlabel = s.label)
              then 'present' else 'missing' end, null
  from spec_enum_values s
  union all
  select 'labels:' || s.type_name, s.labels,
         coalesce((select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e join pg_type t on t.oid = e.enumtypid
                   where t.typnamespace = 'public'::regnamespace and t.typname = s.type_name), 'missing'), null
  from spec_labels s
  union all
  select 'column:' || s.table_name || '.' || s.column_name, s.expected,
         coalesce((select c.rendered from cols c where c.table_name = s.table_name and c.column_name = s.column_name), 'missing'), null
  from spec_columns s
  union all
  -- user_input: NOT NULL before the first run of 011, nullable after it.
  select 'column:ai_actions.user_input', 'text not null (before 011) or text (after 011)',
         coalesce((select c.rendered from cols c where c.table_name = 'ai_actions' and c.column_name = 'user_input'), 'missing'),
         coalesce((select c.rendered in ('text not null', 'text') from cols c where c.table_name = 'ai_actions' and c.column_name = 'user_input'), false)
  union all
  select 'column_count:' || s.table_name, s.n::text, (select count(*) from cols c where c.table_name = s.table_name)::text, null
  from spec_column_counts s
  union all
  select 'primary_key:' || s.table_name, s.cols,
         coalesce((select string_agg(a.attname, ',' order by k.ord) from pg_constraint p
                   cross join unnest(p.conkey) with ordinality k(attnum, ord)
                   join pg_attribute a on a.attrelid = p.conrelid and a.attnum = k.attnum
                   where p.conrelid = to_regclass('public.' || s.table_name) and p.contype = 'p'), 'missing'), null
  from spec_primary_keys s
  union all
  select 'check_def:' || s.conname, s.def,
         coalesce((select replace(regexp_replace(pg_get_constraintdef(k.oid), '\s+', ' ', 'g'), 'public.', '')
                          || case when k.convalidated then '' else ' NOT VALID' end
                   from pg_constraint k where k.conrelid = to_regclass('public.' || s.table_name) and k.conname = s.conname and k.contype = 'c'), 'missing'), null
  from spec_checks s
  union all
  select 'check_count:' || s.table_name, s.n::text,
         (select count(*) from pg_constraint k where k.conrelid = to_regclass('public.' || s.table_name) and k.contype = 'c')::text, null
  from spec_check_counts s
  union all
  select 'fk:' || s.table_name || '.' || s.column_name, s.expected,
         coalesce((select f.rendered from fk_rendered f where f.table_name = s.table_name and f.column_name = s.column_name), 'missing'), null
  from spec_fks s
  union all
  select case k when 'f' then 'fk_name:' else 'unique:' end || s.conname, s.expected,
         coalesce((select p.contype::text || ' (' || (select string_agg(a.attname, ',' order by u.ord) from unnest(p.conkey) with ordinality u(attnum, ord)
                                                 join pg_attribute a on a.attrelid = p.conrelid and a.attnum = u.attnum) || ')'
                   from pg_constraint p where p.conrelid = to_regclass('public.' || s.table_name) and p.conname = s.conname), 'missing'), null
  from spec_named s cross join lateral (select left(s.expected, 1) as k) kk
  union all
  select 'index:' || s.index_name, s.expected,
         coalesce((select r.rendered from idx_rendered r where r.table_name = s.table_name and r.index_name = s.index_name), 'missing'), null
  from spec_indexes s
  union all
  select 'rls:' || t, 'enabled, not forced',
         coalesce((select case when c.relrowsecurity then 'enabled' else 'disabled' end || ', ' || case when c.relforcerowsecurity then 'forced' else 'not forced' end
                   from pg_class c where c.oid = to_regclass('public.' || t)), 'missing'), null
  from unnest(array['appointment_change_requests', 'change_request_events']) t
  union all
  select 'policy:' || s.policy_name, s.expected,
         coalesce((select lower(p.cmd) || ' ' || lower(p.permissive) || ' to ' || array_to_string(p.roles, ',')
                          || coalesce(' using (' || p.qual || ')', '') || coalesce(' with check (' || p.with_check || ')', '')
                   from pg_policies p where p.schemaname = 'public' and p.tablename = s.table_name and p.policyname = s.policy_name), 'missing'), null
  from spec_policies s
  union all
  select 'policy_count:' || s.table_name, s.n::text,
         (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = s.table_name)::text, null
  from spec_policy_counts s
  union all
  select 'privileges:' || s.table_name || ':' || s.grantee, s.expected, x.actual,
         x.actual = s.expected or (x.actual = 'role absent' and s.grantee in ('anon', 'authenticated', 'service_role'))
  from spec_privileges s
  cross join lateral (
    select case
      when to_regclass('public.' || s.table_name) is null then 'table missing'
      when s.grantee = 'PUBLIC' then
        coalesce((select string_agg(distinct x.privilege_type, ',') from pg_class c cross join lateral aclexplode(c.relacl) x
                  where c.oid = to_regclass('public.' || s.table_name) and x.grantee = 0), 'none')
      when not exists (select 1 from pg_roles r where r.rolname = s.grantee) then 'role absent'
      else coalesce((select string_agg(pn.name, ',' order by pn.ord) from privilege_names pn
                     where has_table_privilege((select r.oid from pg_roles r where r.rolname = s.grantee), to_regclass('public.' || s.table_name), pn.name)), 'none')
    end as actual) x
  union all
  select 'm011:column:' || s.table_name || '.' || s.column_name, 'absent, or ' || s.expected, x.actual, x.actual in ('absent', s.expected)
  from spec_m011_columns s
  cross join lateral (select coalesce((select c.rendered from cols c where c.table_name = s.table_name and c.column_name = s.column_name), 'absent') as actual) x
  union all
  select 'm011:function:ai_reply_descriptor_ok', 'absent, or immutable md5 69babefdf2b031a6e245a0e71fc7a624', x.actual, x.actual in ('absent', 'immutable md5 69babefdf2b031a6e245a0e71fc7a624')
  from (select coalesce((select case p.provolatile when 'i' then 'immutable' when 's' then 'stable' else 'volatile' end || ' md5 ' || md5(p.prosrc)
                         from pg_proc p where p.oid = to_regprocedure('public.ai_reply_descriptor_ok(jsonb)')), 'absent') as actual) x
  union all
  select 'm011:unique:ai_reply_templates_key_kind_unique', 'absent, or u (key,kind)', x.actual, x.actual in ('absent', 'u (key,kind)')
  from (select coalesce((select p.contype::text || ' (' || (select string_agg(a.attname, ',' order by u.ord) from unnest(p.conkey) with ordinality u(attnum, ord)
                                                       join pg_attribute a on a.attrelid = p.conrelid and a.attnum = u.attnum) || ')'
                         from pg_constraint p where p.conrelid = to_regclass('public.ai_reply_templates') and p.conname = 'ai_reply_templates_key_kind_unique'), 'absent') as actual) x
  union all
  select 'm011:fk:ai_conversations_last_reply_template_kind_fkey',
         'absent, or (last_reply_template,last_reply_kind) -> ai_reply_templates(key,kind) match f', x.actual,
         x.actual in ('absent', '(last_reply_template,last_reply_kind) -> ai_reply_templates(key,kind) match f')
  from (select coalesce((select '(' || (select string_agg(a.attname, ',' order by u.ord) from unnest(p.conkey) with ordinality u(attnum, ord)
                                        join pg_attribute a on a.attrelid = p.conrelid and a.attnum = u.attnum) || ') -> '
                                || r.relname || '(' || (select string_agg(a.attname, ',' order by u.ord) from unnest(p.confkey) with ordinality u(attnum, ord)
                                                        join pg_attribute a on a.attrelid = p.confrelid and a.attnum = u.attnum) || ')'
                                || ' match ' || p.confmatchtype::text
                                || case when p.confdeltype = 'a' and p.confupdtype = 'a' then '' else ' actions ' || p.confdeltype::text || p.confupdtype::text end
                                || case when p.convalidated then '' else ' not valid' end
                         from pg_constraint p join pg_class r on r.oid = p.confrelid
                         where p.conrelid = to_regclass('public.ai_conversations') and p.conname = 'ai_conversations_last_reply_template_kind_fkey'), 'absent') as actual) x
  union all
  -- 011 runs in one transaction, so its objects exist all together or not at all. A partial set means an
  -- earlier draft of 011 (or a hand-made object) is in the way.
  select 'm011:all_or_nothing', 'none present, or all present', x.actual, x.actual in ('none present', 'all present')
  from (select case when count(*) filter (where present) = 0 then 'none present'
                    when count(*) filter (where not present) = 0 then 'all present'
                    else 'partial: ' || string_agg(name, ',' order by name) filter (where present) end as actual
        from (values
          ('ai_conversations', to_regclass('public.ai_conversations') is not null),
          ('ai_requests', to_regclass('public.ai_requests') is not null),
          ('ai_reply_templates', to_regclass('public.ai_reply_templates') is not null),
          ('ai_reply_descriptor_ok', to_regprocedure('public.ai_reply_descriptor_ok(jsonb)') is not null),
          ('ai_actions.decided_by', exists (select 1 from cols c where c.table_name = 'ai_actions' and c.column_name = 'decided_by')),
          ('ai_actions.decided_at', exists (select 1 from cols c where c.table_name = 'ai_actions' and c.column_name = 'decided_at')),
          ('ai_actions.decision_note', exists (select 1 from cols c where c.table_name = 'ai_actions' and c.column_name = 'decision_note')),
          ('ai_actions.draft_token_hash', exists (select 1 from cols c where c.table_name = 'ai_actions' and c.column_name = 'draft_token_hash'))
        ) o(name, present)) x
)
select check_id, expected, actual, coalesce(ok, actual = expected, false) as ok
from results
order by check_id
-- END PREREQ MANIFEST
;

do $$
declare
  v_failed text;
begin
  select string_agg(check_id, ', ' order by check_id) into v_failed from m011_prereq where not ok;
  if v_failed is not null then
    raise exception '011 preflight failed: %. Nothing was changed.', v_failed;
  end if;
end $$;

-- 1. ai_actions: lock, then snapshot the columns that must not change ----------------------------
-- Nothing can write ai_actions until commit, so the comparison in the self-check is exact.

lock table public.ai_actions in access exclusive mode;

create temp table m011_ai_actions_before on commit drop as
  select id, user_input, ai_summary, status::text as status from public.ai_actions;

-- 2. The reply descriptor check function (plan 70c §3a) ------------------------------------------
-- Every key at every level is checked; anything not listed is refused. The CASE chain fixes the
-- evaluation order, so a value is never inspected as the wrong JSON type.

create or replace function public.ai_reply_descriptor_ok(d jsonb) returns boolean
language sql
immutable
set search_path = pg_catalog
as $fn$
select case
  when d is null or jsonb_typeof(d) is distinct from 'object' then false
  when not (d ?& array['v', 'kind', 'template', 'language']) then false
  when exists (select 1 from jsonb_object_keys(d) k
               where k not in ('v', 'kind', 'template', 'language', 'args', 'choices', 'draft')) then false
  when jsonb_typeof(d -> 'v') is distinct from 'number' or (d -> 'v') <> '1'::jsonb then false
  when jsonb_typeof(d -> 'kind') is distinct from 'string'
       or (d ->> 'kind') not in ('answer', 'question', 'draft', 'refused', 'error') then false
  when jsonb_typeof(d -> 'template') is distinct from 'string'
       or (d ->> 'template') !~ '^(answer|question|draft|refused|error)\.[a-z0-9_]{1,32}(\.[a-z0-9_]{1,32})?$' then false
  when jsonb_typeof(d -> 'language') is distinct from 'string'
       or (d ->> 'language') not in ('en', 'hi', 'hinglish') then false
  when (d ? 'draft') <> ((d ->> 'kind') = 'draft') then false
  when d ? 'args' and not (
    case
      when jsonb_typeof(d -> 'args') is distinct from 'object' then false
      when (select count(*) from jsonb_object_keys(d -> 'args')) > 8 then false
      else not exists (
        select 1 from jsonb_each(d -> 'args') a(k, val)
        where not coalesce(case a.k
          -- BEGIN REPLY ARG KEYS
          when 'doctor' then /* handle:D */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^D[1-9][0-9]{0,2}$'
          when 'newDoctor' then /* handle:D */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^D[1-9][0-9]{0,2}$'
          when 'patient' then /* handle:P */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^P[1-9][0-9]{0,2}$'
          when 'appointment' then /* handle:A */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^A[1-9][0-9]{0,2}$'
          when 'slot' then /* handle:S */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^S[1-9][0-9]{0,2}$'
          when 'date' then /* date */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          when 'fromDate' then /* date */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          when 'toDate' then /* date */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          when 'newDate' then /* date */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          when 'time' then /* time */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^[0-9]{2}:[0-9]{2}$'
          when 'newTime' then /* time */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') ~ '^[0-9]{2}:[0-9]{2}$'
          when 'count' then /* int */ jsonb_typeof(a.val) = 'number' and (a.val #>> '{}') ~ '^[0-9]{1,3}$'
          when 'minutes' then /* int */ jsonb_typeof(a.val) = 'number' and (a.val #>> '{}') ~ '^[0-9]{1,3}$'
          when 'errorCode' then /* error_code */ jsonb_typeof(a.val) = 'string' and (a.val #>> '{}') in (
            -- BEGIN REPLY ERROR CODES
            'ai_unavailable', 'rate_limited', 'tool_failed', 'conversation_stale', 'draft_invalid', 'slot_not_available', 'not_allowed'
            -- END REPLY ERROR CODES
          )
          -- END REPLY ARG KEYS
          else false end, false))
    end) then false
  when d ? 'choices' and not (
    case
      when jsonb_typeof(d -> 'choices') is distinct from 'array' then false
      when jsonb_array_length(d -> 'choices') > 10 then false
      else not exists (
        select 1 from jsonb_array_elements(d -> 'choices') c(val)
        where not (jsonb_typeof(c.val) = 'string' and (c.val #>> '{}') ~ '^[PDAS][1-9][0-9]{0,2}$'))
    end) then false
  when d ? 'draft' and not (
    case
      when jsonb_typeof(d -> 'draft') is distinct from 'object' then false
      when exists (select 1 from jsonb_object_keys(d -> 'draft') k
                   where k not in ('action', 'doctor', 'slot', 'patient', 'appointment')) then false
      when not ((d -> 'draft') ?& array['action', 'doctor']) then false
      else coalesce(
        jsonb_typeof(d -> 'draft' -> 'action') = 'string' and (d -> 'draft' ->> 'action') in ('book', 'reschedule', 'cancel')
        and jsonb_typeof(d -> 'draft' -> 'doctor') = 'string' and (d -> 'draft' ->> 'doctor') ~ '^D[1-9][0-9]{0,2}$'
        and (not ((d -> 'draft') ? 'slot')
             or (jsonb_typeof(d -> 'draft' -> 'slot') = 'string' and (d -> 'draft' ->> 'slot') ~ '^S[1-9][0-9]{0,2}$'))
        and (not ((d -> 'draft') ? 'patient')
             or (jsonb_typeof(d -> 'draft' -> 'patient') = 'string' and (d -> 'draft' ->> 'patient') ~ '^P[1-9][0-9]{0,2}$'))
        and (not ((d -> 'draft') ? 'appointment')
             or (jsonb_typeof(d -> 'draft' -> 'appointment') = 'string' and (d -> 'draft' ->> 'appointment') ~ '^A[1-9][0-9]{0,2}$')),
        false)
    end) then false
  else true
end
$fn$;

revoke all on function public.ai_reply_descriptor_ok(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.ai_reply_descriptor_ok(jsonb) to agentdesk_app;

-- 3. ai_reply_templates: the closed template registry ------------------------------------------
-- A key is "<kind>.<name>", so a row's kind can never disagree with its key.

create table if not exists public.ai_reply_templates (
  key text primary key,
  kind text not null,
  constraint ai_reply_templates_key_kind_check
    check (key ~ '^(answer|question|draft|refused|error)\.[a-z0-9_]{1,32}(\.[a-z0-9_]{1,32})?$' and kind = split_part(key, '.', 1)),
  constraint ai_reply_templates_key_kind_unique unique (key, kind)
);

create temp table m011_templates (key text not null, kind text not null) on commit drop;
insert into m011_templates (key, kind) values
-- BEGIN REPLY TEMPLATES
  ('answer.help', 'answer'),
  ('answer.doctors', 'answer'),
  ('answer.slots', 'answer'),
  ('answer.appointments', 'answer'),
  ('answer.day_summary', 'answer'),
  ('answer.committed', 'answer'),
  ('question.which_patient', 'question'),
  ('question.which_doctor', 'question'),
  ('question.which_date', 'question'),
  ('question.which_slot', 'question'),
  ('question.which_appointment', 'question'),
  ('question.rephrase', 'question'),
  ('draft.book', 'draft'),
  ('draft.reschedule', 'draft'),
  ('draft.cancel', 'draft'),
  ('refused.out_of_scope', 'refused'),
  ('refused.medical', 'refused'),
  ('refused.not_allowed', 'refused'),
  ('error.ai_unavailable', 'error'),
  ('error.tool_failed', 'error'),
  ('error.rate_limited', 'error')
-- END REPLY TEMPLATES
;
insert into public.ai_reply_templates (key, kind)
select key, kind from m011_templates
on conflict (key) do nothing;

-- 4. ai_conversations: workflow state only, deleted 24 h after the last activity -----------------

create table if not exists public.ai_conversations (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null,
  role public.user_role not null,
  surface text not null,
  language text not null,
  step text not null default 'idle',
  intent text,
  state jsonb not null default '{}'::jsonb,
  version integer not null default 0,
  last_client_message_id uuid,
  last_reply jsonb,
  last_reply_template text generated always as (last_reply ->> 'template') stored,
  last_reply_kind text generated always as (last_reply ->> 'kind') stored,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_conversations_profile_id_fkey foreign key (profile_id) references public.profiles (id) on delete cascade,
  constraint ai_conversations_last_reply_template_kind_fkey
    foreign key (last_reply_template, last_reply_kind) references public.ai_reply_templates (key, kind) match full,
  constraint ai_conversations_one_per_surface unique (profile_id, surface),
  constraint ai_conversations_surface_check check (surface in ('staff', 'doctor', 'patient')),
  constraint ai_conversations_language_check check (language in ('en', 'hi', 'hinglish')),
  constraint ai_conversations_step_check check (step in ('idle', 'gathering', 'awaiting_choice', 'draft_ready')),
  constraint ai_conversations_intent_check check (intent is null or intent in ('BOOK_APPOINTMENT', 'RESCHEDULE_APPOINTMENT',
    'CANCEL_APPOINTMENT', 'FIND_DOCTOR', 'CHECK_AVAILABILITY', 'LIST_APPOINTMENTS', 'DAY_SUMMARY', 'OUT_OF_SCOPE')),
  constraint ai_conversations_state_check check (jsonb_typeof(state) = 'object' and pg_column_size(state) <= 16384),
  constraint ai_conversations_version_check check (version >= 0),
  constraint ai_conversations_last_reply_check
    check (last_reply is null or (pg_column_size(last_reply) <= 2048 and public.ai_reply_descriptor_ok(last_reply)))
);

create index if not exists idx_ai_conversations_expires_at on public.ai_conversations (expires_at);

-- 5. ai_requests: text-free metrics, kept 90 days -------------------------------------------------

create table if not exists public.ai_requests (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid,
  profile_id uuid,
  role public.user_role not null,
  surface text not null,
  client_message_id uuid not null,
  provider varchar(100),
  model varchar(100),
  rounds smallint not null default 0,
  tools jsonb not null default '[]'::jsonb,
  input_tokens integer,
  output_tokens integer,
  latency_ms integer,
  retries integer not null default 0,
  outcome varchar(40) not null default 'in_progress',
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint ai_requests_conversation_id_fkey foreign key (conversation_id) references public.ai_conversations (id) on delete set null,
  constraint ai_requests_profile_id_fkey foreign key (profile_id) references public.profiles (id) on delete set null,
  constraint ai_requests_conversation_message_unique unique (conversation_id, client_message_id),
  constraint ai_requests_surface_check check (surface in ('staff', 'doctor', 'patient')),
  constraint ai_requests_rounds_check check (rounds between 0 and 8),
  constraint ai_requests_tools_check check (jsonb_typeof(tools) = 'array' and pg_column_size(tools) <= 4096),
  constraint ai_requests_counts_check check (coalesce(input_tokens, 0) >= 0 and coalesce(output_tokens, 0) >= 0
    and coalesce(latency_ms, 0) >= 0 and retries >= 0),
  constraint ai_requests_outcome_check check (outcome in ('in_progress', 'answer', 'question', 'draft', 'refused')
    or outcome ~ '^error:[a-z_]{1,33}$')
);

create index if not exists idx_ai_requests_created_at on public.ai_requests (created_at);
create index if not exists idx_ai_requests_profile_created on public.ai_requests (profile_id, created_at);

-- 6. ai_actions: decision columns (plan 41 Q1); user_input becomes legacy-only -------------------

alter table public.ai_actions
  add column if not exists decided_by uuid,
  add column if not exists decided_at timestamptz,
  add column if not exists decision_note text,
  add column if not exists draft_token_hash text;
alter table public.ai_actions alter column user_input drop not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ai_actions_decided_by_fkey' and conrelid = 'public.ai_actions'::regclass) then
    alter table public.ai_actions add constraint ai_actions_decided_by_fkey foreign key (decided_by) references public.profiles (id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ai_actions_decided_check' and conrelid = 'public.ai_actions'::regclass) then
    alter table public.ai_actions add constraint ai_actions_decided_check check ((decided_by is null) = (decided_at is null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ai_actions_decision_note_length_check' and conrelid = 'public.ai_actions'::regclass) then
    alter table public.ai_actions add constraint ai_actions_decision_note_length_check
      check (decision_note is null or char_length(decision_note) <= 500);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ai_actions_draft_token_hash_unique' and conrelid = 'public.ai_actions'::regclass) then
    alter table public.ai_actions add constraint ai_actions_draft_token_hash_unique unique (draft_token_hash);
  end if;
end $$;

-- 7. RLS, grants, policies -----------------------------------------------------------------------

alter table public.ai_conversations enable row level security;
alter table public.ai_requests enable row level security;
alter table public.ai_reply_templates enable row level security;

revoke all on table public.ai_conversations from public, anon, authenticated, service_role;
revoke all on table public.ai_requests from public, anon, authenticated, service_role;
revoke all on table public.ai_reply_templates from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.ai_conversations to agentdesk_app;
grant select, insert, update, delete on public.ai_requests to agentdesk_app;
-- Read-only: the running app can never add or change a template key.
grant select on public.ai_reply_templates to agentdesk_app;

do $$
declare
  t text;
  c text;
begin
  foreach t in array array['ai_conversations', 'ai_requests'] loop
    foreach c in array array['select', 'insert', 'update', 'delete'] loop
      if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = t || '_app_' || c) then
        execute format('create policy %I on public.%I for %s to agentdesk_app %s', t || '_app_' || c, t, c,
          case c when 'insert' then 'with check (true)' when 'update' then 'using (true) with check (true)' else 'using (true)' end);
      end if;
    end loop;
  end loop;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ai_reply_templates' and policyname = 'ai_reply_templates_app_select') then
    create policy ai_reply_templates_app_select on public.ai_reply_templates for select to agentdesk_app using (true);
  end if;
end $$;

-- 8. Self-check: any failure raises, and the whole file rolls back -------------------------------

do $$
declare
  spec text;
  t text;
  r text;
  p text;
  v_def text;
  v_count bigint;
  v_ids text;
  v_have boolean;
  rec record;
begin
  -- Columns of the new tables and the new ai_actions columns: "table.column : type[ not null][ default …]".
  foreach spec in array array[
    'ai_conversations.id|uuid not null default gen_random_uuid()',
    'ai_conversations.profile_id|uuid not null',
    'ai_conversations.role|user_role not null',
    'ai_conversations.surface|text not null',
    'ai_conversations.language|text not null',
    'ai_conversations.step|text not null default ''idle''::text',
    'ai_conversations.intent|text',
    'ai_conversations.state|jsonb not null default ''{}''::jsonb',
    'ai_conversations.version|int4 not null default 0',
    'ai_conversations.last_client_message_id|uuid',
    'ai_conversations.last_reply|jsonb',
    'ai_conversations.last_reply_template|text stored generated (last_reply ->> ''template''::text)',
    'ai_conversations.last_reply_kind|text stored generated (last_reply ->> ''kind''::text)',
    'ai_conversations.expires_at|timestamptz not null',
    'ai_conversations.created_at|timestamptz not null default now()',
    'ai_conversations.updated_at|timestamptz not null default now()',
    'ai_requests.id|uuid not null default gen_random_uuid()',
    'ai_requests.conversation_id|uuid',
    'ai_requests.profile_id|uuid',
    'ai_requests.role|user_role not null',
    'ai_requests.surface|text not null',
    'ai_requests.client_message_id|uuid not null',
    'ai_requests.provider|varchar',
    'ai_requests.model|varchar',
    'ai_requests.rounds|int2 not null default 0',
    'ai_requests.tools|jsonb not null default ''[]''::jsonb',
    'ai_requests.input_tokens|int4',
    'ai_requests.output_tokens|int4',
    'ai_requests.latency_ms|int4',
    'ai_requests.retries|int4 not null default 0',
    'ai_requests.outcome|varchar not null default ''in_progress''::character varying',
    'ai_requests.created_at|timestamptz not null default now()',
    'ai_requests.completed_at|timestamptz',
    'ai_reply_templates.key|text not null',
    'ai_reply_templates.kind|text not null',
    'ai_actions.decided_by|uuid',
    'ai_actions.decided_at|timestamptz',
    'ai_actions.decision_note|text',
    'ai_actions.draft_token_hash|text',
    'ai_actions.user_input|text',
    'ai_actions.ai_summary|text not null'
  ] loop
    select t.typname || case when a.attnotnull then ' not null' else '' end
             || coalesce(case when a.attgenerated = 's' then ' stored generated ' || pg_get_expr(d.adbin, d.adrelid)
                              else ' default ' || replace(pg_get_expr(d.adbin, d.adrelid), 'public.', '') end, '')
      into v_def
      from pg_attribute a
      join pg_type t on t.oid = a.atttypid
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     where a.attrelid = ('public.' || split_part(split_part(spec, '|', 1), '.', 1))::regclass
       and a.attname = split_part(split_part(spec, '|', 1), '.', 2) and not a.attisdropped;
    if v_def is distinct from split_part(spec, '|', 2) then
      raise exception '011 check: column % is %, expected %', split_part(spec, '|', 1), coalesce(v_def, 'missing'), split_part(spec, '|', 2);
    end if;
  end loop;
  foreach spec in array array['ai_conversations:16', 'ai_requests:17', 'ai_reply_templates:2'] loop
    select count(*) into v_count from pg_attribute
     where attrelid = ('public.' || split_part(spec, ':', 1))::regclass and attnum > 0 and not attisdropped;
    if v_count <> split_part(spec, ':', 2)::int then
      raise exception '011 check: % has % columns, expected %', split_part(spec, ':', 1), v_count, split_part(spec, ':', 2);
    end if;
  end loop;

  -- The 15 CHECK constraints 011 creates, by name and definition, and the exact count per table.
  for rec in select * from (values
      ('ai_conversations', 'ai_conversations_surface_check', 'CHECK ((surface = ANY (ARRAY[''staff''::text, ''doctor''::text, ''patient''::text])))'),
      ('ai_conversations', 'ai_conversations_language_check', 'CHECK ((language = ANY (ARRAY[''en''::text, ''hi''::text, ''hinglish''::text])))'),
      ('ai_conversations', 'ai_conversations_step_check', 'CHECK ((step = ANY (ARRAY[''idle''::text, ''gathering''::text, ''awaiting_choice''::text, ''draft_ready''::text])))'),
      ('ai_conversations', 'ai_conversations_intent_check', 'CHECK (((intent IS NULL) OR (intent = ANY (ARRAY[''BOOK_APPOINTMENT''::text, ''RESCHEDULE_APPOINTMENT''::text, ''CANCEL_APPOINTMENT''::text, ''FIND_DOCTOR''::text, ''CHECK_AVAILABILITY''::text, ''LIST_APPOINTMENTS''::text, ''DAY_SUMMARY''::text, ''OUT_OF_SCOPE''::text]))))'),
      ('ai_conversations', 'ai_conversations_state_check', 'CHECK (((jsonb_typeof(state) = ''object''::text) AND (pg_column_size(state) <= 16384)))'),
      ('ai_conversations', 'ai_conversations_version_check', 'CHECK ((version >= 0))'),
      ('ai_conversations', 'ai_conversations_last_reply_check', 'CHECK (((last_reply IS NULL) OR ((pg_column_size(last_reply) <= 2048) AND ai_reply_descriptor_ok(last_reply))))'),
      ('ai_requests', 'ai_requests_surface_check', 'CHECK ((surface = ANY (ARRAY[''staff''::text, ''doctor''::text, ''patient''::text])))'),
      ('ai_requests', 'ai_requests_rounds_check', 'CHECK (((rounds >= 0) AND (rounds <= 8)))'),
      ('ai_requests', 'ai_requests_tools_check', 'CHECK (((jsonb_typeof(tools) = ''array''::text) AND (pg_column_size(tools) <= 4096)))'),
      ('ai_requests', 'ai_requests_counts_check', 'CHECK (((COALESCE(input_tokens, 0) >= 0) AND (COALESCE(output_tokens, 0) >= 0) AND (COALESCE(latency_ms, 0) >= 0) AND (retries >= 0)))'),
      ('ai_requests', 'ai_requests_outcome_check', 'CHECK ((((outcome)::text = ANY ((ARRAY[''in_progress''::character varying, ''answer''::character varying, ''question''::character varying, ''draft''::character varying, ''refused''::character varying])::text[])) OR ((outcome)::text ~ ''^error:[a-z_]{1,33}$''::text)))'),
      ('ai_actions', 'ai_actions_decided_check', 'CHECK (((decided_by IS NULL) = (decided_at IS NULL)))'),
      ('ai_actions', 'ai_actions_decision_note_length_check', 'CHECK (((decision_note IS NULL) OR (char_length(decision_note) <= 500)))'),
      ('ai_reply_templates', 'ai_reply_templates_key_kind_check', 'CHECK (((key ~ ''^(answer|question|draft|refused|error)\.[a-z0-9_]{1,32}(\.[a-z0-9_]{1,32})?$''::text) AND (kind = split_part(key, ''.''::text, 1))))')
    ) v(table_name, conname, def)
  loop
    select replace(regexp_replace(pg_get_constraintdef(k.oid), '\s+', ' ', 'g'), 'public.', '')
             || case when k.convalidated then '' else ' NOT VALID' end
      into v_def
      from pg_constraint k
     where k.conrelid = ('public.' || rec.table_name)::regclass and k.conname = rec.conname and k.contype = 'c';
    if v_def is distinct from rec.def then
      raise exception '011 check: constraint % is %, expected %', rec.conname, coalesce(v_def, 'missing'), rec.def;
    end if;
  end loop;
  foreach spec in array array['ai_conversations:7', 'ai_requests:5', 'ai_reply_templates:1', 'ai_actions:3'] loop
    select count(*) into v_count from pg_constraint where conrelid = ('public.' || split_part(spec, ':', 1))::regclass and contype = 'c';
    if v_count <> split_part(spec, ':', 2)::int then
      raise exception '011 check: % has % CHECK constraints, expected %', split_part(spec, ':', 1), v_count, split_part(spec, ':', 2);
    end if;
  end loop;

  -- Foreign keys, primary keys and unique constraints by structure:
  -- "table|name|columns|referenced table(columns)|on delete|on update|match", '-' where not a foreign key.
  foreach spec in array array[
    'ai_conversations|ai_conversations_pkey|p|id|-|-|-|-',
    'ai_conversations|ai_conversations_profile_id_fkey|f|profile_id|profiles(id)|c|a|s',
    'ai_conversations|ai_conversations_last_reply_template_kind_fkey|f|last_reply_template,last_reply_kind|ai_reply_templates(key,kind)|a|a|f',
    'ai_conversations|ai_conversations_one_per_surface|u|profile_id,surface|-|-|-|-',
    'ai_requests|ai_requests_pkey|p|id|-|-|-|-',
    'ai_requests|ai_requests_conversation_id_fkey|f|conversation_id|ai_conversations(id)|n|a|s',
    'ai_requests|ai_requests_profile_id_fkey|f|profile_id|profiles(id)|n|a|s',
    'ai_requests|ai_requests_conversation_message_unique|u|conversation_id,client_message_id|-|-|-|-',
    'ai_reply_templates|ai_reply_templates_pkey|p|key|-|-|-|-',
    'ai_reply_templates|ai_reply_templates_key_kind_unique|u|key,kind|-|-|-|-',
    'ai_actions|ai_actions_decided_by_fkey|f|decided_by|profiles(id)|a|a|s',
    'ai_actions|ai_actions_draft_token_hash_unique|u|draft_token_hash|-|-|-|-'
  ] loop
    select k.contype::text || '|'
             || (select string_agg(a.attname, ',' order by u.ord) from unnest(k.conkey) with ordinality u(attnum, ord)
                 join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.attnum) || '|'
             || case when k.contype = 'f' then
                  rc.relname || '(' || (select string_agg(a.attname, ',' order by u.ord) from unnest(k.confkey) with ordinality u(attnum, ord)
                                        join pg_attribute a on a.attrelid = k.confrelid and a.attnum = u.attnum) || ')|'
                  || k.confdeltype::text || '|' || k.confupdtype::text || '|' || k.confmatchtype::text
                else '-|-|-|-' end
             || case when k.convalidated then '' else '|not valid' end
      into v_def
      from pg_constraint k left join pg_class rc on rc.oid = k.confrelid
     where k.conrelid = ('public.' || split_part(spec, '|', 1))::regclass and k.conname = split_part(spec, '|', 2);
    if v_def is distinct from substr(spec, length(split_part(spec, '|', 1)) + length(split_part(spec, '|', 2)) + 3) then
      raise exception '011 check: constraint % is %', split_part(spec, '|', 2), coalesce(v_def, 'missing');
    end if;
  end loop;

  -- Indexes: "table|index|unique|columns" (none of them partial).
  foreach spec in array array[
    'ai_conversations|idx_ai_conversations_expires_at|f|expires_at',
    'ai_requests|idx_ai_requests_created_at|f|created_at',
    'ai_requests|idx_ai_requests_profile_created|f|profile_id,created_at'
  ] loop
    select case when i.indisunique then 't' else 'f' end || '|'
             || (select string_agg(a.attname, ',' order by k.ord) from unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
                 join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum)
             || case when i.indpred is null and i.indisvalid and i.indisready then '' else '|partial or invalid' end
      into v_def
      from pg_index i join pg_class ic on ic.oid = i.indexrelid
     where i.indrelid = ('public.' || split_part(spec, '|', 1))::regclass and ic.relname = split_part(spec, '|', 2);
    if v_def is distinct from split_part(spec, '|', 3) || '|' || split_part(spec, '|', 4) then
      raise exception '011 check: index % is %', split_part(spec, '|', 2), coalesce(v_def, 'missing');
    end if;
  end loop;

  -- RLS on, not forced; exactly these policies, all TO agentdesk_app only.
  foreach t in array array['ai_conversations', 'ai_requests', 'ai_reply_templates'] loop
    if not (select relrowsecurity and not relforcerowsecurity from pg_class where oid = ('public.' || t)::regclass) then
      raise exception '011 check: RLS on % is not enabled (or is forced)', t;
    end if;
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = t
                and (roles <> array['agentdesk_app']::name[] or permissive <> 'PERMISSIVE')) then
      raise exception '011 check: a policy on % is not a permissive policy TO agentdesk_app only', t;
    end if;
  end loop;
  select string_agg(tablename || '.' || policyname || ':' || lower(cmd) || ':' || coalesce(qual, '-') || ':' || coalesce(with_check, '-'), ' ' order by tablename, policyname)
    into v_def
    from pg_policies where schemaname = 'public' and tablename in ('ai_conversations', 'ai_requests', 'ai_reply_templates');
  if v_def is distinct from
     'ai_conversations.ai_conversations_app_delete:delete:true:- ai_conversations.ai_conversations_app_insert:insert:-:true '
     || 'ai_conversations.ai_conversations_app_select:select:true:- ai_conversations.ai_conversations_app_update:update:true:true '
     || 'ai_reply_templates.ai_reply_templates_app_select:select:true:- '
     || 'ai_requests.ai_requests_app_delete:delete:true:- ai_requests.ai_requests_app_insert:insert:-:true '
     || 'ai_requests.ai_requests_app_select:select:true:- ai_requests.ai_requests_app_update:update:true:true' then
    raise exception '011 check: the policies are not exactly as described: %', v_def;
  end if;

  -- Privileges: exact for agentdesk_app; nothing for anon, authenticated, service_role or PUBLIC.
  foreach spec in array array[
    'ai_conversations|SELECT,INSERT,UPDATE,DELETE',
    'ai_requests|SELECT,INSERT,UPDATE,DELETE',
    'ai_reply_templates|SELECT'
  ] loop
    t := split_part(spec, '|', 1);
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
      v_have := has_table_privilege('agentdesk_app', 'public.' || t, p);
      if v_have <> (p = any (string_to_array(split_part(spec, '|', 2), ','))) then
        raise exception '011 check: agentdesk_app % % on %', case when v_have then 'must not have' else 'is missing' end, p, t;
      end if;
      foreach r in array array['anon', 'authenticated', 'service_role'] loop
        if exists (select 1 from pg_roles where rolname = r) and has_table_privilege(r, 'public.' || t, p) then
          raise exception '011 check: % still has % on %', r, p, t;
        end if;
      end loop;
    end loop;
    if exists (select 1 from pg_class c cross join lateral aclexplode(c.relacl) x where c.oid = ('public.' || t)::regclass and x.grantee = 0) then
      raise exception '011 check: PUBLIC has a privilege on %', t;
    end if;
  end loop;
  -- ai_actions grants are unchanged: what 001 grants, still no delete.
  foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
    if not has_table_privilege('agentdesk_app', 'public.ai_actions', p) then
      raise exception '011 check: agentdesk_app is missing % on ai_actions', p;
    end if;
  end loop;
  if has_table_privilege('agentdesk_app', 'public.ai_actions', 'DELETE') then
    raise exception '011 check: agentdesk_app must not have DELETE on ai_actions';
  end if;

  -- The check function: immutable, pinned search_path, this exact body, executable by agentdesk_app only.
  select case p.provolatile when 'i' then 'immutable' else 'not immutable' end || ' md5 ' || md5(p.prosrc)
           || ' ' || coalesce(array_to_string(p.proconfig, ','), 'no config')
    into v_def
    from pg_proc p where p.oid = to_regprocedure('public.ai_reply_descriptor_ok(jsonb)');
  if v_def is distinct from 'immutable md5 69babefdf2b031a6e245a0e71fc7a624 search_path=pg_catalog' then
    raise exception '011 check: function ai_reply_descriptor_ok is %', coalesce(v_def, 'missing');
  end if;
  if not has_function_privilege('agentdesk_app', 'public.ai_reply_descriptor_ok(jsonb)', 'EXECUTE') then
    raise exception '011 check: agentdesk_app cannot execute ai_reply_descriptor_ok';
  end if;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) and has_function_privilege(r, 'public.ai_reply_descriptor_ok(jsonb)', 'EXECUTE') then
      raise exception '011 check: % can execute ai_reply_descriptor_ok', r;
    end if;
  end loop;
  if exists (select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
              where p.oid = to_regprocedure('public.ai_reply_descriptor_ok(jsonb)') and x.grantee = 0) then
    raise exception '011 check: PUBLIC can execute ai_reply_descriptor_ok';
  end if;

  -- The registry holds exactly the seeded (key, kind) pairs, and every kind is its key's prefix.
  if exists (select key, kind from public.ai_reply_templates except select key, kind from m011_templates)
     or exists (select key, kind from m011_templates except select key, kind from public.ai_reply_templates) then
    raise exception '011 check: ai_reply_templates does not hold exactly the seeded templates';
  end if;
  if exists (select 1 from public.ai_reply_templates where kind <> split_part(key, '.', 1)) then
    raise exception '011 check: a template kind does not match its key';
  end if;

  -- ai_actions: no row added, lost or changed in user_input, ai_summary or status (plan 70c §2).
  if (select count(*) from m011_ai_actions_before) <> (select count(*) from public.ai_actions) then
    raise exception '011 check: ai_actions row count changed (% before, % after)',
      (select count(*) from m011_ai_actions_before), (select count(*) from public.ai_actions);
  end if;
  with changed as (
    (select id, user_input, ai_summary, status from m011_ai_actions_before
     except all
     select id, user_input, ai_summary, status::text from public.ai_actions)
    union all
    (select id, user_input, ai_summary, status::text from public.ai_actions
     except all
     select id, user_input, ai_summary, status from m011_ai_actions_before)
  )
  select count(distinct id), string_agg(distinct id::text, ', ') into v_count, v_ids from changed;
  if v_count > 0 then
    raise exception '011 check: % ai_actions row(s) changed: %', v_count, v_ids;
  end if;
end $$;

commit;
