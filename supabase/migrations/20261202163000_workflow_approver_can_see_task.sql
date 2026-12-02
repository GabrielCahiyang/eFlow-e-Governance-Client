-- Approval-flow approvers must be able to see the work they are asked to decide.
--
-- Approvers are resolved by role (for example Bagong Role) and are not required
-- to be members of the project, so can_see_task() hid the submitted task from
-- them. RLS then returned no task, no notification (the notification policy
-- depends on can_see_task) and an empty Inbox even though the approval token
-- was pending for them.
--
-- A user who is a current pending approver of a task's active task_submission
-- workflow instance may now see that task. Visibility ends when the instance
-- leaves the approval step.

DO $patch$
declare
  v_def text;
  v_new text;
  v_anchor constant text := E'  IF t.linked_project_id IS NOT NULL THEN\n    SELECT p.id, p.org_id, p.created_by, p.project_lead_id, p.status,';
  v_insert constant text := E'  -- Current approval-flow approver of this task''s submission.\n  IF caller_id = auth.uid() AND EXISTS (\n    SELECT 1\n    FROM public.wf_current_entity_assignees(''task_submission'', target_task::text) a\n    WHERE a.user_id = caller_id\n  ) THEN\n    RETURN true;\n  END IF;\n\n';
begin
  v_def := pg_get_functiondef('public.can_see_task(uuid,uuid)'::regprocedure);
  if position('wf_current_entity_assignees' in v_def) > 0 then
    return;
  end if;
  v_new := replace(v_def, v_anchor, v_insert || v_anchor);
  if v_new = v_def then
    raise exception 'can_see_task anchor not found; function definition changed';
  end if;
  execute v_new;
end
$patch$;
