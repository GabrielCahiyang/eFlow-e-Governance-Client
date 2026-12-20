-- The UI uses these read models only for display. Keep edits on the canonical RPCs.
set local lock_timeout = '2s';
set local statement_timeout = '20s';

-- The existing role helpers are STABLE. Keep all row-dependent checks in the filter,
-- including private_project_audit_visibility and the original permissive OR.
alter policy audit_read_permission on public.audit_events
  using ((select public.auth_role(auth.uid())) <> 'admin'::text and (select public.has_permission(auth.uid(),'audit.read'::text)));
alter policy audit_read_scoped on public.audit_events
  using (
    ((select public.auth_role(auth.uid())) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role(auth.uid())) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role(auth.uid())) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  );

create or replace function public.eflow_audit_window()
returns json language sql stable security invoker set search_path='' as $audit$
with page as (
  select a as item, count(*) over () as total
  from public.audit_events a
  order by a.created_at desc, a.id desc
  limit 500
)
select json_build_object('total',coalesce(max(total),0),
  'events',coalesce(json_agg(item order by (item).created_at desc,(item).id desc),'[]'::json))
from page
$audit$;
revoke all on function public.eflow_audit_window() from public, anon;
grant execute on function public.eflow_audit_window() to authenticated;

-- Both reads see one snapshot. Count all visible unread rows, even outside the page.
create or replace function public.eflow_notification_window(p_limit integer default 50)
returns json language sql stable security invoker set search_path='' as $bell$
select json_build_object(
 'unread', (select count(*) from public.notifications where user_id=(select auth.uid()) and read=false),
 'items',coalesce((select json_agg(n order by n.created_at desc,n.id desc) from (
   select * from public.notifications where user_id=(select auth.uid())
   order by created_at desc,id desc limit greatest(1,least(coalesce(p_limit,50),100))
 ) n),'[]'::json))
$bell$;
revoke all on function public.eflow_notification_window(integer) from public, anon;
grant execute on function public.eflow_notification_window(integer) to authenticated;

-- Existing R7 context and reviewer helpers are private. Never accept an actor from
-- the caller. Authorize every root and node before joining people or progress data.
-- No mutation capability, command revision or history closure belongs to the feed.
create or replace function eflow_r7.feed_summaries(p_roots uuid[])
returns jsonb language plpgsql stable security definer set search_path='' as $feed$
begin
  if auth.uid() is null or not coalesce(eflow_r7.reader(),false) then
    raise exception 'Active identity required' using errcode='42501';
  end if;
  if cardinality(p_roots) > 40 or coalesce(array_ndims(p_roots),1) <> 1 then
    raise exception 'Request at most 40 roots per page' using errcode='22023';
  end if;
  return (
    with recursive
    actor as materialized (select auth.uid() as uid),
    requested as materialized (
      select distinct id from unnest(p_roots) as r(id) where id is not null
    ),
    roots as materialized (
      select q.id, eflow_r7.root(q.id) as root, a.uid
      from requested q cross join actor a
      where a.uid is not null and eflow_r7.read_root(q.id)
    ),
    visible as materialized (
      select r.*, (r.root->>'project')::uuid as project_id, (r.root->>'office')::uuid as office_id
      from roots r
      where (r.root->>'kind' = 'office' and eflow_m7.project_visible((r.root->>'project')::uuid, r.uid))
         or (r.root->>'kind' = 'personal' and eflow_r3.project_access((r.root->>'project')::uuid))
    ),
    scopes as materialized (
      select distinct project_id, office_id, uid, root->>'kind' as kind from visible
    ),
    eligibility as materialized (
      select s.*, case when kind = 'office' then eflow_r7.office_assignable(project_id, office_id, uid)
                       else eflow_r7.member(project_id, office_id, uid) end as eligible
      from scopes s
    ),
    allowed_nodes as materialized (
      select n.*, case when n.status = 'for_review' then eflow_r7.pending_reviewer(n.id) end as reviewer
      from visible v join eflow_r7.nodes n on n.task_id = v.id and n.kind = v.root->>'kind'
      where case n.kind
        when 'office' then eflow_m7.node_visible(v.id, n.id, v.uid)
        when 'personal' then eflow_m7.personal_node_visible(v.id, n.id)
        else false end
    ),
    tree as (
      select n.*, array[n.sibling_order] as path from allowed_nodes n where n.parent_subtask_id is null
      union all
      select n.*, t.path || n.sibling_order from tree t
      join allowed_nodes n on n.task_id = t.task_id and n.parent_subtask_id = t.id
      where cardinality(t.path) < 8
    ),
    blockers as (
      select distinct on (u.task_id, u.subtask_id) u.task_id, u.subtask_id, u.blocker
      from public.subtask_progress_updates u join tree t on t.kind='office' and t.id=u.subtask_id and t.task_id=u.task_id
      order by u.task_id, u.subtask_id, u.created_at desc, u.id desc
    ),
    items as (
      select t.task_id, jsonb_agg(jsonb_build_object(
        'id',t.id,'task_id',t.task_id,'parent_subtask_id',t.parent_subtask_id,
        'lead_id',t.lead_id,'title',t.title,'assigned_to_ids',coalesce(t.assigned_to_ids,'{}'),
        'sibling_order',t.sibling_order,'due_date',t.due_date,'is_standalone',t.is_standalone,
        'status',t.status,'percent_complete',t.percent_complete,'custom_status_id',s.custom_status_id,
        'blocker',b.blocker,'current_reviewer',t.reviewer,'can_review',coalesce(t.reviewer = v.uid,false)
      ) order by t.path, t.id) as nodes
      from tree t join visible v on v.id=t.task_id
      left join public.subtasks s on t.kind='office' and s.task_id=t.task_id and s.id=t.id
      left join blockers b on b.task_id=t.task_id and b.subtask_id=t.id
      group by t.task_id
    ),
    participants as (
      select id as task_id, uid as person from visible
      union select id, (root->>'lead')::uuid from visible
      union select id, jsonb_array_elements_text(root->'people')::uuid from visible
      union select task_id, lead_id from tree
      union select task_id, unnest(assigned_to_ids) from tree
    ),
    people as (
      select v.id, jsonb_agg(jsonb_build_object(
        'id',p.id,'name',p.full_name,'eligible',case when p.id=v.uid then coalesce(e.eligible,false) end
      ) order by p.full_name,p.id) as names
      from visible v join participants u on u.task_id=v.id join public.profiles p on p.id=u.person
      join eligibility e on e.project_id=v.project_id and e.office_id is not distinct from v.office_id
        and e.kind=v.root->>'kind'
      group by v.id
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'root', v.root || jsonb_build_object('blocker',case when v.root->>'kind'='office' then (
        select u.blocker from public.task_progress_updates u where u.task_id=v.id
        order by u.created_at desc,u.id desc limit 1) end),
      'people',coalesce(p.names,'[]'::jsonb),'nodes',coalesce(i.nodes,'[]'::jsonb)
    ) order by v.id),'[]'::jsonb)
    from visible v left join items i on i.task_id=v.id left join people p on p.id=v.id
  );
end
$feed$;
revoke all on function eflow_r7.feed_summaries(uuid[]) from public, anon;
grant execute on function eflow_r7.feed_summaries(uuid[]) to authenticated;

create or replace function public.eflow_work_feed(p_roots uuid[])
returns jsonb language sql stable security invoker set search_path='' as $api$
  select eflow_r7.feed_summaries(p_roots)
$api$;
revoke all on function public.eflow_work_feed(uuid[]) from public, anon;
grant execute on function public.eflow_work_feed(uuid[]) to authenticated;
