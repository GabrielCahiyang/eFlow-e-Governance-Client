-- Allow discarding an empty private/draft project when all linked tasks have
-- already been soft-deleted (deleted_at IS NOT NULL) and have no completed
-- work, approved submissions, funding, or spending history.
-- Cleans up soft-deleted draft tasks and setup/import records atomically so no
-- orphaned rows remain.

CREATE OR REPLACE FUNCTION public.discard_private_project(
  p_project uuid,
  p_title text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  p public.projects;
  v_soft_deleted_task_ids uuid[];
begin
  select * into p
  from public.projects
  where id = p_project
  for update;

  if not found or not coalesce(eflow_publication.draft_manager(p.id, auth.uid()), false) then
    raise exception 'Current private project access required' using errcode = '42501';
  end if;

  if btrim(p_title) is distinct from p.title or length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'Confirm the project title and enter a reason' using errcode = '22023';
  end if;

  -- Active (non-deleted) tasks, funding, library files, invitations, or readiness
  -- reviews still block discarding a draft project.
  if exists(select 1 from public.tasks where linked_project_id = p.id and deleted_at is null)
    or exists(select 1 from eflow_project.funding where project_id = p.id)
    or exists(select 1 from eflow_project.funding_requests where project_id = p.id)
    or exists(select 1 from public.project_library_files where project_id = p.id)
    or exists(select 1 from public.project_invitation_requests where project_id = p.id)
    or exists(select 1 from public.project_readiness_reviews where project_id = p.id) then
    raise exception 'This draft has linked work, funding or review records' using errcode = '23514';
  end if;

  -- Verify no completed work, approved submissions, or spending history exists
  -- (including on soft-deleted tasks) before removing draft records.
  perform eflow_project.assert_project_deletable(p.id);

  select coalesce(array_agg(id), '{}'::uuid[])
  into v_soft_deleted_task_ids
  from public.tasks
  where linked_project_id = p.id
    and deleted_at is not null;

  insert into public.audit_events(
    actor_id, entity_type, entity_id, action, org_id, reason, before_data
  )
  values (
    auth.uid(),
    'project',
    p.id::text,
    'project.draft_discarded',
    p.org_id,
    btrim(p_reason),
    jsonb_build_object(
      'title', p.title,
      'status', p.status,
      'discardedSoftDeletedTaskCount', coalesce(cardinality(v_soft_deleted_task_ids), 0)
    )
  );

  insert into eflow_publication.discard_requests
  values (txid_current(), p.id, auth.uid());

  -- Clean up non-cascading draft records & soft-deleted draft tasks so zero orphans remain.
  delete from public.notifications
  where project_id = p.id
     or (cardinality(v_soft_deleted_task_ids) > 0 and task_id = any(v_soft_deleted_task_ids));

  if cardinality(v_soft_deleted_task_ids) > 0 then
    delete from public.task_status_history where task_id = any(v_soft_deleted_task_ids);
    delete from public.work_tree_events
    where project_id = p.id or root_id = any(v_soft_deleted_task_ids);
    delete from public.tasks where id = any(v_soft_deleted_task_ids);
  else
    delete from public.work_tree_events where project_id = p.id;
  end if;

  delete from public.chat_channels where project_id = p.id;
  delete from public.project_field_history where project_id = p.id;
  delete from public.project_pdf_import_sessions where project_id = p.id;
  delete from public.project_import_batches where project_id = p.id;
  delete from public.projects where id = p.id;

  delete from eflow_publication.discard_requests
  where transaction_id = txid_current()
    and project_id = p.id
    and actor_id = auth.uid();

  return p.id;
end
$function$;
