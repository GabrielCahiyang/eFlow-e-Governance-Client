-- ============================================================================
-- Command-Chain Auto SoD Escalation ("Office Head is the root to all")
-- ============================================================================
-- For any non-Head role_step with Auto escalation:
--   - task_submission / project_closeout -> Project Lead -> Office Head (root)
--   - subtask_submission / petty_cash_request -> Nearest Work Lead -> Office Head (root)
--   - project_opening / project_funding / office_petty_cash -> Next stage -> Office Head (root)
-- Also fixes dynamic sub-role stages (project_lead / task_lead / subtask_lead) so if
-- the requester IS the lead (or none is assigned), they escalate upward to Office Head
-- instead of deadlocking with 0 assignees.
-- Office Head (head) is the root authority: Auto does not apply above Head.

CREATE OR REPLACE FUNCTION public.wf_resolve_node_auto_escalation_target(
  p_version_id uuid,
  p_node_id uuid,
  p_primary_role text
)
RETURNS TABLE(target_node_id uuid, target_node_label text, target_role_key text, source text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_entity_type text := '';
  v_curr_id uuid := p_node_id;
  v_visited uuid[] := ARRAY[p_node_id];
  v_depth int := 0;
  v_edge record;
  v_next_node public.workflow_nodes;
  v_first_next_node public.workflow_nodes;
  v_has_first_next boolean := false;
BEGIN
  IF p_version_id IS NULL OR p_node_id IS NULL OR NULLIF(btrim(COALESCE(p_primary_role, '')), '') IS NULL THEN
    RETURN;
  END IF;

  -- Office Head is the root authority for all flows — no Auto escalation above root.
  IF p_primary_role = 'head' THEN
    RETURN;
  END IF;

  SELECT COALESCE(b.entity_type, '')
    INTO v_entity_type
  FROM public.workflow_versions v
  JOIN public.workflow_blueprints b ON b.id = v.blueprint_id
  WHERE v.id = p_version_id;

  -- Inspect the next downstream role_step in THIS flow (if any)
  WHILE v_depth < 8 LOOP
    v_depth := v_depth + 1;
    SELECT e.* INTO v_edge
    FROM public.workflow_edges e
    WHERE e.version_id = p_version_id
      AND e.source_node_id = v_curr_id
      AND e.edge_type NOT IN ('return_for_revision', 'reject')
    ORDER BY (e.edge_type = 'default') ASC, e.priority ASC, e.id ASC
    LIMIT 1;

    IF NOT FOUND OR v_edge.target_node_id = ANY(v_visited) THEN
      EXIT;
    END IF;

    v_visited := v_visited || v_edge.target_node_id;
    SELECT * INTO v_next_node FROM public.workflow_nodes WHERE id = v_edge.target_node_id;
    IF NOT FOUND THEN
      EXIT;
    END IF;

    IF v_next_node.node_type = 'role_step'
       AND NULLIF(btrim(COALESCE(v_next_node.target_role_key, '')), '') IS NOT NULL
       AND v_next_node.target_role_key <> 'admin'
       AND v_next_node.target_role_key <> p_primary_role THEN
      v_first_next_node := v_next_node;
      v_has_first_next := true;
      EXIT;
    END IF;

    IF v_next_node.node_type IN ('terminal_approved', 'terminal_rejected') THEN
      EXIT;
    END IF;

    v_curr_id := v_next_node.id;
  END LOOP;

  -- 1. Task & Project Closeout flows: Project Lead -> Office Head (root)
  IF v_entity_type IN ('task_submission', 'project_closeout') THEN
    IF v_has_first_next AND v_first_next_node.target_role_key = 'project_lead' THEN
      RETURN QUERY SELECT v_first_next_node.id, v_first_next_node.label, 'project_lead'::text, 'project_lead_then_head'::text;
    ELSE
      RETURN QUERY SELECT NULL::uuid, 'Project Lead → Office Head'::text, 'project_lead'::text, 'project_lead_then_head'::text;
    END IF;
    RETURN;
  END IF;

  -- 2. Subtask & Task Cash Request flows: Nearest Work Lead -> Office Head (root)
  IF v_entity_type IN ('subtask_submission', 'petty_cash_request') THEN
    IF v_has_first_next AND v_first_next_node.target_role_key = 'nearest_lead' THEN
      RETURN QUERY SELECT v_first_next_node.id, v_first_next_node.label, 'nearest_lead'::text, 'nearest_lead_then_head'::text;
    ELSE
      RETURN QUERY SELECT
        NULL::uuid,
        CASE WHEN v_entity_type = 'subtask_submission'
          THEN 'Nearest Lead → Office Head'::text
          ELSE 'Task/Project Lead → Office Head'::text
        END,
        'nearest_lead'::text,
        'nearest_lead_then_head'::text;
    END IF;
    RETURN;
  END IF;

  -- 3. Office/Project-level flows (Project Opening, Project Funding, Office Petty Cash):
  --    Next downstream stage if configured, otherwise root Office Head.
  IF v_has_first_next THEN
    RETURN QUERY SELECT v_first_next_node.id, v_first_next_node.label, v_first_next_node.target_role_key, 'next_stage'::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT NULL::uuid, 'Office Head'::text, 'head'::text, 'root_head'::text;
END;
$function$;

REVOKE ALL ON FUNCTION public.wf_resolve_node_auto_escalation_target(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wf_resolve_node_auto_escalation_target(uuid, uuid, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.wf_resolve_node_auto_escalation_target(uuid, uuid, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- Resolve instance node assignees:
-- - Dynamic sub-roles (subtask_lead, task_lead, project_lead, nearest_lead)
--   climb their lead chain and always fall back to root Office Head (head)
--   if the requester is the lead or no higher lead exists.
-- - Static non-Head roles with Auto / Manual SoD escalation resolve via the
--   command chain (Project Lead / Nearest Lead -> Office Head root) or
--   Admin's explicitly chosen Manual role.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_resolve_instance_node_assignees(
  p_instance_id uuid,
  p_node_id uuid
)
RETURNS TABLE(user_id uuid, full_name text, role_key text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_inst public.workflow_instances;
  v_node public.workflow_nodes;
  v_effective_target text;
  v_requester_role text;
  v_subtask_id uuid := NULL;
  v_parent_subtask_id uuid := NULL;
  v_task_id uuid := NULL;
  v_project_id uuid := NULL;
  v_parent_subtask_lead_id uuid := NULL;
  v_subtask_lead_id uuid := NULL;
  v_task_lead_id uuid := NULL;
  v_project_lead_id uuid := NULL;
  v_candidate_id uuid := NULL;
  v_candidate_role text := NULL;
  v_primary_count int := 0;
  v_esc_mode text := 'none';
  v_esc_role text := NULL;
BEGIN
  IF auth.uid() IS NULL AND current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id;
  SELECT * INTO v_node FROM public.workflow_nodes WHERE id = p_node_id;

  IF v_inst.id IS NULL OR v_node.id IS NULL OR v_node.node_type <> 'role_step' THEN
    RETURN;
  END IF;

  v_effective_target := v_node.target_role_key;
  IF v_node.scope_resolution = 'reporting_parent_role' AND v_inst.requester_id IS NOT NULL THEN
    v_requester_role := public.user_effective_role_key(v_inst.requester_id);
    SELECT rh.parent_role_key INTO v_effective_target
    FROM public.role_hierarchy rh
    WHERE rh.role_key = v_requester_role;
  END IF;

  IF v_effective_target IS NULL OR v_effective_target = 'admin' THEN
    RETURN;
  END IF;

  -- Dynamic work sub-roles (all climb their lead chain and terminate at root Office Head)
  IF v_effective_target IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
    IF v_inst.entity_type = 'subtask_submission' THEN
      v_subtask_id := public.wf_safe_uuid(v_inst.entity_id);
    ELSE
      v_subtask_id := public.wf_safe_uuid(v_inst.context_snapshot->>'subtask_id');
    END IF;

    IF v_subtask_id IS NOT NULL THEN
      SELECT s.lead_id, s.parent_subtask_id, s.task_id
        INTO v_subtask_lead_id, v_parent_subtask_id, v_task_id
      FROM public.subtasks s
      WHERE s.id = v_subtask_id;

      IF v_parent_subtask_id IS NOT NULL THEN
        SELECT ps.lead_id INTO v_parent_subtask_lead_id
        FROM public.subtasks ps
        WHERE ps.id = v_parent_subtask_id;
      END IF;
    END IF;

    IF v_task_id IS NULL THEN
      IF v_inst.entity_type = 'task_submission' THEN
        v_task_id := public.wf_safe_uuid(v_inst.entity_id);
      ELSE
        v_task_id := public.wf_safe_uuid(v_inst.context_snapshot->>'task_id');
      END IF;
    END IF;

    IF v_task_id IS NOT NULL THEN
      SELECT t.assigned_to, COALESCE(t.linked_project_id, public.wf_safe_uuid(t.project_id))
        INTO v_task_lead_id, v_project_id
      FROM public.tasks t
      WHERE t.id = v_task_id;
    END IF;

    v_project_id := COALESCE(
      v_inst.project_id,
      v_project_id,
      CASE
        WHEN v_inst.entity_type IN ('project_closeout', 'project_opening', 'project_funding')
          THEN public.wf_safe_uuid(v_inst.entity_id)
        ELSE NULL
      END,
      public.wf_safe_uuid(v_inst.context_snapshot->>'project_id')
    );

    IF v_project_id IS NOT NULL THEN
      SELECT pr.project_lead_id INTO v_project_lead_id
      FROM public.projects pr
      WHERE pr.id = v_project_id;
    END IF;

    IF v_effective_target = 'project_lead' THEN
      SELECT p.id, 'project_lead'::text INTO v_candidate_id, v_candidate_role
      FROM public.profiles p
      WHERE p.id = v_project_lead_id
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      LIMIT 1;
    ELSIF v_effective_target = 'task_lead' THEN
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (
        VALUES
          (1, v_task_lead_id, 'task_lead'::text),
          (2, v_project_lead_id, 'project_lead'::text)
      ) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      ORDER BY c.ord ASC
      LIMIT 1;
    ELSIF v_effective_target IN ('subtask_lead', 'nearest_lead') THEN
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (
        VALUES
          (1, v_parent_subtask_lead_id, 'subtask_lead'::text),
          (2, v_subtask_lead_id, 'subtask_lead'::text),
          (3, v_task_lead_id, 'task_lead'::text),
          (4, v_project_lead_id, 'project_lead'::text)
      ) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      ORDER BY c.ord ASC
      LIMIT 1;
    END IF;

    IF v_candidate_id IS NOT NULL THEN
      RETURN QUERY
      SELECT p.id AS user_id, p.full_name, COALESCE(v_candidate_role, v_effective_target)::text AS role_key
      FROM public.profiles p
      WHERE p.id = v_candidate_id;
      RETURN;
    END IF;

    -- Root authority fallback: Office Head
    RETURN QUERY
    SELECT p.id AS user_id, p.full_name, 'head'::text AS role_key
    FROM public.profiles p
    WHERE p.is_active IS TRUE
      AND p.role = 'head'
      AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id)
    ORDER BY p.full_name;
    RETURN;
  END IF;

  -- Primary static office role lookup (strict SoD: excludes requester)
  SELECT count(*) INTO v_primary_count
  FROM public.profiles p
  WHERE p.is_active IS TRUE
    AND p.role <> 'admin'
    AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_effective_target
    AND (
      v_node.scope_resolution = 'any_office_global'
      OR (v_node.scope_resolution = 'specific_office' AND p.org_id = v_node.specific_office_id)
      OR (v_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
          AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id))
    );

  IF v_primary_count > 0 THEN
    RETURN QUERY
    SELECT
      p.id AS user_id,
      p.full_name,
      COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role)::text AS role_key
    FROM public.profiles p
    WHERE p.is_active IS TRUE
      AND p.role <> 'admin'
      AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_effective_target
      AND (
        v_node.scope_resolution = 'any_office_global'
        OR (v_node.scope_resolution = 'specific_office' AND p.org_id = v_node.specific_office_id)
        OR (v_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
            AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id))
      )
    ORDER BY p.full_name;
    RETURN;
  END IF;

  -- Explicit SoD Escalation fallback (ONLY when primary role yields 0 eligible approvers)
  v_esc_mode := lower(btrim(COALESCE(v_node.config_json->>'sod_escalation_mode', 'none')));
  IF v_esc_mode = 'manual' THEN
    v_esc_role := NULLIF(btrim(COALESCE(v_node.config_json->>'sod_escalation_role_key', '')), '');
  ELSIF v_esc_mode = 'auto' THEN
    SELECT t.target_role_key INTO v_esc_role
    FROM public.wf_resolve_node_auto_escalation_target(v_node.version_id, v_node.id, v_effective_target) t
    LIMIT 1;
  ELSE
    RETURN;
  END IF;

  IF v_esc_role IS NULL OR v_esc_role = 'admin' OR v_esc_role = v_effective_target THEN
    RETURN;
  END IF;

  -- Dynamic lead escalation target (project_lead / task_lead / subtask_lead / nearest_lead -> Office Head root)
  IF v_esc_role IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
    IF v_inst.entity_type = 'subtask_submission' THEN
      v_subtask_id := public.wf_safe_uuid(v_inst.entity_id);
    ELSE
      v_subtask_id := public.wf_safe_uuid(v_inst.context_snapshot->>'subtask_id');
    END IF;
    IF v_subtask_id IS NOT NULL THEN
      SELECT s.lead_id, s.parent_subtask_id, s.task_id
        INTO v_subtask_lead_id, v_parent_subtask_id, v_task_id
      FROM public.subtasks s WHERE s.id = v_subtask_id;
      IF v_parent_subtask_id IS NOT NULL THEN
        SELECT ps.lead_id INTO v_parent_subtask_lead_id FROM public.subtasks ps WHERE ps.id = v_parent_subtask_id;
      END IF;
    END IF;
    IF v_task_id IS NULL THEN
      v_task_id := CASE WHEN v_inst.entity_type = 'task_submission'
        THEN public.wf_safe_uuid(v_inst.entity_id)
        ELSE public.wf_safe_uuid(v_inst.context_snapshot->>'task_id') END;
    END IF;
    IF v_task_id IS NOT NULL THEN
      SELECT t.assigned_to, COALESCE(t.linked_project_id, public.wf_safe_uuid(t.project_id))
        INTO v_task_lead_id, v_project_id
      FROM public.tasks t WHERE t.id = v_task_id;
    END IF;
    v_project_id := COALESCE(
      v_inst.project_id,
      v_project_id,
      CASE
        WHEN v_inst.entity_type IN ('project_closeout', 'project_opening', 'project_funding')
          THEN public.wf_safe_uuid(v_inst.entity_id)
        ELSE NULL
      END,
      public.wf_safe_uuid(v_inst.context_snapshot->>'project_id')
    );
    IF v_project_id IS NOT NULL THEN
      SELECT pr.project_lead_id INTO v_project_lead_id FROM public.projects pr WHERE pr.id = v_project_id;
    END IF;

    IF v_esc_role = 'project_lead' THEN
      SELECT p.id, 'project_lead'::text INTO v_candidate_id, v_candidate_role
      FROM public.profiles p
      WHERE p.id = v_project_lead_id
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      LIMIT 1;
    ELSIF v_esc_role = 'task_lead' THEN
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (VALUES (1, v_task_lead_id, 'task_lead'::text), (2, v_project_lead_id, 'project_lead'::text)) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL AND p.is_active IS TRUE AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      ORDER BY c.ord ASC LIMIT 1;
    ELSE
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (VALUES
        (1, v_parent_subtask_lead_id, 'subtask_lead'::text),
        (2, v_subtask_lead_id, 'subtask_lead'::text),
        (3, v_task_lead_id, 'task_lead'::text),
        (4, v_project_lead_id, 'project_lead'::text)
      ) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL AND p.is_active IS TRUE AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      ORDER BY c.ord ASC LIMIT 1;
    END IF;

    IF v_candidate_id IS NOT NULL THEN
      RETURN QUERY
      SELECT p.id AS user_id, p.full_name, COALESCE(v_candidate_role, v_esc_role)::text AS role_key
      FROM public.profiles p WHERE p.id = v_candidate_id;
      RETURN;
    END IF;

    -- Root authority fallback: Office Head
    RETURN QUERY
    SELECT p.id AS user_id, p.full_name, 'head'::text AS role_key
    FROM public.profiles p
    WHERE p.is_active IS TRUE AND p.role = 'head'
      AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id)
    ORDER BY p.full_name;
    RETURN;
  END IF;

  -- Static office role escalation target (with Office Head fallback if Auto next-stage yields 0)
  RETURN QUERY
  SELECT
    p.id AS user_id,
    p.full_name,
    COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role)::text AS role_key
  FROM public.profiles p
  WHERE p.is_active IS TRUE
    AND p.role <> 'admin'
    AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_esc_role
    AND (
      v_node.scope_resolution = 'any_office_global'
      OR (v_node.scope_resolution = 'specific_office' AND p.org_id = v_node.specific_office_id)
      OR (v_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
          AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id))
    )
  ORDER BY p.full_name;

  IF NOT FOUND AND v_esc_mode = 'auto' AND v_esc_role <> 'head' THEN
    RETURN QUERY
    SELECT p.id AS user_id, p.full_name, 'head'::text AS role_key
    FROM public.profiles p
    WHERE p.is_active IS TRUE AND p.role = 'head'
      AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id)
    ORDER BY p.full_name;
  END IF;
END;
$function$;

-- ----------------------------------------------------------------------------
-- Resolve published first assignees (for initial reviewer_id on submit)
-- Mirrors wf_resolve_instance_node_assignees exactly.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_resolve_published_first_assignees(
  p_workflow_key text,
  p_entity_type text,
  p_entity_id text,
  p_origin_office_id uuid DEFAULT NULL::uuid,
  p_project_id uuid DEFAULT NULL::uuid,
  p_requester_id uuid DEFAULT NULL::uuid,
  p_context jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE(user_id uuid, full_name text, role_key text, node_id uuid, node_label text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_ver_id uuid;
  v_curr_node public.workflow_nodes;
  v_next_edge public.workflow_edges;
  v_default_edge public.workflow_edges;
  v_edge record;
  v_depth int := 0;
  v_effective_target text;
  v_requester_role text;
  v_subtask_id uuid := NULL;
  v_parent_subtask_id uuid := NULL;
  v_task_id uuid := NULL;
  v_project_id uuid := p_project_id;
  v_parent_subtask_lead_id uuid := NULL;
  v_subtask_lead_id uuid := NULL;
  v_task_lead_id uuid := NULL;
  v_project_lead_id uuid := NULL;
  v_candidate_id uuid := NULL;
  v_candidate_role text := NULL;
  v_primary_count int := 0;
  v_esc_mode text := 'none';
  v_esc_role text := NULL;
  v_auto_node_id uuid := NULL;
  v_auto_node_label text := NULL;
  v_head_next_node public.workflow_nodes;
BEGIN
  SELECT v.id INTO v_ver_id
  FROM public.workflow_blueprints b
  JOIN public.workflow_versions v ON v.blueprint_id = b.id
  WHERE b.workflow_key = p_workflow_key
    AND b.is_active IS TRUE
    AND v.status = 'published'
  LIMIT 1;

  IF v_ver_id IS NULL THEN
    RETURN;
  END IF;

  SELECT * INTO v_curr_node
  FROM public.workflow_nodes
  WHERE version_id = v_ver_id AND node_type = 'start'
  LIMIT 1;

  IF v_curr_node.id IS NULL THEN
    RETURN;
  END IF;

  WHILE v_curr_node.id IS NOT NULL AND v_curr_node.node_type <> 'role_step' AND v_depth < 16 LOOP
    v_depth := v_depth + 1;
    v_next_edge := NULL;
    v_default_edge := NULL;

    IF v_curr_node.node_type = 'condition_gateway' THEN
      FOR v_edge IN
        SELECT * FROM public.workflow_edges
        WHERE version_id = v_ver_id AND source_node_id = v_curr_node.id AND edge_type <> 'return_for_revision'
        ORDER BY (edge_type = 'default') ASC, priority ASC, id ASC
      LOOP
        IF v_edge.edge_type = 'default' THEN
          v_default_edge := v_edge;
        ELSIF v_next_edge.id IS NULL AND public.wf_eval_condition(v_edge.condition_json, COALESCE(p_context, '{}'::jsonb)) THEN
          v_next_edge := v_edge;
        END IF;
      END LOOP;
      IF v_next_edge.id IS NULL THEN
        v_next_edge := v_default_edge;
      END IF;
    ELSE
      SELECT * INTO v_next_edge
      FROM public.workflow_edges
      WHERE version_id = v_ver_id
        AND source_node_id = v_curr_node.id
        AND edge_type NOT IN ('return_for_revision', 'reject')
      ORDER BY priority ASC, id ASC
      LIMIT 1;
    END IF;

    IF v_next_edge.id IS NULL THEN
      RETURN;
    END IF;

    SELECT * INTO v_curr_node FROM public.workflow_nodes WHERE id = v_next_edge.target_node_id;
  END LOOP;

  IF v_curr_node.id IS NULL OR v_curr_node.node_type <> 'role_step' THEN
    RETURN;
  END IF;

  v_effective_target := v_curr_node.target_role_key;
  IF v_curr_node.scope_resolution = 'reporting_parent_role' AND p_requester_id IS NOT NULL THEN
    v_requester_role := public.user_effective_role_key(p_requester_id);
    SELECT rh.parent_role_key INTO v_effective_target
    FROM public.role_hierarchy rh
    WHERE rh.role_key = v_requester_role;
  END IF;

  IF v_effective_target IS NULL OR v_effective_target = 'admin' THEN
    RETURN;
  END IF;

  IF v_effective_target IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
    IF p_entity_type = 'subtask_submission' THEN
      v_subtask_id := public.wf_safe_uuid(p_entity_id);
    ELSE
      v_subtask_id := public.wf_safe_uuid(p_context->>'subtask_id');
    END IF;

    IF v_subtask_id IS NOT NULL THEN
      SELECT s.lead_id, s.parent_subtask_id, s.task_id
        INTO v_subtask_lead_id, v_parent_subtask_id, v_task_id
      FROM public.subtasks s
      WHERE s.id = v_subtask_id;

      IF v_parent_subtask_id IS NOT NULL THEN
        SELECT ps.lead_id INTO v_parent_subtask_lead_id
        FROM public.subtasks ps
        WHERE ps.id = v_parent_subtask_id;
      END IF;
    END IF;

    IF v_task_id IS NULL THEN
      IF p_entity_type = 'task_submission' THEN
        v_task_id := public.wf_safe_uuid(p_entity_id);
      ELSE
        v_task_id := public.wf_safe_uuid(p_context->>'task_id');
      END IF;
    END IF;

    IF v_task_id IS NOT NULL THEN
      SELECT t.assigned_to, COALESCE(v_project_id, t.linked_project_id, public.wf_safe_uuid(t.project_id))
        INTO v_task_lead_id, v_project_id
      FROM public.tasks t
      WHERE t.id = v_task_id;
    END IF;

    v_project_id := COALESCE(
      v_project_id,
      CASE
        WHEN p_entity_type IN ('project_closeout', 'project_opening', 'project_funding')
          THEN public.wf_safe_uuid(p_entity_id)
        ELSE NULL
      END,
      public.wf_safe_uuid(p_context->>'project_id')
    );

    IF v_project_id IS NOT NULL THEN
      SELECT pr.project_lead_id INTO v_project_lead_id
      FROM public.projects pr
      WHERE pr.id = v_project_id;
    END IF;

    IF v_effective_target = 'project_lead' THEN
      SELECT p.id, 'project_lead'::text INTO v_candidate_id, v_candidate_role
      FROM public.profiles p
      WHERE p.id = v_project_lead_id
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      LIMIT 1;
    ELSIF v_effective_target = 'task_lead' THEN
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (
        VALUES
          (1, v_task_lead_id, 'task_lead'::text),
          (2, v_project_lead_id, 'project_lead'::text)
      ) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      ORDER BY c.ord ASC
      LIMIT 1;
    ELSIF v_effective_target IN ('subtask_lead', 'nearest_lead') THEN
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (
        VALUES
          (1, v_parent_subtask_lead_id, 'subtask_lead'::text),
          (2, v_subtask_lead_id, 'subtask_lead'::text),
          (3, v_task_lead_id, 'task_lead'::text),
          (4, v_project_lead_id, 'project_lead'::text)
      ) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      ORDER BY c.ord ASC
      LIMIT 1;
    END IF;

    IF v_candidate_id IS NOT NULL THEN
      RETURN QUERY
      SELECT p.id, p.full_name, COALESCE(v_candidate_role, v_effective_target)::text, v_curr_node.id, v_curr_node.label
      FROM public.profiles p
      WHERE p.id = v_candidate_id;
      RETURN;
    END IF;

    -- Root authority fallback: Office Head
    RETURN QUERY
    SELECT p.id, p.full_name, 'head'::text, v_curr_node.id, v_curr_node.label
    FROM public.profiles p
    WHERE p.is_active IS TRUE
      AND p.role = 'head'
      AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id)
    ORDER BY p.full_name;
    RETURN;
  END IF;

  -- Primary static role lookup
  SELECT count(*) INTO v_primary_count
  FROM public.profiles p
  WHERE p.is_active IS TRUE
    AND p.role <> 'admin'
    AND (p_requester_id IS NULL OR p.id <> p_requester_id)
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_effective_target
    AND (
      v_curr_node.scope_resolution = 'any_office_global'
      OR (v_curr_node.scope_resolution = 'specific_office' AND p.org_id = v_curr_node.specific_office_id)
      OR (v_curr_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
          AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id))
    );

  IF v_primary_count > 0 THEN
    RETURN QUERY
    SELECT
      p.id,
      p.full_name,
      COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role)::text,
      v_curr_node.id,
      v_curr_node.label
    FROM public.profiles p
    WHERE p.is_active IS TRUE
      AND p.role <> 'admin'
      AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_effective_target
      AND (
        v_curr_node.scope_resolution = 'any_office_global'
        OR (v_curr_node.scope_resolution = 'specific_office' AND p.org_id = v_curr_node.specific_office_id)
        OR (v_curr_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
            AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id))
      )
    ORDER BY p.full_name;
    RETURN;
  END IF;

  -- Explicit SoD Escalation fallback (Auto command chain or Manual selection)
  v_esc_mode := lower(btrim(COALESCE(v_curr_node.config_json->>'sod_escalation_mode', 'none')));
  IF v_esc_mode = 'manual' THEN
    v_esc_role := NULLIF(btrim(COALESCE(v_curr_node.config_json->>'sod_escalation_role_key', '')), '');
  ELSIF v_esc_mode = 'auto' THEN
    SELECT t.target_node_id, t.target_node_label, t.target_role_key
      INTO v_auto_node_id, v_auto_node_label, v_esc_role
    FROM public.wf_resolve_node_auto_escalation_target(v_ver_id, v_curr_node.id, v_effective_target) t
    LIMIT 1;
  ELSE
    RETURN;
  END IF;

  IF v_esc_role IS NULL OR v_esc_role = 'admin' OR v_esc_role = v_effective_target THEN
    RETURN;
  END IF;

  IF v_esc_role IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
    IF p_entity_type = 'subtask_submission' THEN
      v_subtask_id := public.wf_safe_uuid(p_entity_id);
    ELSE
      v_subtask_id := public.wf_safe_uuid(p_context->>'subtask_id');
    END IF;
    IF v_subtask_id IS NOT NULL THEN
      SELECT s.lead_id, s.parent_subtask_id, s.task_id
        INTO v_subtask_lead_id, v_parent_subtask_id, v_task_id
      FROM public.subtasks s WHERE s.id = v_subtask_id;
      IF v_parent_subtask_id IS NOT NULL THEN
        SELECT ps.lead_id INTO v_parent_subtask_lead_id FROM public.subtasks ps WHERE ps.id = v_parent_subtask_id;
      END IF;
    END IF;
    IF v_task_id IS NULL THEN
      v_task_id := CASE WHEN p_entity_type = 'task_submission'
        THEN public.wf_safe_uuid(p_entity_id)
        ELSE public.wf_safe_uuid(p_context->>'task_id') END;
    END IF;
    IF v_task_id IS NOT NULL THEN
      SELECT t.assigned_to, COALESCE(v_project_id, t.linked_project_id, public.wf_safe_uuid(t.project_id))
        INTO v_task_lead_id, v_project_id
      FROM public.tasks t WHERE t.id = v_task_id;
    END IF;
    v_project_id := COALESCE(
      v_project_id,
      CASE
        WHEN p_entity_type IN ('project_closeout', 'project_opening', 'project_funding')
          THEN public.wf_safe_uuid(p_entity_id)
        ELSE NULL
      END,
      public.wf_safe_uuid(p_context->>'project_id')
    );
    IF v_project_id IS NOT NULL THEN
      SELECT pr.project_lead_id INTO v_project_lead_id FROM public.projects pr WHERE pr.id = v_project_id;
    END IF;

    IF v_esc_role = 'project_lead' THEN
      SELECT p.id, 'project_lead'::text INTO v_candidate_id, v_candidate_role
      FROM public.profiles p
      WHERE p.id = v_project_lead_id AND p.is_active IS TRUE AND p.role <> 'admin'
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      LIMIT 1;
    ELSIF v_esc_role = 'task_lead' THEN
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (VALUES (1, v_task_lead_id, 'task_lead'::text), (2, v_project_lead_id, 'project_lead'::text)) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL AND p.is_active IS TRUE AND p.role <> 'admin'
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      ORDER BY c.ord ASC LIMIT 1;
    ELSE
      SELECT c.cand_id, c.cand_role INTO v_candidate_id, v_candidate_role
      FROM (VALUES
        (1, v_parent_subtask_lead_id, 'subtask_lead'::text),
        (2, v_subtask_lead_id, 'subtask_lead'::text),
        (3, v_task_lead_id, 'task_lead'::text),
        (4, v_project_lead_id, 'project_lead'::text)
      ) AS c(ord, cand_id, cand_role)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL AND p.is_active IS TRUE AND p.role <> 'admin'
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      ORDER BY c.ord ASC LIMIT 1;
    END IF;

    IF v_candidate_id IS NOT NULL THEN
      RETURN QUERY
      SELECT p.id, p.full_name, COALESCE(v_candidate_role, v_esc_role)::text,
        COALESCE(v_auto_node_id, v_curr_node.id),
        CASE WHEN v_auto_node_id IS NOT NULL THEN v_auto_node_label ELSE v_curr_node.label END
      FROM public.profiles p WHERE p.id = v_candidate_id;
      RETURN;
    END IF;

    -- Fell through lead chain to root Office Head: if immediate next stage IS Office Head, report its label!
    SELECT n.* INTO v_head_next_node
    FROM public.workflow_edges e
    JOIN public.workflow_nodes n ON n.id = e.target_node_id
    WHERE e.version_id = v_ver_id
      AND e.source_node_id = v_curr_node.id
      AND e.edge_type NOT IN ('return_for_revision', 'reject')
      AND n.node_type = 'role_step'
      AND n.target_role_key = 'head'
    ORDER BY (e.edge_type = 'default') ASC, e.priority ASC, e.id ASC
    LIMIT 1;

    RETURN QUERY
    SELECT p.id, p.full_name, 'head'::text, COALESCE(v_head_next_node.id, v_curr_node.id), COALESCE(v_head_next_node.label, v_curr_node.label)
    FROM public.profiles p
    WHERE p.is_active IS TRUE AND p.role = 'head'
      AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id)
    ORDER BY p.full_name;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    p.id,
    p.full_name,
    COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role)::text,
    COALESCE(v_auto_node_id, v_curr_node.id),
    CASE WHEN v_auto_node_id IS NOT NULL THEN v_auto_node_label ELSE v_curr_node.label END
  FROM public.profiles p
  WHERE p.is_active IS TRUE
    AND p.role <> 'admin'
    AND (p_requester_id IS NULL OR p.id <> p_requester_id)
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_esc_role
    AND (
      v_curr_node.scope_resolution = 'any_office_global'
      OR (v_curr_node.scope_resolution = 'specific_office' AND p.org_id = v_curr_node.specific_office_id)
      OR (v_curr_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
          AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id))
    )
  ORDER BY p.full_name;

  IF NOT FOUND AND v_esc_mode = 'auto' AND v_esc_role <> 'head' THEN
    RETURN QUERY
    SELECT p.id, p.full_name, 'head'::text, v_curr_node.id, v_curr_node.label
    FROM public.profiles p
    WHERE p.is_active IS TRUE AND p.role = 'head'
      AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id)
    ORDER BY p.full_name;
  END IF;
END;
$function$;

-- ----------------------------------------------------------------------------
-- Update wf_enter_node_internal:
-- When Auto resolves to 'head' (because requester IS Project Lead or no lead exists)
-- AND the immediate next approval stage in THIS flow is already an Office Head stage,
-- advance straight into that Office Head stage so label matches & Head approves once.
-- Also log the ACTUAL resolved role (e.g., Project Lead vs Office Head) cleanly.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_enter_node_internal(
  p_instance_id uuid,
  p_node_id uuid,
  p_depth integer DEFAULT 0
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_inst public.workflow_instances;
  v_node public.workflow_nodes;
  v_bp public.workflow_blueprints;
  v_edge record;
  v_matched_edge public.workflow_edges;
  v_default_edge public.workflow_edges;
  v_in_count int;
  v_done_in_count int;
  v_round_since timestamptz;
  v_assignee record;
  v_token_id uuid;
  v_due timestamptz;
  v_remarks text := COALESCE(current_setting('app.wf_last_remarks', true), '');
  v_via_return boolean := (COALESCE(current_setting('app.wf_entering_via_return', true), '') = '1');
  v_task_id uuid := NULL;
  v_work_node_id uuid := NULL;
  v_fin_id uuid := NULL;
  v_fin_type text := NULL;
  v_requester_name text := 'Staff';
  v_is_wired_domain boolean := false;
  v_is_subrole boolean := false;
  v_primary_count int := 0;
  v_assignee_count int := 0;
  v_resolved_esc_role text := NULL;
  v_esc_mode text := 'none';
  v_esc_role text := NULL;
  v_auto_target record;
  v_next_matching_node public.workflow_nodes;
  v_sod_escalated boolean := false;
  v_sod_note text := '';
  v_dup_actor record;
BEGIN
  IF current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Internal workflow function cannot be called directly.' USING ERRCODE = '42501';
  END IF;

  IF p_depth > 24 THEN
    RAISE EXCEPTION 'Workflow traversal exceeded maximum depth.' USING ERRCODE = '54001';
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id FOR UPDATE;
  SELECT * INTO v_node FROM public.workflow_nodes WHERE id = p_node_id;
  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = v_inst.blueprint_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_is_wired_domain := v_inst.entity_type IN (
    'subtask_submission', 'task_submission', 'project_opening',
    'project_funding', 'project_closeout', 'petty_cash_request', 'office_petty_cash'
  );

  SELECT COALESCE(max(l.acted_at), '-infinity'::timestamptz) INTO v_round_since
  FROM public.workflow_action_logs l
  WHERE l.instance_id = p_instance_id
    AND l.action IN ('start', 'resubmit', 'return');

  IF v_node.join_policy = 'all_incoming' AND v_node.node_type IN ('role_step', 'parallel_join', 'system_action', 'terminal_approved') THEN
    SELECT count(*) INTO v_in_count
    FROM public.workflow_edges
    WHERE version_id = v_inst.version_id
      AND target_node_id = v_node.id
      AND edge_type <> 'return_for_revision';

    IF v_in_count > 1 THEN
      SELECT count(DISTINCT l.node_id) INTO v_done_in_count
      FROM public.workflow_action_logs l
      JOIN public.workflow_edges e ON e.source_node_id = l.node_id AND e.target_node_id = v_node.id AND e.edge_type <> 'return_for_revision'
      WHERE l.instance_id = p_instance_id
        AND l.action IN ('start', 'approve', 'system_advance')
        AND l.acted_at >= v_round_since;

      IF v_done_in_count < v_in_count THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.workflow_active_tokens
          WHERE instance_id = p_instance_id AND node_id = v_node.id AND token_status = 'waiting_join'
        ) THEN
          INSERT INTO public.workflow_active_tokens (instance_id, node_id, token_status)
          VALUES (p_instance_id, v_node.id, 'waiting_join');
        END IF;
        RETURN;
      ELSE
        UPDATE public.workflow_active_tokens
        SET token_status = 'completed', completed_at = now()
        WHERE instance_id = p_instance_id AND node_id = v_node.id AND token_status = 'waiting_join';
      END IF;
    END IF;
  END IF;

  IF v_node.node_type = 'role_step' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.workflow_active_tokens
      WHERE instance_id = p_instance_id AND node_id = v_node.id AND token_status = 'pending'
    ) THEN
      v_is_subrole := COALESCE(v_node.target_role_key, '') IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead');
      v_esc_mode := lower(btrim(COALESCE(v_node.config_json->>'sod_escalation_mode', 'none')));

      -- Check whether primary static office role has 0 eligible approvers after SoD exclusion
      IF NOT v_is_subrole AND NULLIF(btrim(COALESCE(v_node.target_role_key, '')), '') IS NOT NULL THEN
        SELECT count(*) INTO v_primary_count
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role <> 'admin'
          AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
          AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_node.target_role_key
          AND (
            v_node.scope_resolution = 'any_office_global'
            OR (v_node.scope_resolution = 'specific_office' AND p.org_id = v_node.specific_office_id)
            OR (v_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
                AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id))
          );

        IF v_primary_count = 0 THEN
          IF v_esc_mode = 'auto' THEN
            SELECT * INTO v_auto_target
            FROM public.wf_resolve_node_auto_escalation_target(v_node.version_id, v_node.id, v_node.target_role_key)
            LIMIT 1;

            -- Determine the ACTUAL resolved escalation role (e.g. 'project_lead' vs fallback 'head')
            SELECT a.role_key INTO v_resolved_esc_role
            FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id) a
            LIMIT 1;

            -- If Auto resolved to a role matching the immediate next approval stage in THIS flow
            -- (e.g., requester IS Project Lead so Auto fell through to Office Head, and Stage 2 IS Office Head Review),
            -- advance cleanly into that next stage with zero double-approval.
            v_next_matching_node := NULL;
            IF v_auto_target.target_node_id IS NOT NULL AND v_resolved_esc_role IS NOT NULL THEN
              SELECT * INTO v_next_matching_node
              FROM public.workflow_nodes
              WHERE id = v_auto_target.target_node_id
                AND (target_role_key = v_resolved_esc_role OR target_role_key = v_auto_target.target_role_key);
            ELSIF v_resolved_esc_role IS NOT NULL THEN
              SELECT n.* INTO v_next_matching_node
              FROM public.workflow_edges e
              JOIN public.workflow_nodes n ON n.id = e.target_node_id
              WHERE e.version_id = v_inst.version_id
                AND e.source_node_id = v_node.id
                AND e.edge_type NOT IN ('return_for_revision', 'reject')
                AND n.node_type = 'role_step'
                AND n.target_role_key = v_resolved_esc_role
              ORDER BY (e.edge_type = 'default') ASC, e.priority ASC, e.id ASC
              LIMIT 1;
            END IF;

            IF v_next_matching_node.id IS NOT NULL THEN
              INSERT INTO public.workflow_action_logs (
                instance_id, node_id, node_label_snapshot, action, remarks, metadata_json
              )
              VALUES (
                p_instance_id, v_node.id, v_node.label, 'system_advance',
                format('Auto-escalated from "%s" to "%s" (separation of duties: requester cannot approve own submission).',
                  v_node.label, COALESCE(v_next_matching_node.label, public.wf_role_label(v_resolved_esc_role))),
                jsonb_build_object(
                  'sod_escalated', true,
                  'mode', 'auto',
                  'source', COALESCE(v_auto_target.source, 'command_chain'),
                  'from_role', v_node.target_role_key,
                  'to_role', v_resolved_esc_role,
                  'to_node_id', v_next_matching_node.id
                )
              );

              IF v_inst.entity_type = 'task_submission' AND public.wf_safe_uuid(v_inst.entity_id) IS NOT NULL THEN
                INSERT INTO public.task_activities (task_id, type, content, actor_id, actor_name)
                VALUES (
                  public.wf_safe_uuid(v_inst.entity_id),
                  'for_review',
                  format('Auto-escalated from %s to %s (separation of duties).',
                    v_node.label, COALESCE(v_next_matching_node.label, public.wf_role_label(v_resolved_esc_role))),
                  v_inst.requester_id,
                  'Approval Flow'
                );
              END IF;

              PERFORM public.wf_enter_node_internal(p_instance_id, v_next_matching_node.id, p_depth + 1);
              RETURN;
            ELSIF v_resolved_esc_role IS NOT NULL THEN
              v_sod_escalated := true;
              v_esc_role := v_resolved_esc_role;
              v_sod_note := format(' (auto-escalated from %s to %s for separation of duties)',
                public.wf_role_label(v_node.target_role_key),
                public.wf_role_label(v_esc_role));
            END IF;
          ELSIF v_esc_mode = 'manual' THEN
            v_esc_role := NULLIF(btrim(COALESCE(v_node.config_json->>'sod_escalation_role_key', '')), '');
            SELECT a.role_key INTO v_resolved_esc_role
            FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id) a
            LIMIT 1;
            IF v_esc_role IS NOT NULL AND v_esc_role <> 'admin' AND v_esc_role <> v_node.target_role_key THEN
              v_sod_escalated := true;
              v_esc_role := COALESCE(v_resolved_esc_role, v_esc_role);
              v_sod_note := format(' (escalated from %s to %s for separation of duties)',
                public.wf_role_label(v_node.target_role_key),
                public.wf_role_label(v_esc_role));
            END IF;
          END IF;
        END IF;
      END IF;

      -- Anti-double-approval guard: if a previous stage in THIS round was SoD-escalated and
      -- approved by an officer who is also an eligible approver for THIS any_one stage,
      -- auto-satisfy this redundant stage with a transparent audit log.
      IF p_depth > 0 AND NOT v_via_return AND v_node.approval_policy = 'any_one'
         AND EXISTS (
           SELECT 1 FROM public.workflow_action_logs l
           WHERE l.instance_id = p_instance_id
             AND l.acted_at >= v_round_since
             AND l.action = 'system_advance'
             AND COALESCE((l.metadata_json->>'sod_escalated')::boolean, false) IS TRUE
         ) THEN
        SELECT a.user_id, a.full_name INTO v_dup_actor
        FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id) a
        WHERE EXISTS (
          SELECT 1 FROM public.workflow_action_logs l
          WHERE l.instance_id = p_instance_id
            AND l.acted_at >= v_round_since
            AND l.action = 'approve'
            AND l.actor_user_id = a.user_id
        )
        LIMIT 1;

        IF v_dup_actor.user_id IS NOT NULL THEN
          INSERT INTO public.workflow_action_logs (
            instance_id, node_id, actor_user_id, node_label_snapshot, action, remarks, metadata_json
          )
          VALUES (
            p_instance_id, v_node.id, v_dup_actor.user_id, v_node.label, 'system_advance',
            format('Auto-satisfied "%s": %s already approved this submission via separation-of-duties escalation.',
              v_node.label, COALESCE(v_dup_actor.full_name, 'Approver')),
            jsonb_build_object('sod_deduped', true, 'actor_user_id', v_dup_actor.user_id)
          );

          FOR v_edge IN
            SELECT * FROM public.workflow_edges
            WHERE version_id = v_inst.version_id
              AND source_node_id = v_node.id
              AND edge_type IN ('approve', 'default', 'conditional')
            ORDER BY priority ASC, id ASC
          LOOP
            IF v_edge.edge_type <> 'conditional' OR public.wf_eval_condition(v_edge.condition_json, v_inst.context_snapshot) THEN
              PERFORM public.wf_enter_node_internal(p_instance_id, v_edge.target_node_id, p_depth + 1);
            END IF;
          END LOOP;
          RETURN;
        END IF;
      END IF;

      -- Runtime zero-assignee deadlock safety net
      SELECT count(*) INTO v_assignee_count
      FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id);

      IF v_assignee_count = 0 THEN
        RAISE EXCEPTION 'No independent approver is available for stage "%" (separation of duties prevents self-approval). Configure Auto or Manual escalation or assign another officer to this role.', v_node.label
          USING ERRCODE = '22023';
      END IF;

      IF v_sod_escalated THEN
        INSERT INTO public.workflow_action_logs (
          instance_id, node_id, node_label_snapshot, action, remarks, metadata_json
        )
        VALUES (
          p_instance_id, v_node.id, v_node.label, 'system_advance',
          format('%s "%s" from %s to %s (separation of duties: requester cannot approve own submission).',
            CASE WHEN v_esc_mode = 'auto' THEN 'Auto-escalated' ELSE 'Escalated' END,
            v_node.label, public.wf_role_label(v_node.target_role_key), public.wf_role_label(v_esc_role)),
          jsonb_build_object(
            'sod_escalated', true,
            'mode', v_esc_mode,
            'from_role', v_node.target_role_key,
            'to_role', v_esc_role
          )
        );

        IF v_inst.entity_type = 'task_submission' AND public.wf_safe_uuid(v_inst.entity_id) IS NOT NULL THEN
          INSERT INTO public.task_activities (task_id, type, content, actor_id, actor_name)
          VALUES (
            public.wf_safe_uuid(v_inst.entity_id),
            'for_review',
            format('%s from %s to %s (separation of duties).',
              CASE WHEN v_esc_mode = 'auto' THEN 'Auto-escalated' ELSE 'Escalated' END,
              public.wf_role_label(v_node.target_role_key),
              public.wf_role_label(v_esc_role)),
            v_inst.requester_id,
            'Approval Flow'
          );
        END IF;
      END IF;

      v_due := CASE WHEN v_node.sla_hours IS NOT NULL THEN now() + make_interval(hours => v_node.sla_hours) ELSE NULL END;
      INSERT INTO public.workflow_active_tokens (instance_id, node_id, token_status, due_at)
      VALUES (p_instance_id, v_node.id, 'pending', v_due)
      RETURNING id INTO v_token_id;

      IF p_depth > 0 THEN
        IF v_via_return THEN
          PERFORM set_config('app.wf_entering_via_return', '', true);
          PERFORM public.wf_execute_domain_transition(p_instance_id, 'stage_returned', auth.uid(), v_remarks);
        ELSIF EXISTS (
          SELECT 1 FROM public.workflow_action_logs
          WHERE instance_id = p_instance_id AND acted_at >= v_round_since AND action = 'approve'
        ) THEN
          PERFORM public.wf_execute_domain_transition(p_instance_id, 'stage_advanced', auth.uid(), v_remarks);
        END IF;
      END IF;

      IF v_inst.entity_type = 'subtask_submission' THEN
        v_work_node_id := public.wf_safe_uuid(v_inst.entity_id);
        v_task_id := public.wf_safe_uuid(v_inst.context_snapshot->>'task_id');
      ELSIF v_inst.entity_type = 'task_submission' THEN
        v_task_id := public.wf_safe_uuid(v_inst.entity_id);
      ELSIF v_inst.entity_type IN ('project_funding', 'petty_cash_request', 'office_petty_cash') THEN
        v_fin_id := public.wf_safe_uuid(v_inst.entity_id);
        v_fin_type := v_inst.entity_type;
        v_task_id := public.wf_safe_uuid(v_inst.context_snapshot->>'task_id');
      END IF;

      SELECT COALESCE(full_name, 'Staff') INTO v_requester_name
      FROM public.profiles WHERE id = v_inst.requester_id;

      FOR v_assignee IN
        SELECT * FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id)
      LOOP
        INSERT INTO public.notifications (
          user_id, type, title, message, actor_id, actor_name,
          org_id, project_id, task_id, work_node_id,
          financial_record_id, financial_record_type, entity_type
        )
        VALUES (
          v_assignee.user_id,
          'workflow_approval',
          format('Approval needed: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name)),
          format('%s submitted "%s" — waiting for your decision at "%s" (%s)%s.',
            v_requester_name,
            COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name),
            v_node.label,
            v_bp.name,
            v_sod_note
          ),
          v_inst.requester_id, v_requester_name,
          v_inst.origin_office_id, v_inst.project_id, v_task_id, v_work_node_id,
          v_fin_id, v_fin_type, 'workflow_token'
        );
      END LOOP;
    END IF;
    RETURN;
  END IF;

  IF v_node.node_type = 'condition_gateway' THEN
    v_matched_edge := NULL;
    v_default_edge := NULL;
    FOR v_edge IN
      SELECT * FROM public.workflow_edges
      WHERE version_id = v_inst.version_id AND source_node_id = v_node.id AND edge_type <> 'return_for_revision'
      ORDER BY (edge_type = 'default') ASC, priority ASC, id ASC
    LOOP
      IF v_edge.edge_type = 'default' THEN
        v_default_edge := v_edge;
      ELSIF v_matched_edge.id IS NULL AND public.wf_eval_condition(v_edge.condition_json, v_inst.context_snapshot) THEN
        v_matched_edge := v_edge;
      END IF;
    END LOOP;

    IF v_matched_edge.id IS NULL THEN
      v_matched_edge := v_default_edge;
    END IF;

    IF v_matched_edge.id IS NOT NULL THEN
      INSERT INTO public.workflow_action_logs (instance_id, node_id, edge_taken_id, node_label_snapshot, action, remarks)
      VALUES (p_instance_id, v_node.id, v_matched_edge.id, v_node.label, 'system_advance', COALESCE(NULLIF(v_matched_edge.label, ''), 'Rule matched'));
      PERFORM public.wf_enter_node_internal(p_instance_id, v_matched_edge.target_node_id, p_depth + 1);
    END IF;
    RETURN;
  END IF;

  IF v_node.node_type IN ('start', 'parallel_fork', 'parallel_join', 'system_action') THEN
    IF v_node.node_type <> 'start' THEN
      INSERT INTO public.workflow_action_logs (instance_id, node_id, node_label_snapshot, action, remarks, metadata_json)
      VALUES (
        p_instance_id, v_node.id, v_node.label, 'system_advance',
        COALESCE(v_node.action_hook, 'Continued'),
        jsonb_build_object('action_hook', v_node.action_hook)
      );
    END IF;

    FOR v_edge IN
      SELECT * FROM public.workflow_edges
      WHERE version_id = v_inst.version_id AND source_node_id = v_node.id AND edge_type <> 'return_for_revision'
      ORDER BY priority ASC, id ASC
    LOOP
      PERFORM public.wf_enter_node_internal(p_instance_id, v_edge.target_node_id, p_depth + 1);
    END LOOP;
    RETURN;
  END IF;

  IF v_node.node_type IN ('terminal_approved', 'terminal_rejected') THEN
    UPDATE public.workflow_active_tokens
    SET token_status = 'cancelled', completed_at = now()
    WHERE instance_id = p_instance_id AND token_status IN ('pending', 'waiting_join');

    UPDATE public.workflow_instances
    SET status = CASE WHEN v_node.node_type = 'terminal_approved' THEN 'completed' ELSE 'rejected' END,
        completed_at = now(),
        updated_at = now()
    WHERE id = p_instance_id;

    INSERT INTO public.workflow_action_logs (instance_id, node_id, node_label_snapshot, action, remarks, metadata_json)
    VALUES (
      p_instance_id, v_node.id, v_node.label, 'system_advance',
      CASE WHEN v_node.node_type = 'terminal_approved' THEN 'Approved' ELSE 'Rejected' END,
      jsonb_build_object('action_hook', v_node.action_hook, 'terminal', v_node.node_type)
    );

    PERFORM public.wf_execute_domain_transition(
      p_instance_id,
      CASE WHEN v_node.node_type = 'terminal_approved' THEN 'approved' ELSE 'rejected' END,
      auth.uid(),
      v_remarks
    );

    IF NOT v_is_wired_domain THEN
      INSERT INTO public.notifications (user_id, type, title, message, org_id, project_id, entity_type)
      VALUES (
        v_inst.requester_id,
        'workflow_completed',
        CASE WHEN v_node.node_type = 'terminal_approved'
          THEN format('Approved: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name))
          ELSE format('Not approved: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name))
        END,
        format('%s reached "%s".', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name), v_node.label),
        v_inst.origin_office_id, v_inst.project_id, 'workflow_instance'
      );
    END IF;
  END IF;
END;
$function$;

-- ----------------------------------------------------------------------------
-- Update wf_validate_version:
-- - Auto on any non-Head role_step works on BOTH 1-stage and multi-stage flows
--   (validates root Office Head exists, or resolved target role has officers).
-- - Auto on Office Head is disallowed (Office Head is the root authority).
-- - Manual supports project_lead / nearest_lead in addition to office roles.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_validate_version(p_version_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_errors jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
  v_blueprint_id uuid;
  v_published_ver_id uuid;
  v_entity_type text := '';
  v_allow_amount_check boolean := true;
  v_allow_rejection boolean := true;
  v_start_count int;
  v_start_id uuid;
  v_term_ok_count int;
  v_term_rej_count int;
  v_total_nodes int;
  v_visited_count int;
  v_has_cycle boolean := false;
  v_dup_edges int := 0;
  v_rec record;
  v_edge record;
  v_staff_count int;
  v_sole_user_id uuid;
  v_is_subrole boolean;
  v_lock jsonb;
  v_petty_cap numeric := 30000.00;
  v_has_finance_certifier boolean := false;
  v_edge_val numeric;
  v_edge_op text;
  v_trimmed_label text;
  v_role_label text;
  v_esc_mode text;
  v_esc_role text;
  v_esc_staff_count int;
  v_head_staff_count int;
  v_auto_target record;
BEGIN
  SELECT v.blueprint_id, COALESCE(b.entity_type, '')
    INTO v_blueprint_id, v_entity_type
  FROM public.workflow_versions v
  JOIN public.workflow_blueprints b ON b.id = v.blueprint_id
  WHERE v.id = p_version_id;

  v_allow_amount_check := v_entity_type NOT IN (
    'task_submission', 'subtask_submission', 'project_opening', 'project_closeout'
  );
  v_allow_rejection := v_entity_type NOT IN (
    'task_submission', 'subtask_submission', 'project_closeout'
  );

  PERFORM set_config('app.wf_internal_call', '1', true);
  v_lock := public.wf_budget_monetary_lock_status();
  v_petty_cap := COALESCE((v_lock->>'officePettyCashCap')::numeric, 30000.00);

  IF v_entity_type IN ('petty_cash_request', 'office_petty_cash', 'project_funding')
     AND COALESCE((v_lock->>'locked')::boolean, false) THEN
    SELECT v.id INTO v_published_ver_id
    FROM public.workflow_versions v
    WHERE v.blueprint_id = v_blueprint_id
      AND v.status = 'published'
    LIMIT 1;

    IF v_published_ver_id IS NOT NULL
       AND v_published_ver_id <> p_version_id
       AND public.wf_extract_monetary_signature(p_version_id) IS DISTINCT FROM public.wf_extract_monetary_signature(v_published_ver_id) THEN
      v_errors := v_errors || jsonb_build_object(
        'code', 'budget_monetary_lock',
        'message', format(
          'Money thresholds and Amount Check rules are locked while the FY %s Office Budget is locked. You can still edit approver roles, stages, and SLAs.',
          v_lock->>'fiscalYear'
        )
      );
    END IF;
  END IF;

  SELECT count(*) INTO v_total_nodes FROM public.workflow_nodes WHERE version_id = p_version_id;
  IF v_total_nodes = 0 THEN
    RETURN jsonb_build_object(
      'valid', false,
      'errors', jsonb_build_array(jsonb_build_object('code', 'empty', 'message', 'Add a Submission stage and a Final Approval stage.')),
      'warnings', '[]'::jsonb
    );
  END IF;

  SELECT count(*), min(id::text)::uuid INTO v_start_count, v_start_id
  FROM public.workflow_nodes WHERE version_id = p_version_id AND node_type = 'start';

  IF v_start_count <> 1 THEN
    v_errors := v_errors || jsonb_build_object('code', 'start_count', 'message', 'An approval flow must have exactly one Submission stage.');
  END IF;

  SELECT count(*) INTO v_term_ok_count
  FROM public.workflow_nodes WHERE version_id = p_version_id AND node_type = 'terminal_approved';

  IF v_term_ok_count <> 1 THEN
    v_errors := v_errors || jsonb_build_object(
      'code', CASE WHEN v_term_ok_count < 1 THEN 'missing_approved' ELSE 'duplicate_approved' END,
      'message', 'An approval flow must have exactly one Final Approval stage.'
    );
  END IF;

  SELECT count(*) INTO v_term_rej_count
  FROM public.workflow_nodes WHERE version_id = p_version_id AND node_type = 'terminal_rejected';

  IF NOT v_allow_rejection AND v_term_rej_count > 0 THEN
    v_errors := v_errors || jsonb_build_object(
      'code', 'disallowed_rejection',
      'message', 'Work reviews and closeouts use "Send back for revision" instead of permanent Rejection.'
    );
  ELSIF v_term_rej_count > 1 THEN
    v_errors := v_errors || jsonb_build_object(
      'code', 'duplicate_rejected',
      'message', 'An approval flow can have at most one Rejection stage.'
    );
  END IF;

  IF NOT v_allow_rejection AND EXISTS (
    SELECT 1 FROM public.workflow_edges WHERE version_id = p_version_id AND edge_type = 'reject'
  ) THEN
    v_errors := v_errors || jsonb_build_object(
      'code', 'disallowed_rejection',
      'message', 'Remove Reject transitions — this flow uses "Send back for revision" instead.'
    );
  END IF;

  SELECT count(*) INTO v_dup_edges
  FROM (
    SELECT source_node_id, target_node_id, edge_type
    FROM public.workflow_edges
    WHERE version_id = p_version_id
    GROUP BY source_node_id, target_node_id, edge_type
    HAVING count(*) > 1
  ) dup;

  IF v_dup_edges > 0 THEN
    v_errors := v_errors || jsonb_build_object('code', 'duplicate_transition', 'message', 'Remove duplicate transitions between the same stages.');
  END IF;

  WITH RECURSIVE forward_walk(node_id, path, has_cycle) AS (
    SELECT n.id, ARRAY[n.id], false
    FROM public.workflow_nodes n
    WHERE n.version_id = p_version_id
    UNION ALL
    SELECT e.target_node_id, fw.path || e.target_node_id, e.target_node_id = ANY(fw.path)
    FROM forward_walk fw
    JOIN public.workflow_edges e ON e.source_node_id = fw.node_id
    WHERE e.version_id = p_version_id
      AND e.edge_type <> 'return_for_revision'
      AND NOT fw.has_cycle
      AND array_length(fw.path, 1) <= 64
  )
  SELECT EXISTS (SELECT 1 FROM forward_walk WHERE has_cycle) INTO v_has_cycle;

  IF v_has_cycle THEN
    v_errors := v_errors || jsonb_build_object('code', 'cycle', 'message', 'Forward transitions form a loop. Use "Return for Revision" for revision paths.');
  END IF;

  IF v_start_id IS NOT NULL THEN
    WITH RECURSIVE reach(node_id) AS (
      SELECT v_start_id
      UNION
      SELECT e.target_node_id
      FROM reach r
      JOIN public.workflow_edges e ON e.source_node_id = r.node_id
      WHERE e.version_id = p_version_id
    )
    SELECT count(*) INTO v_visited_count FROM reach;

    IF v_visited_count < v_total_nodes THEN
      v_errors := v_errors || jsonb_build_object('code', 'unreachable', 'message', 'Every stage must be connected from Submission.');
    END IF;
  END IF;

  FOR v_rec IN
    SELECT n.*,
           (SELECT count(*) FROM public.workflow_edges e WHERE e.source_node_id = n.id AND e.edge_type <> 'return_for_revision') AS forward_out,
           (SELECT count(*) FROM public.workflow_edges e WHERE e.source_node_id = n.id AND e.edge_type = 'conditional') AS cond_out,
           (SELECT count(*) FROM public.workflow_edges e WHERE e.source_node_id = n.id AND e.edge_type = 'default') AS default_out,
           (SELECT count(DISTINCT e.target_node_id) FROM public.workflow_edges e WHERE e.source_node_id = n.id AND e.edge_type IN ('conditional', 'default')) AS distinct_branch_targets
    FROM public.workflow_nodes n
    WHERE n.version_id = p_version_id
  LOOP
    v_trimmed_label := btrim(COALESCE(v_rec.label, ''));
    IF char_length(v_trimmed_label) < 2 THEN
      v_errors := v_errors || jsonb_build_object('code', 'invalid_label', 'nodeId', v_rec.id, 'message', 'Every stage must have a name (2–80 characters).');
    END IF;

    IF v_rec.sla_hours IS NOT NULL AND (v_rec.sla_hours < 1 OR v_rec.sla_hours > 2160) THEN
      v_errors := v_errors || jsonb_build_object('code', 'invalid_sla', 'nodeId', v_rec.id, 'message', format('Target SLA on "%s" must be between 1 and 2,160 hours.', v_rec.label));
    END IF;

    IF v_rec.node_type NOT IN ('terminal_approved', 'terminal_rejected') AND v_rec.forward_out = 0 THEN
      v_errors := v_errors || jsonb_build_object('code', 'dead_end', 'nodeId', v_rec.id, 'message', format('"%s" needs a transition to a next stage.', v_rec.label));
    END IF;

    IF v_rec.node_type = 'condition_gateway' THEN
      IF NOT v_allow_amount_check THEN
        v_errors := v_errors || jsonb_build_object('code', 'disallowed_amount_check', 'nodeId', v_rec.id, 'message', format('Remove Amount Check "%s" — this flow does not have a ₱ request amount.', v_rec.label));
      ELSE
        IF v_rec.cond_out = 0 THEN
          v_errors := v_errors || jsonb_build_object('code', 'missing_conditional', 'nodeId', v_rec.id, 'message', format('Amount Check "%s" needs a matching rule transition.', v_rec.label));
        END IF;
        IF v_rec.default_out = 0 THEN
          v_errors := v_errors || jsonb_build_object('code', 'missing_default', 'nodeId', v_rec.id, 'message', format('Amount Check "%s" needs an "Otherwise (Default)" transition.', v_rec.label));
        END IF;
        IF v_rec.cond_out > 0 AND v_rec.default_out > 0 AND v_rec.distinct_branch_targets < 2 THEN
          v_errors := v_errors || jsonb_build_object('code', 'gateway_same_target', 'nodeId', v_rec.id, 'message', format('Amount Check "%s" routes both branches to the same stage.', v_rec.label));
        END IF;

        FOR v_edge IN
          SELECT * FROM public.workflow_edges e
          WHERE e.version_id = p_version_id AND e.source_node_id = v_rec.id AND e.edge_type = 'conditional'
        LOOP
          v_edge_op := COALESCE(v_edge.condition_json->>'op', '');
          IF v_edge.condition_json IS NULL OR v_edge_op NOT IN ('gt', 'gte', 'lt', 'lte')
             OR COALESCE(v_edge.condition_json->>'value', '') !~ '^[0-9]+(\.[0-9]+)?$' THEN
            v_errors := v_errors || jsonb_build_object('code', 'invalid_condition', 'nodeId', v_rec.id, 'message', format('Amount Check "%s" needs a valid ₱ threshold greater than zero.', v_rec.label));
          ELSE
            v_edge_val := round((v_edge.condition_json->>'value')::numeric, 2);
            IF v_edge_val <= 0 THEN
              v_errors := v_errors || jsonb_build_object('code', 'invalid_condition', 'nodeId', v_rec.id, 'message', format('Amount Check "%s" threshold must be greater than ₱0.00.', v_rec.label));
            ELSIF v_entity_type = 'office_petty_cash' AND v_edge_val > v_petty_cap THEN
              v_errors := v_errors || jsonb_build_object(
                'code', 'exceeds_petty_cash_cap',
                'nodeId', v_rec.id,
                'message', format('Amount Check "%s" (₱%s) exceeds the Office Petty Cash Revolving Fund Cap of ₱%s set in Office Budget.',
                  v_rec.label,
                  to_char(v_edge_val, 'FM999,999,990.00'),
                  to_char(v_petty_cap, 'FM999,999,990.00')
                )
              );
            END IF;
          END IF;
        END LOOP;
      END IF;
    END IF;

    IF v_rec.node_type = 'role_step' THEN
      v_is_subrole := COALESCE(v_rec.target_role_key, '') IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead');
      v_role_label := CASE WHEN NULLIF(btrim(COALESCE(v_rec.target_role_key, '')), '') IS NOT NULL
        THEN public.wf_role_label(v_rec.target_role_key) ELSE NULL END;

      IF v_trimmed_label ~* '^new approval stage$' OR v_trimmed_label ~* '\(copy\)\s*$' THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'placeholder_stage_name',
          'nodeId', v_rec.id,
          'message', format('Rename placeholder stage "%s" to a clear review step name%s.',
            v_rec.label,
            CASE WHEN v_role_label IS NOT NULL THEN format(' (e.g. "%s Review")', v_role_label) ELSE '' END)
        );
      ELSIF v_rec.target_role_key IS NOT NULL AND v_rec.target_role_key <> 'head'
            AND v_trimmed_label ~* '\yoffice\s+head\y|\yhead\s+(review|approval)\y' THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'role_label_mismatch',
          'nodeId', v_rec.id,
          'roleKey', v_rec.target_role_key,
          'message', format('"%s" is assigned to "%s" instead of Office Head — rename the stage (e.g. "%s Review") so notifications and audit logs match the actual approver.',
            v_rec.label, COALESCE(v_role_label, v_rec.target_role_key), COALESCE(v_role_label, v_rec.target_role_key))
        );
      ELSIF v_rec.target_role_key IS NOT NULL AND v_rec.target_role_key <> 'accounting_staff'
            AND v_trimmed_label ~* '\yaccounting\y' THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'role_label_mismatch',
          'nodeId', v_rec.id,
          'roleKey', v_rec.target_role_key,
          'message', format('"%s" is assigned to "%s" instead of Accounting Staff — rename the stage so notifications and audit logs match the actual approver.',
            v_rec.label, COALESCE(v_role_label, v_rec.target_role_key))
        );
      END IF;

      IF NULLIF(btrim(COALESCE(v_rec.target_role_key, '')), '') IS NULL THEN
        v_errors := v_errors || jsonb_build_object('code', 'missing_role', 'nodeId', v_rec.id, 'message', format('Select an approver role for "%s".', v_rec.label));
      ELSIF v_rec.target_role_key = 'admin' THEN
        v_errors := v_errors || jsonb_build_object('code', 'admin_operational_block', 'nodeId', v_rec.id, 'message', format('"%s" cannot be assigned to Admin (Admin manages flows, not operational approvals).', v_rec.label));
      ELSIF v_is_subrole THEN
        IF (v_rec.target_role_key = 'subtask_lead' AND v_entity_type <> 'subtask_submission')
           OR (v_rec.target_role_key IN ('task_lead', 'nearest_lead') AND v_entity_type NOT IN ('task_submission', 'subtask_submission', 'petty_cash_request'))
           OR (v_rec.target_role_key = 'project_lead' AND v_entity_type IN ('office_petty_cash', 'project_opening')) THEN
          v_errors := v_errors || jsonb_build_object(
            'code', 'subrole_context_mismatch',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('"%s" cannot use %s on this flow type. Pick an approver role that exists for this request.', v_rec.label, public.wf_role_label(v_rec.target_role_key))
          );
        END IF;
      ELSE
        IF v_entity_type = 'project_funding' AND (
          v_rec.target_role_key = 'accounting_staff'
          OR EXISTS (
            SELECT 1 FROM public.role_permissions rp
            WHERE rp.role = v_rec.target_role_key
              AND rp.allowed IS TRUE
              AND rp.permission IN ('accounting.release_cash', 'accounting.settle_liquidation', 'accounting.post_journal', 'navigation.accounting_overview')
          )
        ) THEN
          v_has_finance_certifier := true;
        END IF;

        SELECT count(*)::int, min(p.id::text)::uuid
          INTO v_staff_count, v_sole_user_id
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role <> 'admin'
          AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_rec.target_role_key;

        v_esc_mode := lower(btrim(COALESCE(v_rec.config_json->>'sod_escalation_mode', 'none')));
        v_esc_role := NULLIF(btrim(COALESCE(v_rec.config_json->>'sod_escalation_role_key', '')), '');

        IF v_staff_count = 0 THEN
          v_errors := v_errors || jsonb_build_object(
            'code', 'unstaffed_role',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('No active LEDIPO staff currently match "%s" for "%s". Assign at least one active officer before publishing.', public.wf_role_label(v_rec.target_role_key), v_rec.label)
          );
        ELSE
          IF v_esc_mode NOT IN ('none', 'auto', 'manual') THEN
            v_errors := v_errors || jsonb_build_object(
              'code', 'invalid_escalation_config',
              'nodeId', v_rec.id,
              'message', format('Invalid escalation mode on "%s". Choose None, Auto, or Manual.', v_rec.label)
            );
          ELSIF v_esc_mode = 'none' AND v_staff_count = 1 AND v_rec.target_role_key <> 'head' THEN
            v_errors := v_errors || jsonb_build_object(
              'code', 'single_approver_sod_risk',
              'nodeId', v_rec.id,
              'roleKey', v_rec.target_role_key,
              'message', format('Only 1 active LEDIPO officer matches "%s". Set Self-Submission Escalation to Auto or Manual, or assign a second officer to "%s".',
                v_rec.label, public.wf_role_label(v_rec.target_role_key))
            );
          ELSIF v_esc_mode = 'auto' THEN
            IF v_rec.target_role_key = 'head' THEN
              v_errors := v_errors || jsonb_build_object(
                'code', 'invalid_escalation_config',
                'nodeId', v_rec.id,
                'message', format('Office Head is the root authority for all flows and cannot use Auto escalation on "%s". Use None, or switch to Manual to delegate to a specific role.', v_rec.label)
              );
            ELSE
              SELECT * INTO v_auto_target
              FROM public.wf_resolve_node_auto_escalation_target(p_version_id, v_rec.id, v_rec.target_role_key)
              LIMIT 1;

              SELECT count(*)::int INTO v_head_staff_count
              FROM public.profiles p
              WHERE p.is_active IS TRUE
                AND p.role = 'head'
                AND (v_staff_count <> 1 OR p.id <> v_sole_user_id);

              IF v_auto_target.target_role_key IS NULL THEN
                v_errors := v_errors || jsonb_build_object(
                  'code', 'invalid_escalation_config',
                  'nodeId', v_rec.id,
                  'message', format('Auto escalation on "%s" could not resolve a fallback authority. Switch to Manual and pick who should approve.', v_rec.label)
                );
              ELSIF v_auto_target.target_role_key IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead', 'head') THEN
                IF v_head_staff_count = 0 THEN
                  v_errors := v_errors || jsonb_build_object(
                    'code', 'invalid_escalation_config',
                    'nodeId', v_rec.id,
                    'message', format('Auto escalation on "%s" needs an active Office Head as the root fallback, but no active Office Head was found.', v_rec.label)
                  );
                END IF;
              ELSE
                SELECT count(*)::int INTO v_esc_staff_count
                FROM public.profiles p
                WHERE p.is_active IS TRUE
                  AND p.role <> 'admin'
                  AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_auto_target.target_role_key
                  AND (v_staff_count <> 1 OR p.id <> v_sole_user_id);

                IF v_esc_staff_count = 0 AND v_head_staff_count = 0 THEN
                  v_errors := v_errors || jsonb_build_object(
                    'code', 'invalid_escalation_config',
                    'nodeId', v_rec.id,
                    'message', format('Auto escalation target "%s" for "%s" has no active independent LEDIPO officers.',
                      public.wf_role_label(v_auto_target.target_role_key), v_rec.label)
                  );
                END IF;
              END IF;
            END IF;
          ELSIF v_esc_mode = 'manual' THEN
            IF v_esc_role IS NULL THEN
              v_errors := v_errors || jsonb_build_object(
                'code', 'invalid_escalation_config',
                'nodeId', v_rec.id,
                'message', format('Select an escalation role for "%s" when Manual escalation is enabled.', v_rec.label)
              );
            ELSIF v_esc_role = 'admin' OR v_esc_role = v_rec.target_role_key THEN
              v_errors := v_errors || jsonb_build_object(
                'code', 'invalid_escalation_config',
                'nodeId', v_rec.id,
                'message', format('Manual escalation role on "%s" must be a different non-Admin operational role.', v_rec.label)
              );
            ELSIF v_esc_role IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
              SELECT count(*)::int INTO v_head_staff_count
              FROM public.profiles p
              WHERE p.is_active IS TRUE
                AND p.role = 'head'
                AND (v_staff_count <> 1 OR p.id <> v_sole_user_id);
              IF v_head_staff_count = 0 THEN
                v_errors := v_errors || jsonb_build_object(
                  'code', 'invalid_escalation_config',
                  'nodeId', v_rec.id,
                  'message', format('Selected escalation role "%s" on "%s" requires an active Office Head fallback.',
                    public.wf_role_label(v_esc_role), v_rec.label)
                );
              END IF;
            ELSE
              SELECT count(*)::int INTO v_esc_staff_count
              FROM public.profiles p
              WHERE p.is_active IS TRUE
                AND p.role <> 'admin'
                AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_esc_role
                AND (v_staff_count <> 1 OR p.id <> v_sole_user_id);

              IF v_esc_staff_count = 0 THEN
                v_errors := v_errors || jsonb_build_object(
                  'code', 'invalid_escalation_config',
                  'nodeId', v_rec.id,
                  'message', format('Selected escalation role "%s" on "%s" has no active independent LEDIPO officers.',
                    public.wf_role_label(v_esc_role), v_rec.label)
                );
              END IF;
            END IF;
          END IF;

          IF v_rec.approval_policy = 'all_in_scope' AND v_staff_count > 5 THEN
            v_warnings := v_warnings || jsonb_build_object(
              'code', 'high_quorum_risk',
              'nodeId', v_rec.id,
              'roleKey', v_rec.target_role_key,
              'message', format('"%s" requires unanimous approval from all %s eligible officers.', v_rec.label, v_staff_count)
            );
          END IF;
        END IF;
      END IF;
    END IF;
  END LOOP;

  IF v_entity_type = 'project_funding' AND NOT v_has_finance_certifier THEN
    v_errors := v_errors || jsonb_build_object(
      'code', 'project_funding_requires_accounting',
      'message', 'Project Funding Approval must include an Accounting Staff stage (or a dynamic role granted Accounting permissions) for independent fund certification.'
    );
  END IF;

  RETURN jsonb_build_object(
    'valid', jsonb_array_length(v_errors) = 0,
    'errors', v_errors,
    'warnings', v_warnings
  );
END;
$function$;
