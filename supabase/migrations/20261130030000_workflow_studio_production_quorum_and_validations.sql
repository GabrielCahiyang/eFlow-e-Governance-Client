-- Production-grade Workflow Quorum (`all_in_scope`), Hardened Validations & Blueprint Rename RPC
-- Applied live to Supabase project ixnfphgjyelhckjwjkdv as:
--   workflow_studio_production_quorum_and_validations

CREATE OR REPLACE FUNCTION public.can_act_on_workflow_token(p_user_id uuid, p_token_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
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

  SELECT t.id, t.node_id, t.token_status, n.approval_policy,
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
    FROM public.wf_resolve_node_assignees(v_tok.node_id, v_tok.origin_office_id, v_tok.requester_id) a
    WHERE a.user_id = p_user_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.wf_advance_token(p_token_id uuid, p_action text, p_remarks text DEFAULT ''::text)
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
    IF v_node.approval_policy = 'all_in_scope' THEN
      SELECT GREATEST(1, count(DISTINCT a.user_id))::int
        INTO v_required_count
      FROM public.wf_resolve_node_assignees(v_node.id, v_inst.origin_office_id, v_inst.requester_id) a;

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
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_errors jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
  v_start_count int;
  v_start_id uuid;
  v_term_ok_count int;
  v_total_nodes int;
  v_visited_count int;
  v_has_cycle boolean := false;
  v_dup_edges int := 0;
  v_rec record;
  v_staff_count int;
BEGIN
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
      ELSIF v_rec.scope_resolution = 'specific_office' AND v_rec.specific_office_id IS NULL THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'missing_office',
          'nodeId', v_rec.id,
          'message', format('Choose a specific office for "%s".', v_rec.label)
        );
      ELSE
        SELECT count(*) INTO v_staff_count
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role <> 'admin'
          AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_rec.target_role_key
          AND (
            v_rec.scope_resolution <> 'specific_office'
            OR p.org_id = v_rec.specific_office_id
          );

        IF v_staff_count = 0 THEN
          v_warnings := v_warnings || jsonb_build_object(
            'code', 'unstaffed_role',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('No active staff currently match "%s" for "%s".', public.wf_role_label(v_rec.target_role_key), v_rec.label)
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

CREATE OR REPLACE FUNCTION public.wf_rename_blueprint(
  p_blueprint_id uuid,
  p_name text,
  p_description text DEFAULT ''::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_clean_name text := btrim(COALESCE(p_name, ''));
  v_clean_desc text := left(btrim(COALESCE(p_description, '')), 240);
  v_bp public.workflow_blueprints;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Administrators can rename approval flows.' USING ERRCODE = '42501';
  END IF;

  IF char_length(v_clean_name) < 2 OR char_length(v_clean_name) > 120 THEN
    RAISE EXCEPTION 'Flow name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = p_blueprint_id AND is_active IS TRUE FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval flow not found.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.workflow_blueprints
  SET name = v_clean_name,
      description = v_clean_desc,
      updated_at = now()
  WHERE id = p_blueprint_id;

  SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, before_data, after_data)
  VALUES (
    v_actor,
    COALESCE(v_actor_name, 'Admin'),
    'workflow_blueprint',
    p_blueprint_id::text,
    'update',
    v_clean_name,
    format('Updated approval flow details: "%s" → "%s"', v_bp.name, v_clean_name),
    jsonb_build_object('name', v_bp.name, 'description', v_bp.description),
    jsonb_build_object('name', v_clean_name, 'description', v_clean_desc)
  );

  RETURN jsonb_build_object(
    'id', v_bp.id,
    'name', v_clean_name,
    'description', v_clean_desc
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_rename_blueprint(uuid, text, text) TO authenticated;
