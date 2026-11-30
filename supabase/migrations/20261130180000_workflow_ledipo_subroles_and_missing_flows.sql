-- LEDIPO-native Approval Flows:
-- 1. First-class Project & Work Sub-Roles (project_lead, task_lead, subtask_lead, nearest_lead)
-- 2. Instance-aware dynamic assignee resolution with strict Separation of Duties & Admin block
-- 3. LEDIPO-only validation (no multi-office missing_office errors, no false unstaffed warnings on sub-roles)
-- 4. Seed missing real EflowWeb approval flows: Subtask Output Review, Project Opening Approval, Project Funding Approval

CREATE OR REPLACE FUNCTION public.wf_role_label(p_role_key text)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT COALESCE(
    (SELECT cr.label FROM public.custom_roles cr WHERE cr.key = p_role_key LIMIT 1),
    CASE p_role_key
      WHEN 'project_lead' THEN 'Project Lead'
      WHEN 'task_lead' THEN 'Task Lead'
      WHEN 'subtask_lead' THEN 'Subtask Lead'
      WHEN 'nearest_lead' THEN 'Nearest Work Lead'
      WHEN 'admin' THEN 'Admin'
      WHEN 'head' THEN 'Office Head'
      WHEN 'accounting_staff' THEN 'Accounting Staff'
      WHEN 'member' THEN 'Member'
      ELSE COALESCE(p_role_key, 'Unassigned')
    END
  );
$function$;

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
  v_subtask_id uuid := NULL;
  v_parent_subtask_id uuid := NULL;
  v_task_id uuid := NULL;
  v_project_id uuid := NULL;
  v_parent_subtask_lead_id uuid := NULL;
  v_subtask_lead_id uuid := NULL;
  v_task_lead_id uuid := NULL;
  v_project_lead_id uuid := NULL;
  v_candidate_id uuid := NULL;
  v_uuid_regex constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF auth.uid() IS NULL AND current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id;
  SELECT * INTO v_node FROM public.workflow_nodes WHERE id = p_node_id;

  IF v_inst.id IS NULL OR v_node.id IS NULL OR v_node.node_type <> 'role_step' THEN
    RETURN;
  END IF;

  IF v_node.target_role_key IS NULL OR v_node.target_role_key = 'admin' THEN
    RETURN;
  END IF;

  -- Dynamic Project & Work Sub-Roles
  IF v_node.target_role_key IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
    IF v_inst.entity_type = 'subtask_submission' AND COALESCE(v_inst.entity_id, '') ~ v_uuid_regex THEN
      v_subtask_id := v_inst.entity_id::uuid;
    ELSIF COALESCE(v_inst.context_snapshot->>'subtask_id', '') ~ v_uuid_regex THEN
      v_subtask_id := (v_inst.context_snapshot->>'subtask_id')::uuid;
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
      IF v_inst.entity_type = 'task_submission' AND COALESCE(v_inst.entity_id, '') ~ v_uuid_regex THEN
        v_task_id := v_inst.entity_id::uuid;
      ELSIF COALESCE(v_inst.context_snapshot->>'task_id', '') ~ v_uuid_regex THEN
        v_task_id := (v_inst.context_snapshot->>'task_id')::uuid;
      END IF;
    END IF;

    IF v_task_id IS NOT NULL THEN
      SELECT t.assigned_to, COALESCE(t.project_id, t.linked_project_id)
        INTO v_task_lead_id, v_project_id
      FROM public.tasks t
      WHERE t.id = v_task_id;
    END IF;

    v_project_id := COALESCE(
      v_inst.project_id,
      v_project_id,
      CASE
        WHEN v_inst.entity_type IN ('project_closeout', 'project_opening', 'project_funding')
             AND COALESCE(v_inst.entity_id, '') ~ v_uuid_regex
          THEN v_inst.entity_id::uuid
        WHEN COALESCE(v_inst.context_snapshot->>'project_id', '') ~ v_uuid_regex
          THEN (v_inst.context_snapshot->>'project_id')::uuid
        ELSE NULL
      END
    );

    IF v_project_id IS NOT NULL THEN
      SELECT pr.project_lead_id INTO v_project_lead_id
      FROM public.projects pr
      WHERE pr.id = v_project_id;
    END IF;

    IF v_node.target_role_key = 'project_lead' THEN
      v_candidate_id := v_project_lead_id;
    ELSIF v_node.target_role_key = 'task_lead' THEN
      v_candidate_id := v_task_lead_id;
    ELSIF v_node.target_role_key = 'subtask_lead' THEN
      v_candidate_id := COALESCE(
        CASE WHEN v_parent_subtask_lead_id IS NOT NULL AND v_parent_subtask_lead_id <> v_inst.requester_id THEN v_parent_subtask_lead_id ELSE NULL END,
        v_subtask_lead_id
      );
    ELSIF v_node.target_role_key = 'nearest_lead' THEN
      -- Climb: Parent Subtask Lead -> Subtask Lead -> Task Lead -> Project Lead -> Office Head
      SELECT c.cand_id INTO v_candidate_id
      FROM (
        VALUES
          (1, v_parent_subtask_lead_id),
          (2, v_subtask_lead_id),
          (3, v_task_lead_id),
          (4, v_project_lead_id)
      ) AS c(ord, cand_id)
      JOIN public.profiles p ON p.id = c.cand_id
      WHERE c.cand_id IS NOT NULL
        AND p.is_active IS TRUE
        AND p.role <> 'admin'
        AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
      ORDER BY c.ord ASC
      LIMIT 1;

      IF v_candidate_id IS NULL THEN
        RETURN QUERY
        SELECT
          p.id AS user_id,
          p.full_name,
          'nearest_lead'::text AS role_key
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role = 'head'
          AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
          AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id)
        ORDER BY p.full_name;
        RETURN;
      END IF;
    END IF;

    IF v_candidate_id IS NULL THEN
      RETURN;
    END IF;

    RETURN QUERY
    SELECT
      p.id AS user_id,
      p.full_name,
      v_node.target_role_key::text AS role_key
    FROM public.profiles p
    WHERE p.id = v_candidate_id
      AND p.is_active IS TRUE
      AND p.role <> 'admin'
      AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id);
    RETURN;
  END IF;

  -- LEDIPO Office Roles & Custom Roles
  RETURN QUERY
  SELECT
    p.id AS user_id,
    p.full_name,
    COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) AS role_key
  FROM public.profiles p
  WHERE p.is_active IS TRUE
    AND p.role <> 'admin'
    AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id)
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_node.target_role_key
    AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id)
  ORDER BY p.full_name;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_resolve_instance_node_assignees(uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_act_on_workflow_token(p_user_id uuid, p_token_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tok record;
BEGIN
  IF p_user_id IS NULL OR p_token_id IS NULL THEN
    RETURN false;
  END IF;

  IF public.is_admin(p_user_id) THEN
    RETURN false;
  END IF;

  SELECT t.id, t.instance_id, t.node_id, t.token_status, n.approval_policy,
         i.status AS instance_status, i.origin_office_id, i.requester_id
    INTO v_tok
  FROM public.workflow_active_tokens t
  JOIN public.workflow_instances i ON i.id = t.instance_id
  JOIN public.workflow_nodes n ON n.id = t.node_id
  WHERE t.id = p_token_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_tok.token_status <> 'pending' OR v_tok.instance_status <> 'in_progress' THEN
    RETURN false;
  END IF;

  IF v_tok.requester_id = p_user_id THEN
    RETURN false;
  END IF;

  IF v_tok.approval_policy = 'all_in_scope' AND EXISTS (
    SELECT 1
    FROM public.workflow_action_logs l
    WHERE l.token_id = p_token_id
      AND l.actor_user_id = p_user_id
      AND l.action = 'approve'
  ) THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.wf_resolve_instance_node_assignees(v_tok.instance_id, v_tok.node_id) a
    WHERE a.user_id = p_user_id
  );
END;
$function$;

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
  v_assignee record;
  v_token_id uuid;
  v_due timestamptz;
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
        AND l.action IN ('start', 'approve', 'system_advance');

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
      v_due := CASE WHEN v_node.sla_hours IS NOT NULL THEN now() + make_interval(hours => v_node.sla_hours) ELSE NULL END;
      INSERT INTO public.workflow_active_tokens (instance_id, node_id, token_status, due_at)
      VALUES (p_instance_id, v_node.id, 'pending', v_due)
      RETURNING id INTO v_token_id;

      FOR v_assignee IN
        SELECT * FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id)
      LOOP
        INSERT INTO public.notifications (
          user_id, type, title, message, actor_id, actor_name, org_id, project_id, entity_type
        )
        VALUES (
          v_assignee.user_id,
          'workflow_approval',
          format('Approval needed: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name)),
          format('%s is waiting for your decision at "%s".', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name), v_node.label),
          v_inst.requester_id,
          COALESCE((SELECT full_name FROM public.profiles WHERE id = v_inst.requester_id), 'Staff'),
          v_inst.origin_office_id,
          v_inst.project_id,
          'workflow_token'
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
      ELSIF v_matched_edge IS NULL AND public.wf_eval_condition(v_edge.condition_json, v_inst.context_snapshot) THEN
        v_matched_edge := v_edge;
      END IF;
    END LOOP;

    v_matched_edge := COALESCE(v_matched_edge, v_default_edge);
    IF v_matched_edge IS NOT NULL THEN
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
        p_instance_id,
        v_node.id,
        v_node.label,
        'system_advance',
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
      p_instance_id,
      v_node.id,
      v_node.label,
      'system_advance',
      CASE WHEN v_node.node_type = 'terminal_approved' THEN 'Approved' ELSE 'Rejected' END,
      jsonb_build_object('action_hook', v_node.action_hook, 'terminal', v_node.node_type)
    );

    INSERT INTO public.notifications (user_id, type, title, message, org_id, project_id, entity_type)
    VALUES (
      v_inst.requester_id,
      'workflow_completed',
      CASE WHEN v_node.node_type = 'terminal_approved'
        THEN format('Approved: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name))
        ELSE format('Not approved: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name))
      END,
      format('%s reached "%s".', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name), v_node.label),
      v_inst.origin_office_id,
      v_inst.project_id,
      'workflow_instance'
    );
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.wf_advance_token(
  p_token_id uuid,
  p_action text,
  p_remarks text DEFAULT ''::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_tok public.workflow_active_tokens;
  v_inst public.workflow_instances;
  v_node public.workflow_nodes;
  v_bp public.workflow_blueprints;
  v_role_key text;
  v_clean_remarks text := left(btrim(COALESCE(p_remarks, '')), 1000);
  v_edge record;
  v_target_node public.workflow_nodes;
  v_acted_count int := 0;
  v_required_count int := 1;
  v_recorded_count int := 0;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Sign in required.' USING ERRCODE = '42501';
  END IF;

  IF p_action NOT IN ('approve', 'return', 'reject') THEN
    RAISE EXCEPTION 'Unsupported decision action.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_tok FROM public.workflow_active_tokens WHERE id = p_token_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval stage not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = v_tok.instance_id FOR UPDATE;
  SELECT * INTO v_node FROM public.workflow_nodes WHERE id = v_tok.node_id;
  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = v_inst.blueprint_id;

  IF v_tok.token_status <> 'pending' OR v_inst.status <> 'in_progress' THEN
    RAISE EXCEPTION 'This approval stage has already been decided.' USING ERRCODE = '40001';
  END IF;

  IF NOT public.can_act_on_workflow_token(v_actor, p_token_id) THEN
    RAISE EXCEPTION 'You are not authorized to decide this stage (or you already approved / submitted it).' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'reject' AND v_clean_remarks = '' THEN
    RAISE EXCEPTION 'Enter a short reason before rejecting.' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'return' AND COALESCE(v_node.require_remarks_on_return, true) AND v_clean_remarks = '' THEN
    RAISE EXCEPTION 'Enter a short reason before returning for revision.' USING ERRCODE = '22023';
  END IF;

  v_role_key := public.user_effective_role_key(v_actor);
  PERFORM set_config('app.wf_internal_call', '1', true);

  IF p_action = 'approve' THEN
    IF v_node.approval_policy = 'all_in_scope'
       AND COALESCE(v_node.target_role_key, '') NOT IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
      SELECT GREATEST(1, count(DISTINCT a.user_id))::int
        INTO v_required_count
      FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id) a;

      SELECT count(DISTINCT l.actor_user_id)::int
        INTO v_recorded_count
      FROM public.workflow_action_logs l
      WHERE l.token_id = p_token_id
        AND l.action = 'approve'
        AND l.actor_user_id IS NOT NULL;

      IF (v_recorded_count + 1) < v_required_count THEN
        INSERT INTO public.workflow_action_logs (
          instance_id, token_id, node_id, actor_user_id,
          actor_role_key, actor_role_name_snapshot, node_label_snapshot,
          action, remarks, metadata_json
        )
        VALUES (
          v_inst.id, v_tok.id, v_node.id, v_actor,
          v_role_key, public.wf_role_label(v_role_key), v_node.label,
          'approve', v_clean_remarks,
          jsonb_build_object(
            'quorum_policy', 'all_in_scope',
            'approvals_recorded', v_recorded_count + 1,
            'approvals_required', v_required_count
          )
        );

        RETURN jsonb_build_object(
          'instance_id', v_inst.id,
          'status', v_inst.status,
          'action', p_action,
          'approvals_recorded', v_recorded_count + 1,
          'approvals_required', v_required_count
        );
      END IF;
    END IF;

    UPDATE public.workflow_active_tokens
    SET token_status = 'completed', completed_at = now()
    WHERE id = p_token_id;

    FOR v_edge IN
      SELECT * FROM public.workflow_edges
      WHERE version_id = v_inst.version_id
        AND source_node_id = v_node.id
        AND edge_type IN ('approve', 'default', 'conditional')
      ORDER BY priority ASC, id ASC
    LOOP
      IF v_edge.edge_type <> 'conditional' OR public.wf_eval_condition(v_edge.condition_json, v_inst.context_snapshot) THEN
        v_acted_count := v_acted_count + 1;
        INSERT INTO public.workflow_action_logs (
          instance_id, token_id, node_id, edge_taken_id, actor_user_id,
          actor_role_key, actor_role_name_snapshot, node_label_snapshot, action, remarks
        )
        VALUES (
          v_inst.id, v_tok.id, v_node.id, v_edge.id, v_actor,
          v_role_key, public.wf_role_label(v_role_key), v_node.label, 'approve', v_clean_remarks
        );
        PERFORM public.wf_enter_node_internal(v_inst.id, v_edge.target_node_id, 1);
      END IF;
    END LOOP;

    IF v_acted_count = 0 THEN
      RAISE EXCEPTION 'No forward transition is configured after "%".', v_node.label USING ERRCODE = '22023';
    END IF;

  ELSIF p_action = 'return' THEN
    UPDATE public.workflow_active_tokens
    SET token_status = 'completed', completed_at = now()
    WHERE id = p_token_id;

    SELECT * INTO v_edge
    FROM public.workflow_edges
    WHERE version_id = v_inst.version_id
      AND source_node_id = v_node.id
      AND edge_type = 'return_for_revision'
    ORDER BY priority ASC
    LIMIT 1;

    UPDATE public.workflow_active_tokens
    SET token_status = 'cancelled', completed_at = now()
    WHERE instance_id = v_inst.id AND token_status IN ('pending', 'waiting_join') AND id <> p_token_id;

    INSERT INTO public.workflow_action_logs (
      instance_id, token_id, node_id, edge_taken_id, actor_user_id,
      actor_role_key, actor_role_name_snapshot, node_label_snapshot, action, remarks
    )
    VALUES (
      v_inst.id, v_tok.id, v_node.id, v_edge.id, v_actor,
      v_role_key, public.wf_role_label(v_role_key), v_node.label, 'return', v_clean_remarks
    );

    IF v_edge.id IS NOT NULL THEN
      SELECT * INTO v_target_node FROM public.workflow_nodes WHERE id = v_edge.target_node_id;
    END IF;

    IF v_target_node.id IS NOT NULL AND v_target_node.node_type = 'role_step' THEN
      PERFORM public.wf_enter_node_internal(v_inst.id, v_target_node.id, 1);
    ELSE
      UPDATE public.workflow_instances
      SET status = 'returned', updated_at = now()
      WHERE id = v_inst.id;

      INSERT INTO public.notifications (user_id, type, title, message, actor_id, actor_name, org_id, project_id, reason, entity_type)
      VALUES (
        v_inst.requester_id,
        'workflow_returned',
        format('Changes requested: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name)),
        format('Returned at "%s": %s', v_node.label, v_clean_remarks),
        v_actor,
        COALESCE((SELECT full_name FROM public.profiles WHERE id = v_actor), 'Approver'),
        v_inst.origin_office_id,
        v_inst.project_id,
        v_clean_remarks,
        'workflow_instance'
      );
    END IF;

  ELSIF p_action = 'reject' THEN
    UPDATE public.workflow_active_tokens
    SET token_status = 'completed', completed_at = now()
    WHERE id = p_token_id;

    SELECT * INTO v_edge
    FROM public.workflow_edges
    WHERE version_id = v_inst.version_id
      AND source_node_id = v_node.id
      AND edge_type = 'reject'
    ORDER BY priority ASC
    LIMIT 1;

    UPDATE public.workflow_active_tokens
    SET token_status = 'cancelled', completed_at = now()
    WHERE instance_id = v_inst.id AND token_status IN ('pending', 'waiting_join') AND id <> p_token_id;

    INSERT INTO public.workflow_action_logs (
      instance_id, token_id, node_id, edge_taken_id, actor_user_id,
      actor_role_key, actor_role_name_snapshot, node_label_snapshot, action, remarks
    )
    VALUES (
      v_inst.id, v_tok.id, v_node.id, v_edge.id, v_actor,
      v_role_key, public.wf_role_label(v_role_key), v_node.label, 'reject', v_clean_remarks
    );

    UPDATE public.workflow_instances
    SET status = 'rejected', completed_at = now(), updated_at = now()
    WHERE id = v_inst.id;

    INSERT INTO public.notifications (user_id, type, title, message, actor_id, actor_name, org_id, project_id, reason, entity_type)
    VALUES (
      v_inst.requester_id,
      'workflow_rejected',
      format('Rejected: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name)),
      format('Rejected at "%s": %s', v_node.label, v_clean_remarks),
      v_actor,
      COALESCE((SELECT full_name FROM public.profiles WHERE id = v_actor), 'Approver'),
      v_inst.origin_office_id,
      v_inst.project_id,
      v_clean_remarks,
      'workflow_instance'
    );
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = v_inst.id;
  RETURN jsonb_build_object(
    'instance_id', v_inst.id,
    'status', v_inst.status,
    'action', p_action
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.wf_validate_version(p_version_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_errors jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
  v_entity_type text := '';
  v_start_count int;
  v_start_id uuid;
  v_term_ok_count int;
  v_total_nodes int;
  v_visited_count int;
  v_has_cycle boolean := false;
  v_dup_edges int := 0;
  v_rec record;
  v_staff_count int;
  v_is_subrole boolean;
BEGIN
  SELECT b.entity_type INTO v_entity_type
  FROM public.workflow_versions v
  JOIN public.workflow_blueprints b ON b.id = v.blueprint_id
  WHERE v.id = p_version_id;

  SELECT count(*) INTO v_total_nodes FROM public.workflow_nodes WHERE version_id = p_version_id;
  IF v_total_nodes = 0 THEN
    RETURN jsonb_build_object(
      'valid', false,
      'errors', jsonb_build_array(jsonb_build_object('code', 'empty', 'message', 'Add a Submission stage and at least one Final Approval stage.')),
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

  IF v_term_ok_count < 1 THEN
    v_errors := v_errors || jsonb_build_object('code', 'missing_approved', 'message', 'Add at least one Final Approval stage.');
  END IF;

  -- Duplicate (source, target, edge_type) transition guard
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

  -- Forward cycle detection across all non-return edges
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

  -- Reachability from Submission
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
    IF char_length(btrim(COALESCE(v_rec.label, ''))) < 2 THEN
      v_errors := v_errors || jsonb_build_object(
        'code', 'invalid_label',
        'nodeId', v_rec.id,
        'message', 'Every stage must have a name (2–80 characters).'
      );
    END IF;

    IF v_rec.sla_hours IS NOT NULL AND (v_rec.sla_hours < 1 OR v_rec.sla_hours > 2160) THEN
      v_errors := v_errors || jsonb_build_object(
        'code', 'invalid_sla',
        'nodeId', v_rec.id,
        'message', format('Target SLA on "%s" must be between 1 and 2,160 hours.', v_rec.label)
      );
    END IF;

    IF v_rec.node_type NOT IN ('terminal_approved', 'terminal_rejected') AND v_rec.forward_out = 0 THEN
      v_errors := v_errors || jsonb_build_object(
        'code', 'dead_end',
        'nodeId', v_rec.id,
        'message', format('"%s" needs a transition to a next stage.', v_rec.label)
      );
    END IF;

    IF v_rec.node_type = 'condition_gateway' THEN
      IF v_rec.cond_out = 0 THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'missing_conditional',
          'nodeId', v_rec.id,
          'message', format('Amount Check "%s" needs a matching rule transition.', v_rec.label)
        );
      END IF;
      IF v_rec.default_out = 0 THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'missing_default',
          'nodeId', v_rec.id,
          'message', format('Amount Check "%s" needs an "Otherwise (Default)" transition.', v_rec.label)
        );
      END IF;
      IF v_rec.cond_out > 0 AND v_rec.default_out > 0 AND v_rec.distinct_branch_targets < 2 THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'gateway_same_target',
          'nodeId', v_rec.id,
          'message', format('Amount Check "%s" routes both branches to the same stage.', v_rec.label)
        );
      END IF;
    END IF;

    IF v_rec.node_type = 'role_step' THEN
      v_is_subrole := COALESCE(v_rec.target_role_key, '') IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead');

      IF NULLIF(btrim(COALESCE(v_rec.target_role_key, '')), '') IS NULL THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'missing_role',
          'nodeId', v_rec.id,
          'message', format('Select an approver role for "%s".', v_rec.label)
        );
      ELSIF v_rec.target_role_key = 'admin' THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'admin_operational_block',
          'nodeId', v_rec.id,
          'message', format('"%s" cannot be assigned to Admin (Admin manages flows, not operational approvals).', v_rec.label)
        );
      ELSIF v_is_subrole THEN
        IF v_rec.target_role_key IN ('subtask_lead', 'task_lead')
           AND COALESCE(v_entity_type, '') IN ('petty_cash_request', 'office_petty_cash', 'project_funding', 'project_opening') THEN
          v_warnings := v_warnings || jsonb_build_object(
            'code', 'subrole_context_mismatch',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('"%s" uses %s, which applies to task/subtask work rather than office financial/project-opening requests.', v_rec.label, public.wf_role_label(v_rec.target_role_key))
          );
        END IF;
      ELSE
        SELECT count(*) INTO v_staff_count
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role <> 'admin'
          AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_rec.target_role_key;

        IF v_staff_count = 0 THEN
          v_warnings := v_warnings || jsonb_build_object(
            'code', 'unstaffed_role',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('No active LEDIPO staff currently match "%s" for "%s".', public.wf_role_label(v_rec.target_role_key), v_rec.label)
          );
        ELSIF v_rec.approval_policy = 'all_in_scope' AND v_staff_count > 5 THEN
          v_warnings := v_warnings || jsonb_build_object(
            'code', 'high_quorum_risk',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('"%s" requires unanimous approval from all %s eligible officers.', v_rec.label, v_staff_count)
          );
        END IF;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'valid', jsonb_array_length(v_errors) = 0,
    'errors', v_errors,
    'warnings', v_warnings
  );
END;
$function$;

-- Seed missing real LEDIPO approval workflows idempotently
DO $$
DECLARE
  v_bp_id uuid;
  v_ver_id uuid;
  v_n_start uuid;
  v_n_rev uuid;
  v_n_ok uuid;
  v_n_rej uuid;
BEGIN
  -- 1. Subtask Output Review
  IF NOT EXISTS (SELECT 1 FROM public.workflow_blueprints WHERE workflow_key = 'subtask_review_flow') THEN
    INSERT INTO public.workflow_blueprints (workflow_key, name, entity_type, description, is_active)
    VALUES (
      'subtask_review_flow',
      'Subtask Output Review',
      'subtask_submission',
      'Routes submitted subtask outputs to the nearest work lead (Subtask Lead → Task Lead → Project Lead → Office Head) for verification or revision.',
      true
    )
    RETURNING id INTO v_bp_id;

    INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, published_at)
    VALUES (v_bp_id, 1, 'published', 'TB', now())
    RETURNING id INTO v_ver_id;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, position_x, position_y)
    VALUES (v_ver_id, 'start_subtask', 'Subtask Submitted', 'start', 'same_office_as_requester', 180, 40)
    RETURNING id INTO v_n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_ver_id, 'nearest_lead_review', 'Nearest Work Lead Review', 'role_step', 'nearest_lead', 'same_office_as_requester', 'any_one', true, 24, 180, 220)
    RETURNING id INTO v_n_rev;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, action_hook, position_x, position_y)
    VALUES (v_ver_id, 'subtask_verified', 'Subtask Verified', 'terminal_approved', 'same_office_as_requester', 'approve_subtask_output', 180, 400)
    RETURNING id INTO v_n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_ver_id, v_n_start, v_n_rev, 'approve', 'Submit output', 10),
      (v_ver_id, v_n_rev, v_n_ok, 'approve', 'Approve subtask', 10),
      (v_ver_id, v_n_rev, v_n_start, 'return_for_revision', 'Send back', 20);
  END IF;

  -- 2. Project Opening Approval
  IF NOT EXISTS (SELECT 1 FROM public.workflow_blueprints WHERE workflow_key = 'project_opening_approval') THEN
    INSERT INTO public.workflow_blueprints (workflow_key, name, entity_type, description, is_active)
    VALUES (
      'project_opening_approval',
      'Project Opening Approval',
      'project_opening',
      'Routes non-head project proposals for Office Head approval before the project opens in LEDIPO.',
      true
    )
    RETURNING id INTO v_bp_id;

    INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, published_at)
    VALUES (v_bp_id, 1, 'published', 'TB', now())
    RETURNING id INTO v_ver_id;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, position_x, position_y)
    VALUES (v_ver_id, 'start_opening', 'Project Plan Submitted', 'start', 'same_office_as_requester', 180, 40)
    RETURNING id INTO v_n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_ver_id, 'head_opening_review', 'Office Head Approval', 'role_step', 'head', 'same_office_as_requester', 'any_one', true, 48, 180, 220)
    RETURNING id INTO v_n_rev;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, action_hook, position_x, position_y)
    VALUES (v_ver_id, 'project_opened', 'Project Opened', 'terminal_approved', 'same_office_as_requester', 'approve_project_opening', 60, 400)
    RETURNING id INTO v_n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, position_x, position_y)
    VALUES (v_ver_id, 'opening_rejected', 'Declined', 'terminal_rejected', 'same_office_as_requester', 360, 400)
    RETURNING id INTO v_n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_ver_id, v_n_start, v_n_rev, 'approve', 'Submit plan', 10),
      (v_ver_id, v_n_rev, v_n_ok, 'approve', 'Approve project', 10),
      (v_ver_id, v_n_rev, v_n_rej, 'reject', 'Decline', 20),
      (v_ver_id, v_n_rev, v_n_start, 'return_for_revision', 'Send back', 30);
  END IF;

  -- 3. Project Funding Approval (Independent Accounting Staff certification — zero Head self-approval)
  IF NOT EXISTS (SELECT 1 FROM public.workflow_blueprints WHERE workflow_key = 'project_funding_approval') THEN
    INSERT INTO public.workflow_blueprints (workflow_key, name, entity_type, description, is_active)
    VALUES (
      'project_funding_approval',
      'Project Funding Approval',
      'project_funding',
      'Independent Accounting Staff certification of project funding requests against available LEDIPO fiscal budget.',
      true
    )
    RETURNING id INTO v_bp_id;

    INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, published_at)
    VALUES (v_bp_id, 1, 'published', 'TB', now())
    RETURNING id INTO v_ver_id;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, position_x, position_y)
    VALUES (v_ver_id, 'start_funding', 'Funding Request Submitted', 'start', 'same_office_as_requester', 180, 40)
    RETURNING id INTO v_n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_ver_id, 'accounting_certify', 'Accounting Fund Certification', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', true, 24, 180, 220)
    RETURNING id INTO v_n_rev;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, action_hook, position_x, position_y)
    VALUES (v_ver_id, 'funding_certified', 'Funding Certified', 'terminal_approved', 'same_office_as_requester', 'certify_project_funding', 60, 400)
    RETURNING id INTO v_n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, position_x, position_y)
    VALUES (v_ver_id, 'funding_rejected', 'Rejected', 'terminal_rejected', 'same_office_as_requester', 360, 400)
    RETURNING id INTO v_n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_ver_id, v_n_start, v_n_rev, 'approve', 'Submit funding', 10),
      (v_ver_id, v_n_rev, v_n_ok, 'approve', 'Certify funds', 10),
      (v_ver_id, v_n_rev, v_n_rej, 'reject', 'Reject', 20),
      (v_ver_id, v_n_rev, v_n_start, 'return_for_revision', 'Send back', 30);
  END IF;
END $$;
