-- Security check of a live database (plan 81, finding F16). READ-ONLY: one SELECT on the catalog.
-- It reads no patient data and changes nothing. Run it in the Supabase SQL Editor.
--
-- Every row must have ok = true. A row with ok = false names the problem in "found".
-- Rows with ok = null are for information. Row-level security is off on the older tables by design;
-- that is safe only while the "public roles" rows are ok.
with
tables as (
  select c.oid, c.relname as name, c.relrowsecurity as rls, pg_get_userbyid(c.relowner) as owner
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
),
public_grants as (
  select t.name, coalesce(r.rolname, 'PUBLIC') as grantee, string_agg(distinct a.privilege_type, ',' order by a.privilege_type) as privileges
  from tables t
  join pg_class c on c.oid = t.oid
  cross join lateral aclexplode(c.relacl) a
  left join pg_roles r on r.oid = a.grantee
  where a.grantee = 0 or r.rolname in ('anon', 'authenticated')
  group by 1, 2
),
app as (select * from pg_roles where rolname = 'agentdesk_app')
select * from (
  select 1 as part, 'public roles have no table access' as check_name,
         not exists (select 1 from public_grants) as ok,
         coalesce((select string_agg(name || ' → ' || grantee || ' (' || privileges || ')', '; ' order by name, grantee) from public_grants), 'none') as found
  union all
  select 2, 'public roles have no column access',
         not exists (select 1 from information_schema.column_privileges where table_schema = 'public' and grantee in ('anon', 'authenticated', 'PUBLIC')),
         coalesce((select string_agg(distinct table_name || ' → ' || grantee, '; ') from information_schema.column_privileges
                   where table_schema = 'public' and grantee in ('anon', 'authenticated', 'PUBLIC')), 'none')
  union all
  select 3, 'policies apply only to agentdesk_app',
         not exists (select 1 from pg_policies where schemaname = 'public' and roles <> array['agentdesk_app']::name[]),
         coalesce((select string_agg(tablename || '.' || policyname, '; ' order by tablename, policyname) from pg_policies
                   where schemaname = 'public' and roles <> array['agentdesk_app']::name[]), 'none')
  union all
  select 4, 'agentdesk_app exists with no special powers',
         exists (select 1 from app where not rolsuper and not rolbypassrls and not rolcreaterole and not rolcreatedb and not rolreplication),
         coalesce((select format('superuser=%s bypassrls=%s createrole=%s createdb=%s replication=%s', rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication) from app), 'role missing')
  union all
  select 5, 'agentdesk_app is not a member of other roles',
         not exists (select 1 from pg_auth_members m join app on app.oid = m.member),
         coalesce((select string_agg(m.roleid::regrole::text, ', ') from pg_auth_members m join app on app.oid = m.member), 'none')
  union all
  select 6, 'agentdesk_app owns no tables',
         not exists (select 1 from tables where owner = 'agentdesk_app'),
         coalesce((select string_agg(name, ', ' order by name) from tables where owner = 'agentdesk_app'), 'none')
  union all
  select 7, 'history can only be added to, not changed or deleted',
         not exists (select 1 from tables t, app where t.name in ('action_history', 'change_request_events', 'security_events')
                     and (has_table_privilege(app.oid, t.oid, 'UPDATE') or has_table_privilege(app.oid, t.oid, 'DELETE') or has_table_privilege(app.oid, t.oid, 'TRUNCATE'))),
         coalesce((select string_agg(t.name, ', ' order by t.name) from tables t, app where t.name in ('action_history', 'change_request_events', 'security_events')
                     and (has_table_privilege(app.oid, t.oid, 'UPDATE') or has_table_privilege(app.oid, t.oid, 'DELETE') or has_table_privilege(app.oid, t.oid, 'TRUNCATE'))), 'none')
  union all
  select 8, 'storage buckets are private',
         not exists (select 1 from storage.buckets where public),
         coalesce((select string_agg(id, ', ' order by id) from storage.buckets where public), 'none')
  union all
  select 9, 'tables without row-level security', null,
         coalesce((select string_agg(name, ', ' order by name) from tables where not rls), 'none')
) checks
order by part;
