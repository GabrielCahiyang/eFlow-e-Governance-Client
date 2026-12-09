-- Allow planning-phase, unassigned, and AI-extracted subtasks to remain visible to
-- authorized parent-task viewers.
-- Fixes Office Head / Project Lead seeing 0 subtasks after "Create project with AI"
-- when "Add subtasks" and "Suggest people" are both enabled (assigning teammates as Task Leads).

SET lock_timeout = '10s';

-- 1. Update eflow_m7.node_visible (used by RESTRICTIVE RLS policy m7_operational_subtask and work tree helpers)
CREATE OR REPLACE FUNCTION eflow_m7.node_visible(p_root uuid, p_node uuid, p_actor uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (
    select 1 from public.subtasks s
    join public.tasks t on t.id = s.task_id
    left join public.projects p on p.id = t.linked_project_id
    where t.id = p_root and s.id = p_node and t.deleted_at is null and (
      coalesce(t.assigned_to, t.recommendation_lead_id) = p_actor
      or p.status = 'planning'
      or coalesce(t.assigned_to, t.recommendation_lead_id) is null
      or s.source = 'ai_extracted'
      or t.status::text in ('in_progress', 'for_review', 'changes_requested', 'completed')
      or exists (select 1 from public.task_status_history h where h.task_id = t.id and h.to_status::text = 'in_progress')
    )
  ) and coalesce(public.can_see_task(p_root, p_actor), false);
$function$;

REVOKE ALL ON FUNCTION eflow_m7.node_visible(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION eflow_m7.node_visible(uuid, uuid, uuid) TO authenticated;

-- 2. Surgically align eflow_r7.snapshot and eflow_r7.m7_baseline_snapshot with node_visible
DO $migration$
DECLARE
  v_def text;
  v_next text;
BEGIN
  -- 2a. Patch eflow_r7.snapshot(uuid)
  v_def := pg_catalog.pg_get_functiondef('eflow_r7.snapshot(uuid)'::regprocedure);

  IF position('or v_proj.status = ''planning''' in v_def) = 0 THEN
    v_next := replace(
      v_def,
      E'  v_root_node_scope := (\n    v_task.deleted_at is null and (\n      v_root_lead = v_uid\n      or v_task.status::text in (''in_progress'', ''for_review'', ''changes_requested'', ''completed'')',
      E'  v_root_node_scope := (\n    v_task.deleted_at is null and (\n      v_root_lead = v_uid\n      or v_proj.status = ''planning''\n      or v_root_lead is null\n      or v_task.status::text in (''in_progress'', ''for_review'', ''changes_requested'', ''completed'')'
    );
    IF v_next = v_def THEN
      RAISE EXCEPTION 'Could not locate v_root_node_scope in eflow_r7.snapshot';
    END IF;
    v_def := v_next;
  END IF;

  IF position('s.source = ''ai_extracted''' in v_def) = 0 THEN
    v_next := replace(
      v_def,
      E'  else\n    select coalesce(array_agg(s.id), ''{}''::uuid[])\n      into v_all_node_ids\n    from public.subtasks s where s.task_id = p_root;\n  end if;',
      E'  else\n    select coalesce(array_agg(distinct u) filter (where s.source = ''ai_extracted''), ''{}''::uuid[]),\n           coalesce(array_agg(distinct s.id), ''{}''::uuid[])\n      into v_node_people, v_all_node_ids\n    from public.subtasks s\n    left join lateral unnest(\n      case when s.lead_id is not null then array[s.lead_id] else ''{}''::uuid[] end\n      || coalesce(s.assigned_to_ids, ''{}''::uuid[])\n    ) as u on true\n    where s.task_id = p_root;\n  end if;'
    );
    IF v_next = v_def THEN
      RAISE EXCEPTION 'Could not locate v_all_node_ids else branch in eflow_r7.snapshot';
    END IF;
    v_def := v_next;

    v_next := replace(
      v_def,
      E'  if v_root_node_scope and cardinality(v_all_node_ids) > 0 then\n    with recursive s_raw as materialized (\n      select s.id, s.task_id, s.parent_subtask_id, s.lead_id, s.title, s.assigned_to_ids,\n             s.sibling_order, s.due_date, s.is_standalone, s.status, s.percent_complete,\n             s.created_at, ''office''::text as kind, s.start_date, s.started_at,\n             s.priority, s.due_date_change_reason, s.dependency_ids, s.latest_submission_id\n      from public.subtasks s\n      where s.task_id = p_root\n    ),',
      E'  if cardinality(v_all_node_ids) > 0 and (\n    v_root_node_scope\n    or exists (select 1 from public.subtasks s where s.task_id = p_root and s.source = ''ai_extracted'')\n  ) then\n    with recursive s_raw as materialized (\n      select s.id, s.task_id, s.parent_subtask_id, s.lead_id, s.title, s.assigned_to_ids,\n             s.sibling_order, s.due_date, s.is_standalone, s.status, s.percent_complete,\n             s.created_at, ''office''::text as kind, s.start_date, s.started_at,\n             s.priority, s.due_date_change_reason, s.dependency_ids, s.latest_submission_id\n      from public.subtasks s\n      where s.task_id = p_root\n        and (v_root_node_scope or s.source = ''ai_extracted'')\n    ),'
    );
    IF v_next = v_def THEN
      RAISE EXCEPTION 'Could not locate s_raw block in eflow_r7.snapshot';
    END IF;
    v_def := v_next;
  END IF;

  EXECUTE v_def;

  -- 2b. Patch eflow_r7.m7_baseline_snapshot(uuid)
  v_def := pg_catalog.pg_get_functiondef('eflow_r7.m7_baseline_snapshot(uuid)'::regprocedure);

  IF position('or p.status = ''planning''' in v_def) = 0 THEN
    v_next := replace(
      v_def,
      E'    v_root_node_scope := coalesce(public.can_see_task(p_root, v_uid), false) and exists (\n      select 1 from public.tasks t\n      where t.id = p_root and t.deleted_at is null and (\n        coalesce(t.assigned_to, t.recommendation_lead_id) = v_uid\n        or t.status::text in (''in_progress'', ''for_review'', ''changes_requested'', ''completed'')',
      E'    v_root_node_scope := coalesce(public.can_see_task(p_root, v_uid), false) and exists (\n      select 1 from public.tasks t\n      left join public.projects p on p.id = t.linked_project_id\n      where t.id = p_root and t.deleted_at is null and (\n        coalesce(t.assigned_to, t.recommendation_lead_id) = v_uid\n        or p.status = ''planning''\n        or coalesce(t.assigned_to, t.recommendation_lead_id) is null\n        or t.status::text in (''in_progress'', ''for_review'', ''changes_requested'', ''completed'')'
    );
    IF v_next = v_def THEN
      RAISE EXCEPTION 'Could not locate v_root_node_scope in eflow_r7.m7_baseline_snapshot';
    END IF;
    v_def := v_next;
  END IF;

  IF position('s.source = ''ai_extracted''' in v_def) = 0 THEN
    v_next := replace(
      v_def,
      'where n.task_id = p_root and (v_kind <> ''office'' or v_root_node_scope);',
      'where n.task_id = p_root and (v_kind <> ''office'' or v_root_node_scope or exists (select 1 from public.subtasks s where s.id = n.id and s.source = ''ai_extracted''));'
    );
    IF v_next = v_def THEN
      RAISE EXCEPTION 'Could not locate v_node_people filter in eflow_r7.m7_baseline_snapshot';
    END IF;
    v_def := v_next;

    v_next := replace(
      v_def,
      'where v_kind <> ''office'' or v_root_node_scope;',
      'where v_kind <> ''office'' or v_root_node_scope or exists (select 1 from public.subtasks s where s.id = t.id and s.source = ''ai_extracted'');'
    );
    IF v_next = v_def THEN
      RAISE EXCEPTION 'Could not locate v_nodes filter in eflow_r7.m7_baseline_snapshot';
    END IF;
    v_def := v_next;
  END IF;

  EXECUTE v_def;
END $migration$;

REVOKE ALL ON FUNCTION eflow_r7.snapshot(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION eflow_r7.snapshot(uuid) TO authenticated;
REVOKE ALL ON FUNCTION eflow_r7.m7_baseline_snapshot(uuid) FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
