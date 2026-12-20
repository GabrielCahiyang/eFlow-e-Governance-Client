-- Run one BEGIN through ROLLBACK block at a time. Plans do not include user payloads.
-- Use a quiet interval. EXPLAIN ANALYZE runs the SELECT. Do not replay writes.
-- Claims simulate one active confirmed account per role, not an end-to-end login.

-- 1. Full work trees
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select jsonb_agg(public.r7_work_tree(t.id)) from (select id from public.tasks where deleted_at is null order by id limit 40)t;
rollback;

-- 2. Work summaries
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select public.eflow_work_feed(array(select id from public.tasks where deleted_at is null order by id limit 40));
rollback;

-- 3. Admin page with separate count
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'admin' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
with page as (select * from public.audit_events order by created_at desc,id desc limit 500)
select (select count(*) from public.audit_events),json_agg(page) from page;
rollback;

-- 4. Admin page and total together
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'admin' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select public.eflow_audit_window();
rollback;

-- 5. Bell and unread count
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select public.eflow_notification_window(50);
rollback;

-- The surviving indexes should be valid and the duplicate names absent.
select i.indexrelid::regclass::text as index_name, pg_get_indexdef(i.indexrelid) def, i.indisprimary, i.indisunique, i.indisvalid, i.indisreplident, i.indisclustered, exists(select from pg_constraint where conindid=i.indexrelid) is_constraint, s.idx_scan, pg_relation_size(i.indexrelid) bytes from pg_index i join pg_stat_user_indexes s on i.indexrelid=s.indexrelid where s.schemaname='public' and s.indexrelname in ('idx_project_office_members_user_office','project_office_members_user','idx_tasks_org_id','tasks_org_id_idx','tasks_org_idx','tasks_assigned_to_idx','tasks_assignee_idx') order by 1;

-- Direct calls outside scalar SELECTs. Also inspect the expressions for row dependencies.
select schemaname, tablename, policyname, roles,cmd,permissive,qual,with_check
from pg_policies where concat_ws(' ',qual,with_check) ~ 'auth\.(uid|jwt|role)\('
  and regexp_replace(concat_ws(' ',qual,with_check),'SELECT auth\.(uid|jwt|role)\(\)','','gi') ~ 'auth\.(uid|jwt|role)\('
order by 1,2,3;

select has_table_privilege('anon','public.profiles','select') as anonymous_profiles,
       has_table_privilege('authenticated','public.profiles','select') as authenticated_profiles,
       has_function_privilege('anon','public.eflow_login_gateway_endpoint()','execute') as login_discovery;
