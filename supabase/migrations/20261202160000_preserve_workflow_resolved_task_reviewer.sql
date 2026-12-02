-- Task Output Review approvals must follow the published approval flow.
--
-- eflow_project.route_task() ran as a BEFORE INSERT/UPDATE trigger on every
-- project task and unconditionally rewrote reviewer_id to the Project Lead (or
-- the Office Head), discarding the reviewer that submit_task_for_review()
-- resolved from the published "Task Output Review" flow. A flow routed to a
-- custom role (for example Bagong Role) therefore still landed in the Head's
-- For Review inbox.
--
-- The submission path now keeps the flow-resolved reviewer, provided that
-- reviewer is an active, non-admin account other than the task assignee.
-- Every other write continues to use the existing Project Lead / Head routing.

CREATE OR REPLACE FUNCTION eflow_project.route_task()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare p public.projects; r uuid;
begin
  -- Preserve the approval-flow reviewer while a task is being submitted/routed.
  if new.status = 'for_review'
     and new.reviewer_id is not null
     and new.reviewer_id is distinct from new.assigned_to
     and (
       current_setting('app.wf_syncing_domain', true) = '1'
       or current_setting('eflow.allow_status_write', true) = 'on'
       or public.wf_has_active_instance('task_submission', new.id::text)
     )
     and exists (
       select 1 from public.profiles
       where id = new.reviewer_id and is_active and role not in ('admin', 'viewer', 'super_admin')
     ) then
    return new;
  end if;

  select * into p from public.projects where id = new.linked_project_id;
  if p.project_lead_id is null then return new; end if;
  if new.assigned_to = p.project_lead_id then
    select head_user_id into r from public.organizations where id = p.org_id;
  else
    r := p.project_lead_id;
  end if;
  if r = new.assigned_to then r := null; end if;
  new.reviewer_id := r; new.backup_reviewer_id := null; new.review_route_mode := 'explicit';
  if new.status = 'for_review' and (r is null or not exists (
       select 1 from public.profiles where id = r and is_active and role not in ('admin', 'viewer', 'super_admin'))) then
    raise exception 'No independent reviewer is available. Appoint a project lead or an independent Head before submitting' using errcode = '23514';
  end if;
  return new;
end $function$;

-- Repair tasks already waiting for review whose active approval flow is pending
-- on a different reviewer than the one the trigger overwrote.
DO $repair$
declare
  rec record;
begin
  perform set_config('app.wf_internal_call', '1', true);
  for rec in
    select t.id as task_id, a.user_id
    from public.tasks t
    cross join lateral (
      select x.user_id
      from public.wf_current_entity_assignees('task_submission', t.id::text) x
      where x.user_id is distinct from t.assigned_to
      order by x.full_name
      limit 1
    ) a
    where t.status = 'for_review'
      and t.deleted_at is null
      and t.reviewer_id is distinct from a.user_id
  loop
    update public.tasks set reviewer_id = rec.user_id where id = rec.task_id;
  end loop;
end
$repair$;
