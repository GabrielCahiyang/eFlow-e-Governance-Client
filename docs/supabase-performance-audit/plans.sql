-- Eflow | PostgreSQL 17 | SQL Editor. Run ONE whole BEGIN...ROLLBACK block at a time.
-- These read-only probes select an existing active, confirmed actor internally by role,
-- set transaction-local sub and role claims and actually execute SELECT as authenticated.
-- Run only as an authorized project operator. No row payloads are printed. A plan can
-- contain constants. Redact before sharing. If a block errors, issue ROLLBACK.
-- No token, app metadata, device/session claims or HTTP context is simulated.
-- The root probe picks the visible non-draft-source task with most subtasks.
-- Use the same data and actor before and after. A missing actor/root raises NO_DATA_FOUND.
-- Do not substitute a write RPC, change role to service_role or run these in a load loop.
-- The 5s bound is deliberate. A cancelled plan needs incident capture, not a longer global timeout.

-- treeplan | Head work tree
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;
target uuid;
begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
  select t.id into strict target
  from public.tasks t join public.projects p on p.id = t.linked_project_id
  where t.deleted_at is null and t.source_collaboration_draft_id is null
    and p.source_collaboration_draft_id is null and public.can_see_task(t.id, actor)
  order by (select count(*) from public.subtasks s where s.task_id = t.id) desc, t.id limit 1;
  perform set_config('audit.root_id',target::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select public.r7_work_tree(current_setting('audit.root_id')::uuid);
rollback;

-- memberplan | Member work tree
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;
target uuid;
begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'member' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
  select t.id into strict target
  from public.tasks t join public.projects p on p.id = t.linked_project_id
  where t.deleted_at is null and t.source_collaboration_draft_id is null
    and p.source_collaboration_draft_id is null and public.can_see_task(t.id, actor)
  order by (select count(*) from public.subtasks s where s.task_id = t.id) desc, t.id limit 1;
  perform set_config('audit.root_id',target::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select public.r7_work_tree(current_setting('audit.root_id')::uuid);
rollback;

-- taskplan | Visible active task list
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
select * from public.tasks where deleted_at is null order by created_at desc,id asc limit 500;
rollback;

-- subplan | Subtasks on selected root
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;
target uuid;
begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
  select t.id into strict target
  from public.tasks t join public.projects p on p.id = t.linked_project_id
  where t.deleted_at is null and t.source_collaboration_draft_id is null
    and p.source_collaboration_draft_id is null and public.can_see_task(t.id, actor)
  order by (select count(*) from public.subtasks s where s.task_id = t.id) desc, t.id limit 1;
  perform set_config('audit.root_id',target::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select * from public.subtasks where task_id = current_setting('audit.root_id')::uuid order by id limit 500;
rollback;

-- blockersplan | Latest blockers, direct read under RLS
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;
target uuid;
begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
  select t.id into strict target
  from public.tasks t join public.projects p on p.id = t.linked_project_id
  where t.deleted_at is null and t.source_collaboration_draft_id is null
    and p.source_collaboration_draft_id is null and public.can_see_task(t.id, actor)
  order by (select count(*) from public.subtasks s where s.task_id = t.id) desc, t.id limit 1;
  perform set_config('audit.root_id',target::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select distinct on (u.subtask_id) u.subtask_id, u.blocker from public.subtask_progress_updates u
where u.task_id = current_setting('audit.root_id')::uuid order by u.subtask_id,u.created_at desc,u.id desc;
rollback;

-- listplan | List workspaces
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
select public.r3_list_workspaces();
rollback;

-- convplan | Conversation list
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
select * from public.list_message_conversations_v2();
rollback;

-- notifplan | Notification page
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
select * from public.notifications where user_id = (select auth.uid()) order by created_at desc limit 50;
rollback;

-- unreadplan | Unread count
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
select count(*) from public.notifications where user_id = (select auth.uid()) and read=false;
rollback;

-- idplan | Audit by one entity
begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;
target uuid;
begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
  select t.id into strict target
  from public.tasks t join public.projects p on p.id = t.linked_project_id
  where t.deleted_at is null and t.source_collaboration_draft_id is null
    and p.source_collaboration_draft_id is null and public.can_see_task(t.id, actor)
  order by (select count(*) from public.subtasks s where s.task_id = t.id) desc, t.id limit 1;
  perform set_config('audit.root_id',target::text,true);
end $audit$;
set local role authenticated;
explain (analyze, buffers, settings, format json)
select id,entity_type,entity_id,action,reason,actor_name,created_at
from public.audit_events where entity_id = current_setting('audit.root_id') order by id limit 500;
rollback;

-- headplan | Head audit count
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
select count(*) from public.audit_events;
rollback;

-- adminplan | Admin page and count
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

-- adminone | Admin one pass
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
with page as (
  select a as item, count(*) over () as total
  from public.audit_events a
  order by a.created_at desc, a.id desc
  limit 500
)
select coalesce(max(total),0) as total, coalesce(json_agg(item order by (item).created_at desc, (item).id desc),'[]'::json) as events
from page;
rollback;

-- Verify the exact count and ordered JSON results together under one snapshot.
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
with baseline as (
  select (select count(*) from public.audit_events) as total,coalesce(json_agg(x order by x.created_at desc,x.id desc),'[]'::json) as events
  from (select * from public.audit_events order by created_at desc,id desc limit 500) x
), proposed as (
  with page as (
  select a as item, count(*) over () as total
  from public.audit_events a
  order by a.created_at desc, a.id desc
  limit 500
)
select coalesce(max(total),0) as total, coalesce(json_agg(item order by (item).created_at desc, (item).id desc),'[]'::json) as events
from page
)
select b.total = p.total as count_ok, b.events::jsonb = p.events::jsonb as rows_and_order_ok
from baseline b cross join proposed p;
rollback;
