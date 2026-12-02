-- Approval-flow approvers must be able to see AND decide the work routed to them.
--
-- 1. can_see_task(): replace the pending-approver check with one that covers every
--    task-linked flow (task_submission and subtask_submission, matched by the
--    entity or its task_id context) and that keeps working for an approver who has
--    already acted on the item, so their decision history stays readable.
-- 2. eflow_r7.guard_operation_write(): the approver's decision advances the flow
--    token first, which ends the "pending approver" visibility before the task row
--    is updated. Writes performed by the workflow engine itself (app.wf_syncing_domain,
--    set only inside wf_execute_domain_transition) no longer fail the work-access
--    check; the engine has already verified the approver's authority.

DO $patch$
declare
  v_def text;
  v_new text;
  v_block constant text := E'  -- Approval-flow approver of work routed to this user.\n  IF caller_id = auth.uid() AND (\n    EXISTS (\n      SELECT 1\n      FROM public.workflow_instances wi\n      JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = ''pending''\n      WHERE wi.status = ''in_progress''\n        AND (wi.entity_id = target_task::text OR wi.context_snapshot->>''task_id'' = target_task::text)\n        AND EXISTS (\n          SELECT 1 FROM public.wf_resolve_instance_node_assignees(wi.id, wt.node_id) a\n          WHERE a.user_id = caller_id\n        )\n    )\n    OR EXISTS (\n      SELECT 1\n      FROM public.workflow_action_logs wl\n      JOIN public.workflow_instances wi ON wi.id = wl.instance_id\n      WHERE wl.actor_user_id = caller_id\n        AND wl.action NOT IN (''start'', ''resubmit'')\n        AND (wi.entity_id = target_task::text OR wi.context_snapshot->>''task_id'' = target_task::text)\n    )\n  ) THEN\n    RETURN true;\n  END IF;\n\n';
begin
  v_def := pg_get_functiondef('public.can_see_task(uuid,uuid)'::regprocedure);
  v_new := regexp_replace(
    v_def,
    '  -- (Current approval-flow approver|Approval-flow approver)[^\n]*\n  IF caller_id = auth\.uid\(\) AND.*?RETURN true;\s+END IF;\s*\n',
    replace(v_block, '\', '\\'),
    's'
  );
  if v_new = v_def and position('Approval-flow approver of work routed' in v_def) = 0 then
    raise exception 'can_see_task approver block not found';
  end if;
  execute v_new;
end
$patch$;

DO $patch$
declare
  v_def text;
  v_new text;
  v_old constant text := 'if auth.uid() is not null and not coalesce(eflow_r7.read_root(root_id),false) then raise exception ''Current work access required''';
  v_rep constant text := 'if auth.uid() is not null and current_setting(''app.wf_syncing_domain'', true) is distinct from ''1'' and not coalesce(eflow_r7.read_root(root_id),false) then raise exception ''Current work access required''';
begin
  v_def := pg_get_functiondef('eflow_r7.guard_operation_write()'::regprocedure);
  if position('app.wf_syncing_domain' in v_def) > 0 then
    return;
  end if;
  v_new := replace(v_def, v_old, v_rep);
  if v_new = v_def then
    raise exception 'guard_operation_write anchor not found';
  end if;
  execute v_new;
end
$patch$;
