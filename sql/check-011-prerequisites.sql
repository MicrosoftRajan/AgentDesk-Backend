-- G0 for 011 (plan 70c §4). READ-ONLY: every statement is a SELECT. Nothing here changes the database.
-- Run it in the Supabase SQL Editor of the project you are about to run 011 on, BEFORE 011.
-- Run each part on its own (select the statement, then Run): the editor shows one result at a time.
-- A staging G0 says nothing about production. Production gets its own G0, on the day you run 011 there.
--
-- Stop, and do not run 011, if any of these is true:
--   - Part A: the project is not the one you intend (see the expected values below);
--   - Part B: any row has ok = false;
--   - Part C: ai_actions has more than 100,000 rows, or any 011 object already exists before the first run;
--   - the Postgres major version differs between staging and production.

-- Part A: identity ---------------------------------------------------------------------------------
-- Also record the dashboard's Settings → General → Reference ID.
--   Staging:    marker_table_present = true, and marker_rows shows exactly one row: name demo, project_ref
--               equal to the dashboard ref (which must NOT start with nehiac).
--   Production: the dashboard ref starts with nehiac, and marker_table_present = false.
select current_database() as database,
       current_user as run_as,
       current_setting('server_version') as server_version,
       to_regclass('public.agentdesk_environment') is not null as marker_table_present,
       case when to_regclass('public.agentdesk_environment') is not null
            then query_to_xml('select name, project_ref from public.agentdesk_environment', false, true, '')::text
       end as marker_rows;

-- Part B: prerequisites (the same bytes as 011's preflight; every row must be ok = true) ---------------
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

-- Part C: data facts (counts only, never content) ------------------------------------------------------
-- Before the first run of 011: within_limit = true and every *_exists column is false.
select (select count(*) from public.ai_actions) as ai_actions_rows,
       (select count(*) from public.ai_actions) <= 100000 as within_limit,
       (select count(*) from public.ai_actions where status = 'pending') as ai_actions_pending,
       (select count(*) from public.ai_actions where user_input is not null) as ai_actions_with_user_input,
       to_regclass('public.ai_conversations') is not null as ai_conversations_exists,
       to_regclass('public.ai_requests') is not null as ai_requests_exists,
       to_regclass('public.ai_reply_templates') is not null as ai_reply_templates_exists,
       to_regprocedure('public.ai_reply_descriptor_ok(jsonb)') is not null as ai_reply_descriptor_ok_exists;
