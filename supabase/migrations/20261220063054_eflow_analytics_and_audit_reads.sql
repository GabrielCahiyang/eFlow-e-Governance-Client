-- Delivery analytics needs four totals and per-task amounts, not project setup,
-- individual receipts, authorizations and the rest of the editable flow snapshot.
set local lock_timeout = '1s';
create or replace function eflow_project.analytics_funding(p_projects uuid[])
returns jsonb language plpgsql stable security definer set search_path='' as $analytics$
begin
  if auth.uid() is null then raise exception 'Sign in required' using errcode='42501'; end if;
  if cardinality(p_projects)>25 or coalesce(array_ndims(p_projects),1)<>1 then
    raise exception 'Request at most 25 projects per page' using errcode='22023';
  end if;
  return (
    with visible as materialized (
      select p.id, case when p.status in ('completed','archived') and p.financial_closeout_snapshot is not null
        then p.financial_closeout_snapshot else eflow_project.financial_closeout_summary(p.id) end as closeout
      from public.projects p
      where p.id = any(p_projects) and public.can_see_project(p.id,auth.uid())
        and eflow_m7.project_visible(p.id,auth.uid())
    ),
    funds as (
      select v.id, sum((s->>'currentCertified')::numeric) as total,
        sum((s->>'currentCertified')::numeric - (s->>'unreturnedBalance')::numeric) as allocated
      from visible v cross join lateral jsonb_array_elements(v.closeout->'sources') s group by v.id
    ),
    cash as (
      select v.id, sum(r.released_amount) as released,
        sum(r.actual_spent) filter (where r.status='settled') as spent
      from visible v join public.tasks t on t.linked_project_id=v.id
      join public.petty_cash_requests r on r.task_id=t.id group by v.id
    ),
    lines as (
      select v.id, jsonb_agg(jsonb_build_object('taskId',t.id,'amount',l.amount) order by l.id) as amounts
      from visible v join public.tasks t on t.linked_project_id=v.id
      join public.work_budget_allocations a on a.task_id=t.id
      join public.work_budget_allocation_lines l on l.allocation_id=a.id
      join public.office_budget_sections s on s.id=l.budget_partition_id
      where a.subtask_id is null and a.status='approved' and l.project_funding_id is not null
        and l.amount>0 and public.can_see_task(t.id,auth.uid())
      group by v.id
    )
    select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'total',coalesce(f.total,0),
      'allocated',coalesce(f.allocated,0),'released',coalesce(c.released,0),
      'spent',coalesce(c.spent,0),'taskFunding',coalesce(l.amounts,'[]'::jsonb)) order by v.id),'[]'::jsonb)
    from visible v left join funds f using(id) left join cash c using(id) left join lines l using(id)
  );
end
$analytics$;
revoke all on function eflow_project.analytics_funding(uuid[]) from public, anon;
grant execute on function eflow_project.analytics_funding(uuid[]) to authenticated;

create or replace function public.eflow_analytics_funding(p_projects uuid[])
returns jsonb language sql stable security invoker set search_path='' as $api$
  select eflow_project.analytics_funding(p_projects)
$api$;
revoke all on function public.eflow_analytics_funding(uuid[]) from public, anon;
grant execute on function public.eflow_analytics_funding(uuid[]) to authenticated;

-- Both policies were permissive SELECT for authenticated. Keep their union,
-- the separate restrictive gate and all write policies. Make UID itself scalar.
alter policy audit_read_scoped on public.audit_events
  using ((
    ((select public.auth_role((select auth.uid()))) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role((select auth.uid()))) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role((select auth.uid()))) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  )
    or ((select public.auth_role((select auth.uid()))) <> 'admin'::text and (select public.has_permission((select auth.uid()),'audit.read'::text))));
drop policy audit_read_permission on public.audit_events;
