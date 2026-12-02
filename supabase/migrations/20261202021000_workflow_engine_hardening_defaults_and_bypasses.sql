-- ============================================================================
-- Wave 1 / Migration 2: Approval Flow Defaults, Rule 6 Server Enforcement,
-- Zero-Bypass Guards, Trigger Collision Fixes & Zombie-Instance Cleanup
-- ============================================================================

-- 1. Protect all 7 built-in LEDIPO approval flows from archival/deletion
CREATE OR REPLACE FUNCTION public.wf_archive_blueprint(p_blueprint_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_bp record;
  v_open_count integer := 0;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Administrators can delete approval flows.'
      USING ERRCODE = '42501';
  END IF;

  SELECT id, workflow_key, name, is_active
    INTO v_bp
    FROM public.workflow_blueprints
   WHERE id = p_blueprint_id;

  IF NOT FOUND OR v_bp.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Approval flow not found or already deleted.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_bp.workflow_key IN (
    'cash_advance_approval',
    'office_petty_cash_flow',
    'project_funding_approval',
    'project_opening_approval',
    'task_review_flow',
    'subtask_review_flow',
    'project_closeout_seal'
  ) THEN
    RAISE EXCEPTION 'Built-in core approval flows cannot be deleted.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)
    INTO v_open_count
    FROM public.workflow_instances
   WHERE blueprint_id = p_blueprint_id
     AND status IN ('in_progress', 'returned');

  IF v_open_count > 0 THEN
    RAISE EXCEPTION 'This flow still has % active request(s) in progress. Finish or cancel them before deleting.', v_open_count
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.workflow_blueprints
     SET is_active = false,
         updated_at = now()
   WHERE id = p_blueprint_id;

  RETURN jsonb_build_object(
    'archived', true,
    'blueprint_id', v_bp.id,
    'workflow_key', v_bp.workflow_key,
    'name', v_bp.name
  );
END;
$$;

-- 2. Shared helper to cancel open workflow instances on entity cancel/expire (prevents zombie publish locks!)
CREATE OR REPLACE FUNCTION public.wf_cancel_entity_instances(
  p_entity_type text,
  p_entity_id text,
  p_reason text DEFAULT ''
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_inst record;
  v_count integer := 0;
  v_actor uuid := auth.uid();
  v_role_key text;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 1000);
BEGIN
  IF current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Internal workflow cancellation helper cannot be called directly.' USING ERRCODE = '42501';
  END IF;

  IF NULLIF(btrim(COALESCE(p_entity_type, '')), '') IS NULL
     OR NULLIF(btrim(COALESCE(p_entity_id, '')), '') IS NULL THEN
    RETURN 0;
  END IF;

  IF v_actor IS NOT NULL THEN
    v_role_key := public.user_effective_role_key(v_actor);
  END IF;

  FOR v_inst IN
    SELECT *
    FROM public.workflow_instances
    WHERE entity_type = p_entity_type
      AND entity_id = p_entity_id
      AND status IN ('in_progress', 'returned')
    FOR UPDATE
  LOOP
    UPDATE public.workflow_active_tokens
    SET token_status = 'cancelled',
        completed_at = now()
    WHERE instance_id = v_inst.id
      AND token_status IN ('pending', 'waiting_join');

    UPDATE public.workflow_instances
    SET status = 'cancelled',
        completed_at = now(),
        updated_at = now()
    WHERE id = v_inst.id;

    INSERT INTO public.workflow_action_logs (
      instance_id, actor_user_id, actor_role_key, actor_role_name_snapshot,
      node_label_snapshot, action, remarks
    )
    VALUES (
      v_inst.id,
      v_actor,
      v_role_key,
      COALESCE(public.wf_role_label(v_role_key), 'System'),
      'Cancelled',
      'cancel',
      COALESCE(NULLIF(v_clean_reason, ''), 'Request cancelled or expired')
    );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

-- (Explicit REVOKE FROM PUBLIC/anon/authenticated lives in 20261202023000_relax_petty_cash_cap_constraints_and_revoke_internal_privs.sql;
--  wf_cancel_entity_instances also enforces app.wf_internal_call = '1' directly.)

-- Wire wf_cancel_entity_instances into cancel_contextual_cash_request, cancel_project_funding_request, run_department_budget_maintenance
CREATE OR REPLACE FUNCTION public.cancel_contextual_cash_request(p_request_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  request public.petty_cash_requests;
BEGIN
  PERFORM eflow_r7.lock_impact((SELECT task_id FROM public.petty_cash_requests WHERE id = p_request_id));
  SELECT * INTO request FROM public.petty_cash_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cash request not found' USING ERRCODE = 'P0002'; END IF;
  IF request.requester_id <> caller AND NOT public.is_department_budget_approver(request.org_id, caller) THEN
    RAISE EXCEPTION 'Only the requester or a fiscal approver can cancel this request' USING ERRCODE = '42501';
  END IF;
  IF request.status IN ('partially_released', 'released', 'liquidation_submitted', 'pending_leader_liquidation_review', 'pending_department_settlement', 'changes_requested', 'overdue_liquidation', 'settled') THEN
    RAISE EXCEPTION 'Released cash must be liquidated rather than cancelled' USING ERRCODE = '22023';
  END IF;
  IF request.status IN ('rejected', 'cancelled', 'expired') THEN
    PERFORM set_config('app.wf_internal_call', '1', true);
    PERFORM public.wf_cancel_entity_instances('petty_cash_request', request.id::text, 'Already closed');
    PERFORM set_config('app.wf_internal_call', '', true);
    RETURN;
  END IF;
  IF NULLIF(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'A cancellation reason is required' USING ERRCODE = '22023'; END IF;

  UPDATE public.petty_cash_releases SET status = 'cancelled'
  WHERE request_id = request.id AND status = 'scheduled';

  UPDATE public.petty_cash_requests
  SET status = 'cancelled', approval_reason = btrim(p_reason), updated_at = now()
  WHERE id = request.id;

  PERFORM set_config('app.wf_internal_call', '1', true);
  PERFORM public.wf_cancel_entity_instances('petty_cash_request', request.id::text, btrim(p_reason));
  PERFORM set_config('app.wf_internal_call', '', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_project_funding_request(p_request uuid, p_reason text DEFAULT '')
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  r eflow_project.funding_requests;
  p public.projects;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO r FROM eflow_project.funding_requests WHERE id = p_request FOR UPDATE;
  IF r.id IS NULL THEN
    RAISE EXCEPTION 'Funding request not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO p FROM public.projects WHERE id = r.project_id FOR UPDATE;
  IF p.id IS NULL OR r.status NOT IN ('pending', 'pending_accounting') THEN
    RAISE EXCEPTION 'Only open funding requests can be cancelled' USING ERRCODE = '23514';
  END IF;

  IF auth.uid() <> r.actor_id AND NOT public.phase2_is_office_head(auth.uid(), p.org_id) THEN
    RAISE EXCEPTION 'Only the requester or Office Head may cancel this funding request' USING ERRCODE = '42501';
  END IF;

  UPDATE eflow_project.funding_requests
  SET status = 'cancelled'
  WHERE id = r.id;

  PERFORM set_config('app.wf_internal_call', '1', true);
  PERFORM public.wf_cancel_entity_instances('project_funding', r.id::text, COALESCE(NULLIF(btrim(p_reason), ''), 'Funding request withdrawn'));
  PERFORM set_config('app.wf_internal_call', '', true);

  INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
  VALUES (
    auth.uid(), 'project', p.id::text, 'project.funding_request_cancelled', p.org_id,
    jsonb_build_object('requestId', r.id, 'previousStatus', r.status),
    COALESCE(NULLIF(btrim(p_reason), ''), 'Funding request withdrawn')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.run_department_budget_maintenance()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  changed int := 0;
  expired_count int := 0;
  caller uuid := auth.uid();
  caller_profile public.profiles;
  v_exp record;
BEGIN
  IF caller IS NULL THEN
    IF current_setting('role', true) = 'service_role'
       OR (session_user IN ('postgres', 'supabase_admin') AND COALESCE(current_setting('role', true), 'none') NOT IN ('anon', 'authenticated')) THEN
      NULL;
    ELSE
      RAISE EXCEPTION 'Sign in before budget maintenance' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT * INTO caller_profile FROM public.profiles WHERE id = caller AND is_active FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Current work access required' USING ERRCODE = '42501'; END IF;
  END IF;

  FOR v_exp IN
    UPDATE public.petty_cash_requests request
    SET status = 'expired', updated_at = now()
    WHERE (caller IS NULL OR caller_profile.role = 'admin' OR request.org_id = caller_profile.org_id)
      AND request.status IN (
        'pending', 'pending_leader_review', 'leader_changes_requested',
        'pending_department_approval', 'department_changes_requested'
      )
      AND request.reservation_expires_at IS NOT NULL
      AND request.reservation_expires_at < now()
    RETURNING request.*
  LOOP
    PERFORM set_config('app.wf_internal_call', '1', true);
    PERFORM public.wf_cancel_entity_instances('petty_cash_request', v_exp.id::text, 'Cash-request reservation expired');
    PERFORM set_config('app.wf_internal_call', '', true);

    INSERT INTO public.notifications(user_id, type, title, message, task_id, financial_record_id, financial_record_type)
    VALUES (
      v_exp.requester_id, 'petty_cash_request_expired', 'Cash-request reservation expired',
      'The temporary reservation expired. Submit a new request if the purchase is still needed.',
      v_exp.task_id, v_exp.id, 'petty_cash_request'
    );
    expired_count := expired_count + 1;
  END LOOP;

  WITH overdue AS (
    UPDATE public.petty_cash_requests request
    SET status = 'overdue_liquidation', updated_at = now()
    WHERE (caller IS NULL OR caller_profile.role = 'admin' OR request.org_id = caller_profile.org_id)
      AND request.status IN ('released', 'changes_requested')
      AND request.liquidation_due_at < now()
    RETURNING request.*
  ), notified AS (
    INSERT INTO public.notifications(user_id, type, title, message, task_id, financial_record_id, financial_record_type)
    SELECT overdue.cash_recipient_id, 'petty_cash_liquidation_overdue', 'Cash liquidation is overdue',
      'Submit the required receipts and return any unused cash immediately.', overdue.task_id, overdue.id, 'petty_cash_request'
    FROM overdue RETURNING 1
  )
  SELECT count(*) INTO changed FROM notified;

  RETURN changed + expired_count;
END;
$$;

-- 3. Fix wf_resolve_instance_node_assignees & wf_resolve_published_first_assignees to honor scope_resolution
CREATE OR REPLACE FUNCTION public.wf_resolve_instance_node_assignees(p_instance_id uuid, p_node_id uuid)
RETURNS TABLE(user_id uuid, full_name text, role_key text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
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
      v_candidate_id := v_project_lead_id;
    ELSIF v_effective_target = 'task_lead' THEN
      v_candidate_id := v_task_lead_id;
    ELSIF v_effective_target = 'subtask_lead' THEN
      v_candidate_id := COALESCE(
        CASE WHEN v_parent_subtask_lead_id IS NOT NULL AND v_parent_subtask_lead_id IS DISTINCT FROM v_inst.requester_id THEN v_parent_subtask_lead_id ELSE NULL END,
        v_subtask_lead_id
      );
    ELSIF v_effective_target = 'nearest_lead' THEN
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
        SELECT p.id AS user_id, p.full_name, 'nearest_lead'::text AS role_key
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
    SELECT p.id AS user_id, p.full_name, v_effective_target::text AS role_key
    FROM public.profiles p
    WHERE p.id = v_candidate_id
      AND p.is_active IS TRUE
      AND p.role <> 'admin'
      AND (v_inst.requester_id IS NULL OR p.id <> v_inst.requester_id);
    RETURN;
  END IF;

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
END;
$$;

CREATE OR REPLACE FUNCTION public.wf_resolve_published_first_assignees(
  p_workflow_key text,
  p_entity_type text,
  p_entity_id text,
  p_origin_office_id uuid DEFAULT NULL,
  p_project_id uuid DEFAULT NULL,
  p_requester_id uuid DEFAULT NULL,
  p_context jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE(user_id uuid, full_name text, role_key text, node_id uuid, node_label text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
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
      v_candidate_id := v_project_lead_id;
    ELSIF v_effective_target = 'task_lead' THEN
      v_candidate_id := v_task_lead_id;
    ELSIF v_effective_target = 'subtask_lead' THEN
      v_candidate_id := COALESCE(
        CASE WHEN v_parent_subtask_lead_id IS NOT NULL AND v_parent_subtask_lead_id IS DISTINCT FROM p_requester_id THEN v_parent_subtask_lead_id ELSE NULL END,
        v_subtask_lead_id
      );
    ELSIF v_effective_target = 'nearest_lead' THEN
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
        AND (p_requester_id IS NULL OR p.id <> p_requester_id)
      ORDER BY c.ord ASC
      LIMIT 1;

      IF v_candidate_id IS NULL THEN
        RETURN QUERY
        SELECT p.id, p.full_name, 'nearest_lead'::text, v_curr_node.id, v_curr_node.label
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role = 'head'
          AND (p_requester_id IS NULL OR p.id <> p_requester_id)
          AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id)
        ORDER BY p.full_name;
        RETURN;
      END IF;
    END IF;

    IF v_candidate_id IS NULL THEN
      RETURN;
    END IF;

    RETURN QUERY
    SELECT p.id, p.full_name, v_effective_target::text, v_curr_node.id, v_curr_node.label
    FROM public.profiles p
    WHERE p.id = v_candidate_id
      AND p.is_active IS TRUE
      AND p.role <> 'admin'
      AND (p_requester_id IS NULL OR p.id <> p_requester_id);
    RETURN;
  END IF;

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
END;
$$;

-- 4. Fix wf_execute_domain_transition (stage_returned, accurate project_funding roles, clean rejected sync, dynamic accounting notifications)
CREATE OR REPLACE FUNCTION public.wf_execute_domain_transition(
  p_instance_id uuid,
  p_event text,
  p_actor_id uuid,
  p_remarks text DEFAULT ''
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_inst public.workflow_instances;
  v_entity_uuid uuid := NULL;
  v_next_assignee uuid := NULL;
  v_next_node_label text := NULL;
  v_actor_name text := 'Approver';
  v_clean_remarks text := btrim(COALESCE(p_remarks, ''));
  v_proposal_id uuid := NULL;
  v_req public.petty_cash_requests;
  v_alloc public.work_budget_allocations;
  v_budget public.department_fiscal_budgets;
  v_alloc_used numeric := 0;
  v_task_title text := '';
  v_pf eflow_project.funding_requests;
  v_proj public.projects;
  v_oc eflow_office_cash.requests;
  v_notify_id uuid;
  v_prev_sync text;
BEGIN
  IF current_setting('app.wf_syncing_domain', true) = '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_entity_uuid := public.wf_safe_uuid(v_inst.entity_id);
  IF v_entity_uuid IS NULL THEN
    RETURN;
  END IF;

  IF p_actor_id IS NOT NULL THEN
    SELECT COALESCE(full_name, 'Approver') INTO v_actor_name
    FROM public.profiles WHERE id = p_actor_id;
  END IF;

  v_prev_sync := COALESCE(current_setting('app.wf_syncing_domain', true), '');
  PERFORM set_config('app.wf_syncing_domain', '1', true);

  IF p_event IN ('stage_advanced', 'stage_returned') THEN
    SELECT a.user_id, a.node_label INTO v_next_assignee, v_next_node_label
    FROM public.wf_current_entity_assignees(v_inst.entity_type, v_inst.entity_id) a
    LIMIT 1;
  END IF;

  -- 1. SUBTASK OUTPUT REVIEW
  IF v_inst.entity_type = 'subtask_submission' THEN
    v_proposal_id := public.wf_safe_uuid(v_inst.context_snapshot->>'proposal_id');
    IF v_proposal_id IS NULL THEN
      SELECT wp.id INTO v_proposal_id
      FROM eflow_m7.work_proposals wp
      WHERE wp.node_id = v_entity_uuid AND wp.state = 'pending'
      ORDER BY wp.created_at DESC
      LIMIT 1;
    END IF;

    IF v_proposal_id IS NOT NULL THEN
      IF p_event IN ('stage_advanced', 'stage_returned') AND v_next_assignee IS NOT NULL THEN
        UPDATE eflow_m7.work_proposals
        SET reviewer_id = v_next_assignee
        WHERE id = v_proposal_id AND state = 'pending';
      ELSIF p_event = 'approved' THEN
        IF EXISTS (SELECT 1 FROM eflow_m7.work_proposals WHERE id = v_proposal_id AND state = 'pending') THEN
          PERFORM eflow_m7.decide_work(v_proposal_id, gen_random_uuid(), true, NULLIF(v_clean_remarks, ''));
        END IF;
      ELSIF p_event = 'returned' THEN
        IF EXISTS (SELECT 1 FROM eflow_m7.work_proposals WHERE id = v_proposal_id AND state = 'pending') THEN
          PERFORM eflow_m7.decide_work(
            v_proposal_id, gen_random_uuid(), false,
            COALESCE(NULLIF(v_clean_remarks, ''), 'Changes requested by reviewer.')
          );
        END IF;
      END IF;
    END IF;

  -- 2. TASK OUTPUT REVIEW
  ELSIF v_inst.entity_type = 'task_submission' THEN
    IF p_event IN ('stage_advanced', 'stage_returned') AND v_next_assignee IS NOT NULL THEN
      PERFORM set_config('eflow.allow_status_write', 'on', true);
      UPDATE public.tasks
      SET reviewer_id = v_next_assignee,
          last_activity_at = now()
      WHERE id = v_entity_uuid AND status = 'for_review';
      PERFORM set_config('eflow.allow_status_write', 'off', true);

      INSERT INTO public.task_activities (task_id, type, content, actor_id, actor_name)
      VALUES (
        v_entity_uuid,
        'for_review',
        CASE WHEN p_event = 'stage_returned'
          THEN format('Returned to %s for review%s', COALESCE(v_next_node_label, 'earlier stage'), CASE WHEN v_clean_remarks <> '' THEN ': ' || v_clean_remarks ELSE '.' END)
          ELSE format('Approved stage — forwarded to %s.', COALESCE(v_next_node_label, 'next approval stage'))
        END,
        p_actor_id,
        v_actor_name
      );
    ELSIF p_event = 'approved' THEN
      IF EXISTS (SELECT 1 FROM public.tasks WHERE id = v_entity_uuid AND status = 'for_review' AND deleted_at IS NULL) THEN
        PERFORM public.decide_task_review(v_entity_uuid, true, NULLIF(v_clean_remarks, ''), NULL);
      END IF;
    ELSIF p_event = 'returned' THEN
      IF EXISTS (SELECT 1 FROM public.tasks WHERE id = v_entity_uuid AND status = 'for_review' AND deleted_at IS NULL) THEN
        PERFORM public.decide_task_review(
          v_entity_uuid, false,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Changes requested by reviewer.'),
          NULL
        );
      END IF;
    END IF;

  -- 3. PROJECT OPENING APPROVAL
  ELSIF v_inst.entity_type = 'project_opening' THEN
    IF p_event = 'approved' THEN
      IF EXISTS (SELECT 1 FROM public.projects WHERE id = v_entity_uuid AND status = 'planning' AND project_approval_status = 'pending_head') THEN
        PERFORM public.decide_non_head_project_approval(v_entity_uuid, true, v_clean_remarks);
      END IF;
    ELSIF p_event IN ('returned', 'rejected') THEN
      IF EXISTS (SELECT 1 FROM public.projects WHERE id = v_entity_uuid AND status = 'planning' AND project_approval_status = 'pending_head') THEN
        PERFORM public.decide_non_head_project_approval(
          v_entity_uuid, false,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Returned for revision.')
        );
      END IF;
      UPDATE public.workflow_instances
      SET status = 'rejected', completed_at = COALESCE(completed_at, now()), updated_at = now()
      WHERE id = p_instance_id AND status = 'returned';
    END IF;

  -- 4. PROJECT FUNDING APPROVAL
  ELSIF v_inst.entity_type = 'project_funding' THEN
    SELECT * INTO v_pf FROM eflow_project.funding_requests WHERE id = v_entity_uuid FOR UPDATE;
    IF v_pf.id IS NOT NULL THEN
      SELECT * INTO v_proj FROM public.projects WHERE id = v_pf.project_id FOR UPDATE;

      IF p_event = 'stage_advanced' AND v_pf.status = 'pending' THEN
        UPDATE eflow_project.funding_requests
        SET status = 'pending_accounting',
            head_approved_by = CASE WHEN public.phase2_is_office_head(p_actor_id, v_proj.org_id) THEN p_actor_id ELSE head_approved_by END,
            head_approved_at = CASE WHEN public.phase2_is_office_head(p_actor_id, v_proj.org_id) THEN now() ELSE head_approved_at END,
            head_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Endorsed to next approval stage')
        WHERE id = v_pf.id;
        PERFORM eflow_project.sync_funding_approval_status(v_pf.project_id);
      ELSIF p_event = 'stage_returned' AND v_pf.status = 'pending_accounting' THEN
        UPDATE eflow_project.funding_requests
        SET status = 'pending'
        WHERE id = v_pf.id;
        PERFORM eflow_project.sync_funding_approval_status(v_pf.project_id);
      ELSIF p_event = 'approved' AND v_pf.status IN ('pending', 'pending_accounting') THEN
        IF v_pf.status = 'pending' THEN
          UPDATE eflow_project.funding_requests
          SET status = 'pending_accounting',
              head_approved_by = COALESCE(head_approved_by, v_pf.actor_id),
              head_approved_at = COALESCE(head_approved_at, now())
          WHERE id = v_pf.id;
        END IF;
        PERFORM eflow_project.certify_funding(v_pf.id, true, v_clean_remarks);
      ELSIF p_event IN ('returned', 'rejected') AND v_pf.status IN ('pending', 'pending_accounting') THEN
        UPDATE eflow_project.funding_requests
        SET status = 'rejected',
            accounting_decided_by = p_actor_id,
            accounting_decided_at = now(),
            accounting_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Declined via approval flow')
        WHERE id = v_pf.id;
        PERFORM eflow_project.sync_funding_approval_status(v_pf.project_id);

        -- Keep workflow instance closed so it never strands in 'returned' blocking publish
        UPDATE public.workflow_instances
        SET status = 'rejected', completed_at = COALESCE(completed_at, now()), updated_at = now()
        WHERE id = p_instance_id AND status = 'returned';

        FOR v_notify_id IN
          SELECT DISTINCT uid FROM unnest(ARRAY[v_pf.actor_id, v_proj.project_lead_id, v_proj.created_by]) uid
          WHERE uid IS NOT NULL AND uid IS DISTINCT FROM p_actor_id
        LOOP
          INSERT INTO public.notifications (
            user_id, type, title, message, project_id, org_id, actor_id, actor_name,
            reason, entity_type, financial_record_id, financial_record_type
          )
          VALUES (
            v_notify_id,
            'project_funding_decided',
            CASE WHEN p_event = 'returned' THEN 'Project funding returned for changes' ELSE 'Project funding declined' END,
            format('%s %s the funding request for "%s"%s',
              v_actor_name,
              CASE WHEN p_event = 'returned' THEN 'returned' ELSE 'declined' END,
              COALESCE(v_proj.title, 'project'),
              CASE WHEN v_clean_remarks <> '' THEN ': ' || v_clean_remarks ELSE '.' END
            ),
            v_proj.id, v_proj.org_id, p_actor_id, v_actor_name,
            NULLIF(v_clean_remarks, ''), 'project_funding', v_pf.id, 'project_funding'
          );
        END LOOP;
      END IF;
    END IF;

  -- 5. PROJECT CLOSEOUT & SEAL
  ELSIF v_inst.entity_type = 'project_closeout' THEN
    IF p_event = 'approved' THEN
      IF EXISTS (SELECT 1 FROM public.projects WHERE id = v_entity_uuid AND status = 'active') THEN
        PERFORM public.complete_project(v_entity_uuid, NULLIF(v_clean_remarks, ''));
      END IF;
    ELSIF p_event = 'returned' THEN
      IF EXISTS (SELECT 1 FROM public.projects WHERE id = v_entity_uuid AND status = 'active' AND completion_review_status = 'requested') THEN
        PERFORM public.return_project_completion_review(
          v_entity_uuid,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Changes requested before completion.')
        );
      END IF;
    END IF;

  -- 6. TASK CASH REQUEST (petty_cash_request)
  ELSIF v_inst.entity_type = 'petty_cash_request' THEN
    SELECT * INTO v_req FROM public.petty_cash_requests WHERE id = v_entity_uuid FOR UPDATE;
    IF v_req.id IS NOT NULL AND v_req.status IN ('pending_leader_review', 'pending_department_approval') THEN
      SELECT COALESCE(title, '') INTO v_task_title FROM public.tasks WHERE id = v_req.task_id;

      IF p_event = 'stage_advanced' THEN
        IF v_req.status = 'pending_leader_review' THEN
          UPDATE public.petty_cash_requests
          SET status = 'pending_department_approval',
              leader_decided_by = COALESCE(p_actor_id, leader_decided_by),
              leader_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), leader_decision_reason),
              leader_decided_at = now(),
              updated_at = now()
          WHERE id = v_req.id;
        END IF;
      ELSIF p_event = 'stage_returned' THEN
        UPDATE public.petty_cash_requests
        SET department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), department_decision_reason),
            updated_at = now()
        WHERE id = v_req.id;
      ELSIF p_event = 'approved' THEN
        SELECT * INTO v_budget FROM public.department_fiscal_budgets WHERE id = v_req.fiscal_budget_id AND status = 'locked' FOR UPDATE;
        SELECT * INTO v_alloc FROM public.work_budget_allocations WHERE id = v_req.allocation_id AND status = 'approved' FOR UPDATE;
        IF v_budget.id IS NULL THEN
          RAISE EXCEPTION 'The annual department budget is no longer open' USING ERRCODE = '22023';
        END IF;
        IF v_alloc.id IS NULL THEN
          RAISE EXCEPTION 'The work allocation is no longer available' USING ERRCODE = '22023';
        END IF;

        SELECT COALESCE(sum(CASE WHEN status = 'settled' THEN actual_spent ELSE approved_amount END), 0)
          INTO v_alloc_used
        FROM public.petty_cash_requests
        WHERE allocation_id = v_alloc.id AND id <> v_req.id
          AND status IN ('approved','scheduled_for_release','partially_released','released','liquidation_submitted','pending_leader_liquidation_review','pending_department_settlement','changes_requested','overdue_liquidation','settled');

        IF v_alloc_used + v_req.requested_amount > v_alloc.amount THEN
          RAISE EXCEPTION 'The work allocation is no longer sufficient' USING ERRCODE = '22023';
        END IF;

        UPDATE public.petty_cash_requests
        SET status = 'approved',
            approved_amount = requested_amount,
            approved_by = p_actor_id,
            approval_reason = NULLIF(v_clean_remarks, ''),
            department_decision_reason = NULLIF(v_clean_remarks, ''),
            decided_at = now(),
            updated_at = now()
        WHERE id = v_req.id;

        PERFORM public.schedule_petty_cash_releases(v_req.id, p_actor_id);
        INSERT INTO public.budget_ledger_entries(
          fiscal_budget_id, org_id, commitment_id, allocation_id, petty_cash_request_id,
          entry_type, amount, description, actor_id
        )
        VALUES (
          v_req.fiscal_budget_id, v_req.org_id, v_req.commitment_id, v_req.allocation_id, v_req.id,
          'petty_cash_reserved', v_req.requested_amount,
          'Task cash request approved via approval flow and scheduled for release', p_actor_id
        );

        IF v_req.requester_id IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_req.requester_id, 'petty_cash_decision', 'Task cash request approved and scheduled',
            'Your request was approved. Cash releases were scheduled for Accounting disbursement.',
            v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
          );
        END IF;

        INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        SELECT acc.id,
               'petty_cash_release_ready',
               'Cash release scheduled — disbursement ready',
               v_actor_name || ' approved ₱' || to_char(v_req.requested_amount, 'FM999,999,999,990.00') ||
                 CASE WHEN v_task_title <> '' THEN ' for "' || v_task_title || '"' ELSE '' END ||
                 '. Open Voucher & Cash Releases to process disbursement.',
               v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_req.id, 'petty_cash_request'
        FROM public.profiles acc
        WHERE acc.org_id = v_req.org_id
          AND acc.is_active = true
          AND public.is_department_accounting_staff(v_req.org_id, acc.id)
          AND public.has_permission(acc.id, 'accounting.release_cash')
          AND acc.id IS DISTINCT FROM v_req.requester_id
          AND acc.id IS DISTINCT FROM v_req.cash_recipient_id;

      ELSIF p_event = 'returned' THEN
        UPDATE public.petty_cash_requests
        SET status = 'department_changes_requested',
            department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Returned for revision'),
            updated_at = now()
        WHERE id = v_req.id;

        IF v_req.requester_id IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_req.requester_id, 'petty_cash_changes', 'Task cash request needs changes',
            format('%s returned your cash request for correction: %s', v_actor_name, COALESCE(NULLIF(v_clean_remarks, ''), 'Review remarks.')),
            v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
          );
        END IF;

      ELSIF p_event = 'rejected' THEN
        UPDATE public.petty_cash_requests
        SET status = 'rejected',
            approved_by = p_actor_id,
            department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Declined'),
            decided_at = now(),
            updated_at = now()
        WHERE id = v_req.id;

        IF v_req.requester_id IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_req.requester_id, 'petty_cash_decision', 'Task cash request declined',
            format('%s declined your cash request: %s', v_actor_name, COALESCE(NULLIF(v_clean_remarks, ''), 'No reason provided.')),
            v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
          );
        END IF;
      END IF;
    END IF;

  -- 7. OFFICE PETTY CASH
  ELSIF v_inst.entity_type = 'office_petty_cash' THEN
    SELECT * INTO v_oc FROM eflow_office_cash.requests WHERE id = v_entity_uuid FOR UPDATE;
    IF v_oc.id IS NOT NULL AND v_oc.status = 'pending' THEN
      IF p_event = 'approved' THEN
        UPDATE eflow_office_cash.requests
        SET status = 'approved', updated_at = now()
        WHERE id = v_oc.id;

        INSERT INTO eflow_office_cash.events(office, request, actor, action, amount, reference, occurred_on, details)
        VALUES (
          v_oc.office, v_oc.id, p_actor_id, 'approve', v_oc.amount,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Approved via approval flow'),
          (now() AT TIME ZONE 'Asia/Manila')::date,
          jsonb_build_object('source', 'workflow_engine', 'instanceId', v_inst.id)
        );

        IF v_oc.requester IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
          VALUES (
            v_oc.requester, 'petty_cash_decision', 'Office petty cash approved',
            format('%s approved your ₱%s Office Petty Cash request for "%s". Waiting for Accounting release.', v_actor_name, to_char(v_oc.amount, 'FM999,999,990.00'), v_oc.purpose),
            v_oc.office, p_actor_id, v_actor_name, v_oc.id, 'office_petty_cash'
          );
        END IF;

        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        SELECT acc.id,
               'petty_cash_release_ready',
               'Office petty cash approved — ready to release',
               format('%s approved ₱%s for "%s". Open Office Petty Cash to release cash.', v_actor_name, to_char(v_oc.amount, 'FM999,999,990.00'), v_oc.purpose),
               v_oc.office, p_actor_id, v_actor_name, v_oc.id, 'office_petty_cash'
        FROM public.profiles acc
        WHERE acc.org_id = v_oc.office
          AND acc.is_active = true
          AND public.is_department_accounting_staff(v_oc.office, acc.id)
          AND public.has_permission(acc.id, 'accounting.release_cash')
          AND acc.id IS DISTINCT FROM v_oc.requester;

      ELSIF p_event IN ('returned', 'rejected') THEN
        UPDATE eflow_office_cash.requests
        SET status = 'rejected', updated_at = now()
        WHERE id = v_oc.id;

        -- Close workflow instance cleanly so 'returned' never strands blocking publish
        UPDATE public.workflow_instances
        SET status = 'rejected', completed_at = COALESCE(completed_at, now()), updated_at = now()
        WHERE id = p_instance_id AND status = 'returned';

        INSERT INTO eflow_office_cash.events(office, request, actor, action, amount, reference, occurred_on, details)
        VALUES (
          v_oc.office, v_oc.id, p_actor_id, 'reject', v_oc.amount,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Declined via approval flow'),
          (now() AT TIME ZONE 'Asia/Manila')::date,
          jsonb_build_object('source', 'workflow_engine', 'instanceId', v_inst.id)
        );

        IF v_oc.requester IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_oc.requester, 'petty_cash_decision',
            CASE WHEN p_event = 'returned' THEN 'Office petty cash returned' ELSE 'Office petty cash declined' END,
            format('%s %s your ₱%s Office Petty Cash request for "%s"%s',
              v_actor_name,
              CASE WHEN p_event = 'returned' THEN 'returned' ELSE 'declined' END,
              to_char(v_oc.amount, 'FM999,999,990.00'),
              v_oc.purpose,
              CASE WHEN v_clean_remarks <> '' THEN ': ' || v_clean_remarks ELSE '.' END
            ),
            v_oc.office, p_actor_id, v_actor_name, NULLIF(v_clean_remarks, ''), v_oc.id, 'office_petty_cash'
          );
        END IF;
      END IF;
    END IF;
  END IF;

  PERFORM set_config('app.wf_syncing_domain', v_prev_sync, true);
END;
$$;

-- 5. Fix wf_enter_node_internal (resubmit-safe all_incoming join + stage_returned distinction)
CREATE OR REPLACE FUNCTION public.wf_enter_node_internal(p_instance_id uuid, p_node_id uuid, p_depth integer DEFAULT 0)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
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
  v_via_return boolean := (current_setting('app.wf_entering_via_return', true) = '1');
  v_task_id uuid := NULL;
  v_work_node_id uuid := NULL;
  v_fin_id uuid := NULL;
  v_fin_type text := NULL;
  v_requester_name text := 'Staff';
  v_is_wired_domain boolean := false;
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

  IF v_node.join_policy = 'all_incoming' AND v_node.node_type IN ('role_step', 'parallel_join', 'system_action', 'terminal_approved') THEN
    SELECT count(*) INTO v_in_count
    FROM public.workflow_edges
    WHERE version_id = v_inst.version_id
      AND target_node_id = v_node.id
      AND edge_type <> 'return_for_revision';

    IF v_in_count > 1 THEN
      SELECT COALESCE(max(l.created_at), '-infinity'::timestamptz) INTO v_round_since
      FROM public.workflow_action_logs l
      WHERE l.instance_id = p_instance_id
        AND l.action IN ('resubmit', 'return');

      SELECT count(DISTINCT l.node_id) INTO v_done_in_count
      FROM public.workflow_action_logs l
      JOIN public.workflow_edges e ON e.source_node_id = l.node_id AND e.target_node_id = v_node.id AND e.edge_type <> 'return_for_revision'
      WHERE l.instance_id = p_instance_id
        AND l.action IN ('start', 'approve', 'system_advance')
        AND l.created_at >= v_round_since;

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

      IF p_depth > 0 THEN
        IF v_via_return THEN
          PERFORM set_config('app.wf_entering_via_return', '', true);
          PERFORM public.wf_execute_domain_transition(p_instance_id, 'stage_returned', auth.uid(), v_remarks);
        ELSIF EXISTS (
          SELECT 1 FROM public.workflow_action_logs
          WHERE instance_id = p_instance_id AND action = 'approve'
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
          format('%s submitted "%s" — waiting for your decision at "%s" (%s).',
            v_requester_name,
            COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name),
            v_node.label,
            v_bp.name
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
$$;

-- 6. Fix wf_advance_token (require return/reject edge + set app.wf_entering_via_return flag)
CREATE OR REPLACE FUNCTION public.wf_advance_token(
  p_token_id uuid,
  p_action text,
  p_remarks text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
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
  v_is_wired_domain boolean := false;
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

  v_is_wired_domain := v_inst.entity_type IN (
    'subtask_submission', 'task_submission', 'project_opening',
    'project_funding', 'project_closeout', 'petty_cash_request', 'office_petty_cash'
  );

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
  PERFORM set_config('app.wf_last_remarks', v_clean_remarks, true);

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
    SELECT * INTO v_edge
    FROM public.workflow_edges
    WHERE version_id = v_inst.version_id
      AND source_node_id = v_node.id
      AND edge_type = 'return_for_revision'
    ORDER BY priority ASC
    LIMIT 1;

    IF v_edge.id IS NULL THEN
      RAISE EXCEPTION 'Stage "%" does not allow sending back for revision.', v_node.label USING ERRCODE = '22023';
    END IF;

    UPDATE public.workflow_active_tokens
    SET token_status = 'completed', completed_at = now()
    WHERE id = p_token_id;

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

    SELECT * INTO v_target_node FROM public.workflow_nodes WHERE id = v_edge.target_node_id;

    IF v_target_node.id IS NOT NULL AND v_target_node.node_type = 'role_step' THEN
      PERFORM set_config('app.wf_entering_via_return', '1', true);
      PERFORM public.wf_enter_node_internal(v_inst.id, v_target_node.id, 1);
      PERFORM set_config('app.wf_entering_via_return', '', true);
    ELSE
      UPDATE public.workflow_instances
      SET status = 'returned', updated_at = now()
      WHERE id = v_inst.id;

      PERFORM public.wf_execute_domain_transition(v_inst.id, 'returned', v_actor, v_clean_remarks);

      IF NOT v_is_wired_domain THEN
        INSERT INTO public.notifications (user_id, type, title, message, actor_id, actor_name, org_id, project_id, reason, entity_type)
        VALUES (
          v_inst.requester_id,
          'workflow_returned',
          format('Changes requested: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name)),
          format('Returned at "%s": %s', v_node.label, v_clean_remarks),
          v_actor,
          COALESCE((SELECT full_name FROM public.profiles WHERE id = v_actor), 'Approver'),
          v_inst.origin_office_id, v_inst.project_id, v_clean_remarks, 'workflow_instance'
        );
      END IF;
    END IF;

  ELSIF p_action = 'reject' THEN
    SELECT * INTO v_edge
    FROM public.workflow_edges
    WHERE version_id = v_inst.version_id
      AND source_node_id = v_node.id
      AND edge_type = 'reject'
    ORDER BY priority ASC
    LIMIT 1;

    IF v_edge.id IS NULL THEN
      RAISE EXCEPTION 'Stage "%" does not allow permanent rejection.', v_node.label USING ERRCODE = '22023';
    END IF;

    UPDATE public.workflow_active_tokens
    SET token_status = 'completed', completed_at = now()
    WHERE id = p_token_id;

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

    PERFORM public.wf_execute_domain_transition(v_inst.id, 'rejected', v_actor, v_clean_remarks);

    IF NOT v_is_wired_domain THEN
      INSERT INTO public.notifications (user_id, type, title, message, actor_id, actor_name, org_id, project_id, reason, entity_type)
      VALUES (
        v_inst.requester_id,
        'workflow_rejected',
        format('Rejected: %s', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name)),
        format('Rejected at "%s": %s', v_node.label, v_clean_remarks),
        v_actor,
        COALESCE((SELECT full_name FROM public.profiles WHERE id = v_actor), 'Approver'),
        v_inst.origin_office_id, v_inst.project_id, v_clean_remarks, 'workflow_instance'
      );
    END IF;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = v_inst.id;
  RETURN jsonb_build_object(
    'instance_id', v_inst.id,
    'status', v_inst.status,
    'action', p_action
  );
END;
$$;

-- 7. Upgrade wf_validate_version & wf_publish_version (Rule 6 Monetary Lock + Bi-Dir Sync + Finance SoD + Petty Cash Cap)
CREATE OR REPLACE FUNCTION public.wf_validate_version(p_version_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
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
  v_is_subrole boolean;
  v_lock jsonb;
  v_petty_cap numeric := 30000.00;
  v_has_finance_certifier boolean := false;
  v_edge_val numeric;
  v_edge_op text;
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

  -- Rule 6: If an active current-FY Office Budget is locked, money thresholds/gateways CANNOT change vs published version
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
    IF char_length(btrim(COALESCE(v_rec.label, ''))) < 2 THEN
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

        -- Validate conditional edge payloads & Office Petty Cash cap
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

      IF NULLIF(btrim(COALESCE(v_rec.target_role_key, '')), '') IS NULL THEN
        v_errors := v_errors || jsonb_build_object('code', 'missing_role', 'nodeId', v_rec.id, 'message', format('Select an approver role for "%s".', v_rec.label));
      ELSIF v_rec.target_role_key = 'admin' THEN
        v_errors := v_errors || jsonb_build_object('code', 'admin_operational_block', 'nodeId', v_rec.id, 'message', format('"%s" cannot be assigned to Admin (Admin manages flows, not operational approvals).', v_rec.label));
      ELSIF v_is_subrole THEN
        -- Allow task_lead & nearest_lead on task_submission, subtask_submission, AND petty_cash_request!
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
        -- Check whether this stage qualifies as an independent finance certifier on project_funding (supports first-class custom roles!)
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

  -- Enforce anti-corruption finance SoD on project_funding at the DB level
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
$$;

CREATE OR REPLACE FUNCTION public.wf_publish_version(p_version_id uuid, p_allow_unstaffed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_ver public.workflow_versions;
  v_bp public.workflow_blueprints;
  v_check jsonb;
  v_active_project_count int := 0;
  v_sample_projects text := '';
  v_open_instance_count int := 0;
  v_prev_pub_id uuid;
  v_monetary_changed boolean := false;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Admin can publish approval flows.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_ver FROM public.workflow_versions WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Draft version not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_ver.status <> 'draft' THEN
    RAISE EXCEPTION 'Only draft versions can be published.' USING ERRCODE = '22023';
  END IF;

  SELECT count(*)::int INTO v_active_project_count
  FROM public.projects p
  WHERE p.status NOT IN ('completed', 'archived');

  IF v_active_project_count > 0 THEN
    SELECT string_agg(sub.title, ', ') INTO v_sample_projects
    FROM (
      SELECT COALESCE(NULLIF(btrim(p.title), ''), 'Untitled Project') AS title
      FROM public.projects p
      WHERE p.status NOT IN ('completed', 'archived')
      ORDER BY p.updated_at DESC NULLS LAST, p.title ASC
      LIMIT 3
    ) sub;

    RAISE EXCEPTION 'Cannot publish while % active % open (%). Complete or archive all active projects before publishing a new version.',
      v_active_project_count,
      CASE WHEN v_active_project_count = 1 THEN 'project is' ELSE 'projects are' END,
      CASE
        WHEN v_active_project_count > 3 THEN format('%s, +%s more', v_sample_projects, v_active_project_count - 3)
        ELSE v_sample_projects
      END
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO v_open_instance_count
  FROM public.workflow_instances i
  WHERE i.status IN ('in_progress', 'returned');

  IF v_open_instance_count > 0 THEN
    RAISE EXCEPTION 'Cannot publish while % open approval % still in progress. Finish or resolve all open approvals before publishing a new version.',
      v_open_instance_count,
      CASE WHEN v_open_instance_count = 1 THEN 'request is' ELSE 'requests are' END
      USING ERRCODE = 'P0001';
  END IF;

  v_check := public.wf_validate_version(p_version_id);
  IF NOT COALESCE((v_check->>'valid')::boolean, false) THEN
    RAISE EXCEPTION 'Fix the flow issues before publishing: %', COALESCE(v_check->'errors'->0->>'message', 'Invalid flow')
      USING ERRCODE = CASE
        WHEN COALESCE(v_check->'errors'->0->>'code', '') = 'budget_monetary_lock' THEN 'P0001'
        ELSE '22023'
      END;
  END IF;

  IF NOT p_allow_unstaffed AND jsonb_array_length(COALESCE(v_check->'warnings', '[]'::jsonb)) > 0 THEN
    RETURN jsonb_build_object(
      'published', false,
      'requires_confirmation', true,
      'warnings', v_check->'warnings'
    );
  END IF;

  SELECT id INTO v_prev_pub_id
  FROM public.workflow_versions
  WHERE blueprint_id = v_ver.blueprint_id AND status = 'published'
  LIMIT 1;

  v_monetary_changed := (
    v_prev_pub_id IS NULL
    OR public.wf_extract_monetary_signature(p_version_id) IS DISTINCT FROM public.wf_extract_monetary_signature(v_prev_pub_id)
  );

  UPDATE public.workflow_versions
  SET status = 'archived', updated_at = now()
  WHERE blueprint_id = v_ver.blueprint_id AND status = 'published';

  UPDATE public.workflow_versions
  SET status = 'published',
      published_by = v_actor,
      published_at = now(),
      updated_at = now()
  WHERE id = p_version_id;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = v_ver.blueprint_id;
  SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;

  -- Rule 6 Bi-Directional Sync: reflect money threshold changes on any unlocked (draft) Office Budget
  IF v_monetary_changed AND v_bp.entity_type IN ('petty_cash_request', 'office_petty_cash', 'project_funding') THEN
    PERFORM set_config('app.wf_internal_call', '1', true);
    PERFORM public.wf_sync_thresholds_to_unlocked_budgets(p_version_id, v_actor);
    PERFORM set_config('app.wf_internal_call', '', true);
  END IF;

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, after_data)
  VALUES (
    v_actor,
    COALESCE(v_actor_name, 'Admin'),
    'workflow_version',
    p_version_id::text,
    'publish',
    format('%s (v%s)', v_bp.name, v_ver.version_number),
    format('Published %s version %s', v_bp.name, v_ver.version_number),
    jsonb_build_object(
      'blueprint_id', v_bp.id,
      'workflow_key', v_bp.workflow_key,
      'version_number', v_ver.version_number,
      'monetary_thresholds_changed', v_monetary_changed
    )
  );

  RETURN jsonb_build_object(
    'published', true,
    'version_id', p_version_id,
    'version_number', v_ver.version_number,
    'warnings', COALESCE(v_check->'warnings', '[]'::jsonb),
    'monetary_synced_to_unlocked_budgets', v_monetary_changed
  );
END;
$$;

-- 8. Close ALL Runtime Bypass Holes & Trigger Collisions
CREATE OR REPLACE FUNCTION public.decide_petty_cash_request(p_request_id uuid, p_approve boolean, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  request public.petty_cash_requests;
  budget public.department_fiscal_budgets;
  allocation public.work_budget_allocations;
  allocation_used numeric;
  v_actor_name text;
  v_task_title text;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  PERFORM eflow_r7.lock_impact((SELECT task_id FROM public.petty_cash_requests WHERE id = p_request_id));

  SELECT * INTO request FROM public.petty_cash_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Petty-cash request not found' USING ERRCODE = 'P0002'; END IF;

  IF caller = request.requester_id OR caller = request.cash_recipient_id THEN
    RAISE EXCEPTION 'You cannot approve your own request' USING ERRCODE = '42501';
  END IF;
  IF NOT p_approve AND NULLIF(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'A reason is required when declining' USING ERRCODE = '22023';
  END IF;

  v_wf_tok := public.wf_current_entity_token('petty_cash_request', p_request_id::text, caller);
  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND request.status IN ('pending_leader_review', 'pending_department_approval') THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'reject' END,
      COALESCE(btrim(p_reason), '')
    );
    RETURN;
  END IF;

  -- Anti-bypass guard: NEVER fall through to legacy approval while an active Approval Flow governs this request
  IF NOT v_syncing AND v_wf_tok IS NULL AND public.wf_has_active_instance('petty_cash_request', p_request_id::text) THEN
    RAISE EXCEPTION 'This task cash request is currently waiting on another approver stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF request.status <> 'pending_department_approval' THEN
    RAISE EXCEPTION 'This request is not awaiting department approval' USING ERRCODE = '22023';
  END IF;

  IF NOT v_syncing AND NOT (
    CASE
      WHEN EXISTS (SELECT 1 FROM public.tasks t JOIN public.projects p ON p.id = t.linked_project_id WHERE t.id = request.task_id AND p.project_lead_id IS NOT NULL)
      THEN caller = eflow_project.reviewer(request.task_id, request.requester_id)
      ELSE public.is_department_budget_approver(request.org_id, caller)
    END
  ) THEN
    RAISE EXCEPTION 'Only the configured approver can decide this request' USING ERRCODE = '42501';
  END IF;

  IF caller = request.leader_decided_by THEN
    RAISE EXCEPTION 'The Team Leader endorsement and final approval must be made by different people' USING ERRCODE = '42501';
  END IF;

  IF p_approve THEN
    SELECT * INTO budget FROM public.department_fiscal_budgets WHERE id = request.fiscal_budget_id AND status = 'locked' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'The annual department budget is no longer open' USING ERRCODE = '22023'; END IF;

    SELECT * INTO allocation FROM public.work_budget_allocations WHERE id = request.allocation_id AND status = 'approved' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'The work allocation is no longer available' USING ERRCODE = '22023'; END IF;

    SELECT COALESCE(sum(CASE WHEN status = 'settled' THEN actual_spent ELSE approved_amount END), 0)
    INTO allocation_used
    FROM public.petty_cash_requests
    WHERE allocation_id = allocation.id AND id <> request.id
      AND status IN ('approved','scheduled_for_release','partially_released','released','liquidation_submitted','pending_leader_liquidation_review','pending_department_settlement','changes_requested','overdue_liquidation','settled');

    IF allocation_used + request.requested_amount > allocation.amount THEN
      RAISE EXCEPTION 'The work allocation is no longer sufficient' USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.petty_cash_requests SET
    status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
    approved_amount = CASE WHEN p_approve THEN requested_amount END,
    approved_by = caller,
    approval_reason = NULLIF(btrim(p_reason), ''),
    department_decision_reason = NULLIF(btrim(p_reason), ''),
    decided_at = now(),
    updated_at = now()
  WHERE id = request.id;

  IF p_approve THEN
    PERFORM public.schedule_petty_cash_releases(request.id, caller);
    INSERT INTO public.budget_ledger_entries(fiscal_budget_id, org_id, commitment_id, allocation_id, petty_cash_request_id, entry_type, amount, description, actor_id)
    VALUES (
      request.fiscal_budget_id, request.org_id, request.commitment_id, request.allocation_id, request.id,
      'petty_cash_reserved', request.requested_amount, 'Task cash request approved and scheduled for release', caller
    );
  END IF;

  SELECT COALESCE(full_name, '') INTO v_actor_name FROM public.profiles WHERE id = caller;
  SELECT COALESCE(title, '') INTO v_task_title FROM public.tasks WHERE id = request.task_id;

  INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
  VALUES (
    request.requester_id,
    'petty_cash_decision',
    CASE WHEN p_approve THEN 'Task cash request approved and scheduled' ELSE 'Task cash request declined' END,
    CASE WHEN p_approve THEN 'Your request was approved. Cash releases were scheduled for Accounting disbursement.' ELSE 'Your cash request was declined.' END,
    request.task_id, v_task_title, request.org_id, caller, v_actor_name, COALESCE(p_reason, ''), request.id, 'petty_cash_request'
  );

  IF p_approve THEN
    INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
    SELECT acc.id,
           'petty_cash_release_ready',
           'Cash release scheduled — Accounting action required',
           COALESCE(NULLIF(v_actor_name, ''), 'Approver') || ' approved ₱' || to_char(request.requested_amount, 'FM999,999,999,990.00') ||
             CASE WHEN v_task_title <> '' THEN ' for "' || v_task_title || '"' ELSE '' END ||
             '. Open Voucher & Cash Releases to process disbursement.',
           request.task_id, v_task_title, request.org_id, caller, v_actor_name, request.id, 'petty_cash_request'
    FROM public.profiles acc
    WHERE acc.org_id = request.org_id
      AND acc.is_active = true
      AND public.is_department_accounting_staff(request.org_id, acc.id)
      AND public.has_permission(acc.id, 'accounting.release_cash')
      AND acc.id IS DISTINCT FROM request.requester_id
      AND acc.id IS DISTINCT FROM request.cash_recipient_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.decide_petty_cash_leader_review(p_request_id uuid, p_approve boolean, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  request public.petty_cash_requests;
  task public.tasks;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  PERFORM eflow_r7.lock_impact((SELECT task_id FROM public.petty_cash_requests WHERE id = p_request_id));
  SELECT * INTO request FROM public.petty_cash_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Petty-cash request not found' USING ERRCODE = 'P0002'; END IF;
  IF request.requester_id = caller THEN RAISE EXCEPTION 'You cannot review your own request' USING ERRCODE = '42501'; END IF;
  IF NOT p_approve AND NULLIF(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'Explain what the employee must change' USING ERRCODE = '22023'; END IF;

  v_wf_tok := public.wf_current_entity_token('petty_cash_request', p_request_id::text, caller);
  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND request.status IN ('pending_leader_review', 'pending_department_approval') THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'return' END,
      COALESCE(btrim(p_reason), '')
    );
    RETURN;
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND public.wf_has_active_instance('petty_cash_request', p_request_id::text) THEN
    RAISE EXCEPTION 'This cash request is currently waiting on another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF request.status <> 'pending_leader_review' THEN RAISE EXCEPTION 'This request is not awaiting Team Leader review' USING ERRCODE = '22023'; END IF;
  IF request.task_leader_id <> caller THEN RAISE EXCEPTION 'Only the assigned Team Leader can endorse this request' USING ERRCODE = '42501'; END IF;

  UPDATE public.petty_cash_requests SET
    status = CASE WHEN p_approve THEN 'pending_department_approval' ELSE 'leader_changes_requested' END,
    leader_decided_by = caller,
    leader_decision_reason = NULLIF(btrim(p_reason), ''),
    leader_decided_at = now(),
    updated_at = now()
  WHERE id = request.id;

  SELECT * INTO task FROM public.tasks WHERE id = request.task_id;
  IF p_approve THEN
    INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, financial_record_id, financial_record_type)
    SELECT approver_id, 'petty_cash_department_approval', 'Endorsed cash request needs approval',
      'The Team Leader endorsed ' || to_char(request.requested_amount, 'FM999G999G999G990D00') || ' for "' || task.title || '".',
      task.id, task.title, caller, COALESCE(profile.full_name, ''), request.id, 'petty_cash_request'
    FROM public.organization_approver_ids(request.org_id) approver_id
    LEFT JOIN public.profiles profile ON profile.id = caller
    WHERE approver_id <> caller;
  ELSE
    INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, reason, financial_record_id, financial_record_type)
    SELECT request.requester_id, 'petty_cash_changes', 'Cash request needs changes',
      'Your Team Leader returned the cash request for correction.', task.id, task.title,
      caller, COALESCE(full_name, ''), p_reason, request.id, 'petty_cash_request'
    FROM public.profiles WHERE id = caller;
  END IF;
END;
$$;

-- Prevent guard_cash_route trigger from overwriting workflow Stage 1 routing or crashing when Head is Project Lead
CREATE OR REPLACE FUNCTION eflow_project.guard_cash_route()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_project uuid;
  v_reviewer uuid;
BEGIN
  SELECT linked_project_id INTO v_project FROM public.tasks WHERE id = NEW.task_id;
  IF EXISTS (SELECT 1 FROM public.projects WHERE id = v_project AND project_lead_id IS NOT NULL)
     AND NEW.status IN ('pending_leader_review', 'pending_department_approval') THEN
    SELECT a.user_id INTO v_reviewer
    FROM public.wf_resolve_published_first_assignees(
      'cash_advance_approval', 'petty_cash_request', COALESCE(NEW.id::text, gen_random_uuid()::text),
      NEW.org_id, v_project, NEW.requester_id,
      jsonb_build_object('amount', COALESCE(NEW.requested_amount, 0), 'task_id', NEW.task_id, 'subtask_id', NEW.subtask_id)
    ) a
    WHERE a.user_id IS DISTINCT FROM NEW.cash_recipient_id
    LIMIT 1;

    IF v_reviewer IS NULL THEN
      v_reviewer := eflow_project.reviewer(NEW.task_id, NEW.requester_id);
    END IF;
    IF v_reviewer IS NULL OR v_reviewer = NEW.cash_recipient_id THEN
      RAISE EXCEPTION 'No independent approver is available for this cash request' USING ERRCODE = '23514';
    END IF;
    NEW.task_leader_id := v_reviewer;
    NEW.status := 'pending_department_approval';
  END IF;
  RETURN NEW;
END;
$$;

-- Wire eflow_project.authorize_funding (Head funding submission) into project_funding_approval workflow!
CREATE OR REPLACE FUNCTION eflow_project.authorize_funding(p_project uuid, p_lines jsonb, p_reason text, p_key uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  p public.projects;
  existing_req eflow_project.funding_requests;
  total numeric := 0;
  v_actor_name text;
  v_wf_inst_id uuid := NULL;
BEGIN
  SELECT * INTO p FROM public.projects WHERE id = p_project FOR UPDATE;
  IF p.id IS NULL OR auth.uid() IS NULL OR NOT public.phase2_is_office_head(auth.uid(), p.org_id) OR p.status IN ('completed', 'archived') THEN
    RAISE EXCEPTION 'Only the appointed Head may endorse funding for an open project' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NULL OR btrim(COALESCE(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Select funding sources, amounts and an authorization reason' USING ERRCODE = '23514';
  END IF;
  IF char_length(btrim(p_reason)) > 3000 THEN
    RAISE EXCEPTION 'Funding reason may contain up to 3,000 characters' USING ERRCODE = '23514';
  END IF;
  IF p.project_lead_id IS NULL OR btrim(p.description) = '' OR btrim(p.scope) = '' THEN
    RAISE EXCEPTION 'Save complete project details and scope before requesting funding certification' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO existing_req FROM eflow_project.funding_requests WHERE id = p_key;
  IF FOUND THEN
    IF existing_req.actor_id <> auth.uid() OR existing_req.project_id <> p_project
       OR existing_req.lines <> p_lines OR existing_req.reason <> btrim(p_reason) THEN
      RAISE EXCEPTION 'This request key belongs to different funding details' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(sum((item->>'amount')::numeric), 0) INTO total FROM jsonb_array_elements(existing_req.lines) item;
    RETURN jsonb_build_object(
      'authorized', CASE WHEN existing_req.status = 'approved' THEN total ELSE 0 END,
      'requested', total,
      'status', existing_req.status,
      'requestId', existing_req.id
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND public.can_certify_project_funding(p.org_id, acc.id)
      AND acc.id <> auth.uid()
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id
  ) THEN
    RAISE EXCEPTION 'No active independent Accounting Staff (or finance-permitted officer) is available in this office to certify funding.' USING ERRCODE = '23514';
  END IF;

  PERFORM 1 FROM public.department_fiscal_budgets fb WHERE fb.org_id = p.org_id ORDER BY fb.id FOR UPDATE;
  total := eflow_project._validate_funding_lines(p.org_id, p_lines, NULL);

  INSERT INTO eflow_project.funding_requests (
    id, project_id, actor_id, lines, reason, status,
    head_approved_by, head_approved_at, head_decision_reason
  ) VALUES (
    p_key, p.id, auth.uid(), p_lines, btrim(p_reason), 'pending_accounting',
    auth.uid(), now(), 'Endorsed by Office Head for independent fund certification'
  );

  IF p.funding_not_required THEN
    PERFORM pg_catalog.set_config('eflow.certifying_project_funding', '1', true);
    UPDATE public.projects SET funding_not_required = false, updated_at = clock_timestamp() WHERE id = p.id;
    PERFORM pg_catalog.set_config('eflow.certifying_project_funding', '', true);
  END IF;

  -- Start live Project Funding Approval workflow instance (respects dynamic stages, gateways & custom roles!)
  IF EXISTS (
    SELECT 1 FROM public.wf_resolve_published_first_assignees(
      'project_funding_approval', 'project_funding', p_key::text, p.org_id, p.id, auth.uid(),
      jsonb_build_object('amount', total, 'project_id', p.id, 'request_id', p_key)
    )
  ) THEN
    v_wf_inst_id := public.wf_sync_entity_instance_start(
      'project_funding_approval',
      'project_funding',
      p_key::text,
      'Project Funding: ' || p.title,
      p.org_id,
      p.id,
      auth.uid(),
      jsonb_build_object('amount', total, 'project_id', p.id, 'request_id', p_key)
    );
  END IF;

  SELECT COALESCE(full_name, 'Office Head') INTO v_actor_name FROM public.profiles WHERE id = auth.uid();

  IF v_wf_inst_id IS NULL THEN
    INSERT INTO public.notifications (
      user_id, type, title, message, project_id, org_id, actor_id, actor_name,
      entity_type, financial_record_id, financial_record_type
    )
    SELECT acc.id,
           'project_funding_certification',
           'Project funding certification needed',
           v_actor_name || ' submitted ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Accounting certification is required before funds are committed.',
           p.id, p.org_id, auth.uid(), v_actor_name,
           'project_funding', p_key, 'project_funding'
    FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND public.can_certify_project_funding(p.org_id, acc.id)
      AND acc.id <> auth.uid()
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id;
  END IF;

  INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
  VALUES (
    auth.uid(), 'project', p.id::text, 'project.funding_submitted_for_certification', p.org_id,
    jsonb_build_object('requestId', p_key, 'requested', total, 'lines', p_lines, 'workflowInstanceId', v_wf_inst_id), btrim(p_reason)
  );

  RETURN jsonb_build_object(
    'authorized', 0,
    'requested', total,
    'status', 'pending_accounting',
    'requestId', p_key
  );
END;
$$;

-- Update eflow_project.request_funding to align initial status with dynamic Stage 1 + dynamic finance roles
CREATE OR REPLACE FUNCTION eflow_project.request_funding(p_project uuid, p_lines jsonb, p_reason text, p_key uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  p public.projects;
  total numeric := 0;
  v_actor_name text;
  v_head_id uuid;
  v_is_head boolean := false;
  v_has_wf_first boolean := false;
  v_first_role text := NULL;
  v_init_status text := 'pending';
BEGIN
  SELECT * INTO p FROM public.projects WHERE id = p_project FOR UPDATE;
  IF p.id IS NULL OR auth.uid() IS NULL
     OR NOT (eflow_project.lead(p_project, auth.uid()) OR public.can_configure_project(p_project, auth.uid())) THEN
    RAISE EXCEPTION 'Current project lead or creator access required' USING ERRCODE = '42501';
  END IF;
  IF p.status IN ('completed', 'archived') THEN
    RAISE EXCEPTION 'Closed projects cannot request funding' USING ERRCODE = '23514';
  END IF;
  IF p_key IS NULL OR btrim(COALESCE(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Choose funding sources, amounts and a reason' USING ERRCODE = '23514';
  END IF;
  IF char_length(btrim(p_reason)) > 3000 THEN
    RAISE EXCEPTION 'Funding reason may contain up to 3,000 characters' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM eflow_project.funding_requests
    WHERE id = p_key
      AND (actor_id <> auth.uid() OR project_id <> p_project OR lines <> p_lines OR reason <> btrim(p_reason))
  ) THEN
    RAISE EXCEPTION 'Funding request terms changed' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM eflow_project.funding_requests WHERE id = p_key) THEN
    RETURN p_key;
  END IF;

  SELECT head_user_id INTO v_head_id FROM public.organizations WHERE id = p.org_id;
  v_is_head := public.phase2_is_office_head(auth.uid(), p.org_id);

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND public.can_certify_project_funding(p.org_id, acc.id)
      AND acc.id <> auth.uid()
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id
  ) THEN
    RAISE EXCEPTION 'No active independent Accounting Staff (or finance-permitted officer) is available in this office to certify funding.' USING ERRCODE = '23514';
  END IF;

  PERFORM 1 FROM public.department_fiscal_budgets fb WHERE fb.org_id = p.org_id ORDER BY fb.id FOR UPDATE;
  total := eflow_project._validate_funding_lines(p.org_id, p_lines, NULL);

  SELECT a.role_key INTO v_first_role
  FROM public.wf_resolve_published_first_assignees(
    'project_funding_approval', 'project_funding', p_key::text, p.org_id, p.id, auth.uid(),
    jsonb_build_object('amount', total, 'project_id', p.id, 'request_id', p_key)
  ) a
  LIMIT 1;

  v_has_wf_first := (v_first_role IS NOT NULL);
  v_init_status := CASE
    WHEN v_is_head AND NOT v_has_wf_first THEN 'pending_accounting'
    WHEN v_first_role IS NOT NULL AND v_first_role <> 'head' THEN 'pending_accounting'
    ELSE 'pending'
  END;

  IF v_is_head THEN
    INSERT INTO eflow_project.funding_requests (
      id, project_id, actor_id, lines, reason, status,
      head_approved_by, head_approved_at, head_decision_reason
    )
    VALUES (
      p_key, p_project, auth.uid(), p_lines, btrim(p_reason), v_init_status,
      auth.uid(), now(), 'Endorsed by Office Head for independent fund certification'
    )
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO eflow_project.funding_requests (id, project_id, actor_id, lines, reason, status)
    VALUES (p_key, p_project, auth.uid(), p_lines, btrim(p_reason), v_init_status)
    ON CONFLICT DO NOTHING;
  END IF;

  IF p.funding_not_required THEN
    PERFORM pg_catalog.set_config('eflow.certifying_project_funding', '1', true);
    UPDATE public.projects SET funding_not_required = false, updated_at = clock_timestamp() WHERE id = p.id;
    PERFORM pg_catalog.set_config('eflow.certifying_project_funding', '', true);
  END IF;

  PERFORM eflow_project.sync_funding_approval_status(p.id);

  IF v_has_wf_first THEN
    PERFORM public.wf_sync_entity_instance_start(
      'project_funding_approval',
      'project_funding',
      p_key::text,
      'Project Funding: ' || p.title,
      p.org_id,
      p.id,
      auth.uid(),
      jsonb_build_object('amount', total, 'project_id', p.id, 'request_id', p_key)
    );
  END IF;

  SELECT COALESCE(full_name, CASE WHEN v_is_head THEN 'Office Head' ELSE 'Project Lead' END)
  INTO v_actor_name
  FROM public.profiles WHERE id = auth.uid();

  IF v_is_head AND NOT v_has_wf_first THEN
    INSERT INTO public.notifications (
      user_id, type, title, message, project_id, org_id, actor_id, actor_name,
      entity_type, financial_record_id, financial_record_type
    )
    SELECT acc.id, 'project_funding_certification', 'Project funding certification needed',
           v_actor_name || ' submitted ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Accounting certification is required before funds are committed.',
           p.id, p.org_id, auth.uid(), v_actor_name, 'project_funding', p_key, 'project_funding'
    FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND public.can_certify_project_funding(p.org_id, acc.id)
      AND acc.id <> auth.uid()
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id;
  ELSIF v_head_id IS NOT NULL AND v_head_id <> auth.uid() AND NOT v_has_wf_first THEN
    INSERT INTO public.notifications (
      user_id, type, title, message, project_id, org_id, actor_id, actor_name,
      entity_type, financial_record_id, financial_record_type
    )
    VALUES (
      v_head_id, 'project_funding_request', 'Project funding request',
      v_actor_name || ' requested ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Endorse it to forward for certification.',
      p.id, p.org_id, auth.uid(), v_actor_name, 'project_funding', p_key, 'project_funding'
    );
  END IF;

  INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
  VALUES (
    auth.uid(), 'project', p.id::text, 'project.funding_requested', p.org_id,
    jsonb_build_object('requestId', p_key, 'requested', total, 'lines', p_lines), btrim(p_reason)
  );

  RETURN p_key;
END;
$$;

-- Add wf_has_active_instance guards to eflow_project.decide_funding & eflow_project.certify_funding
CREATE OR REPLACE FUNCTION eflow_project.decide_funding(p_request uuid, p_approve boolean, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  r eflow_project.funding_requests;
  p public.projects;
  total numeric := 0;
  v_head_name text;
  v_notify_id uuid;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  SELECT * INTO r FROM eflow_project.funding_requests WHERE id = p_request FOR UPDATE;
  SELECT * INTO p FROM public.projects WHERE id = r.project_id FOR UPDATE;
  IF p.id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Pending funding request and authorization required' USING ERRCODE = '42501';
  END IF;
  IF NOT p_approve AND btrim(COALESCE(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Give a reason for declining funding' USING ERRCODE = '23514';
  END IF;

  v_wf_tok := public.wf_current_entity_token('project_funding', r.id::text, auth.uid());

  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND r.status IN ('pending', 'pending_accounting') THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'reject' END,
      COALESCE(btrim(p_reason), '')
    );
    RETURN;
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND public.wf_has_active_instance('project_funding', r.id::text) THEN
    RAISE EXCEPTION 'This project funding request is currently waiting on another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF NOT v_syncing AND (NOT public.phase2_is_office_head(auth.uid(), p.org_id) OR r.status <> 'pending') THEN
    RAISE EXCEPTION 'Pending funding request and appointed Head required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(full_name, 'Office Head') INTO v_head_name FROM public.profiles WHERE id = auth.uid();

  IF p_approve THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.profiles acc
      WHERE acc.org_id = p.org_id
        AND acc.is_active = true
        AND public.can_certify_project_funding(p.org_id, acc.id)
        AND acc.id NOT IN (r.actor_id, auth.uid())
        AND acc.id IS DISTINCT FROM p.created_by
        AND acc.id IS DISTINCT FROM p.project_lead_id
    ) THEN
      RAISE EXCEPTION 'No active independent Accounting Staff (or finance-permitted officer) is available in this office to certify funding.' USING ERRCODE = '23514';
    END IF;

    PERFORM 1 FROM public.department_fiscal_budgets fb WHERE fb.org_id = p.org_id ORDER BY fb.id FOR UPDATE;
    total := eflow_project._validate_funding_lines(p.org_id, r.lines, r.id);

    UPDATE eflow_project.funding_requests
    SET status = 'pending_accounting',
        head_approved_by = auth.uid(),
        head_approved_at = now(),
        head_decision_reason = COALESCE(NULLIF(btrim(p_reason), ''), 'Endorsed by Office Head')
    WHERE id = r.id;

    IF p.project_approval_status IN ('pending_head', 'rejected') THEN
      PERFORM pg_catalog.set_config('eflow.updating_project_approval', '1', true);
      UPDATE public.projects
      SET project_approval_status = 'approved',
          project_approved_by = auth.uid(),
          project_approved_at = now(),
          project_approval_feedback = NULLIF(btrim(p_reason), '')
      WHERE id = p.id;
      PERFORM pg_catalog.set_config('eflow.updating_project_approval', '', true);
    END IF;

    INSERT INTO public.notifications (
      user_id, type, title, message, project_id, org_id, actor_id, actor_name,
      entity_type, financial_record_id, financial_record_type
    )
    SELECT acc.id, 'project_funding_certification', 'Project funding certification needed',
           v_head_name || ' endorsed ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Accounting certification is required before funds are committed.',
           p.id, p.org_id, auth.uid(), v_head_name, 'project_funding', r.id, 'project_funding'
    FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND public.can_certify_project_funding(p.org_id, acc.id)
      AND acc.id NOT IN (r.actor_id, auth.uid())
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id;

    FOR v_notify_id IN
      SELECT DISTINCT uid FROM unnest(ARRAY[r.actor_id, p.created_by, p.project_lead_id]) uid
      WHERE uid IS NOT NULL AND uid <> auth.uid()
    LOOP
      INSERT INTO public.notifications (
        user_id, type, title, message, project_id, org_id, actor_id, actor_name,
        entity_type, financial_record_id, financial_record_type
      )
      VALUES (
        v_notify_id, 'project_funding_decided', 'Project funding endorsed — awaiting Accounting certification',
        v_head_name || ' endorsed ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '" and forwarded it for certification.',
        p.id, p.org_id, auth.uid(), v_head_name, 'project_funding', r.id, 'project_funding'
      );
    END LOOP;

    INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
    VALUES (
      auth.uid(), 'project', p.id::text, 'project.funding_endorsed_by_head', p.org_id,
      jsonb_build_object('requestId', r.id, 'requested', total), COALESCE(NULLIF(btrim(p_reason), ''), 'Endorsed by Office Head')
    );
  ELSE
    UPDATE eflow_project.funding_requests
    SET status = 'rejected',
        head_approved_by = auth.uid(),
        head_approved_at = now(),
        head_decision_reason = btrim(p_reason)
    WHERE id = r.id;

    FOR v_notify_id IN
      SELECT DISTINCT uid FROM unnest(ARRAY[r.actor_id, p.created_by, p.project_lead_id]) uid
      WHERE uid IS NOT NULL AND uid <> auth.uid()
    LOOP
      INSERT INTO public.notifications (
        user_id, type, title, message, project_id, org_id, actor_id, actor_name,
        reason, entity_type, financial_record_id, financial_record_type
      )
      VALUES (
        v_notify_id, 'project_funding_decided', 'Project funding request declined',
        v_head_name || ' declined the funding request for "' || p.title || '": ' || btrim(p_reason),
        p.id, p.org_id, auth.uid(), v_head_name, btrim(p_reason), 'project_funding', r.id, 'project_funding'
      );
    END LOOP;

    INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, reason)
    VALUES (auth.uid(), 'project', p.id::text, 'project.funding_request_decided', p.org_id, btrim(p_reason));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION eflow_project.certify_funding(p_request uuid, p_approve boolean, p_reason text DEFAULT '')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  r eflow_project.funding_requests;
  p public.projects;
  total numeric := 0;
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_notify_id uuid;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO r FROM eflow_project.funding_requests WHERE id = p_request FOR UPDATE;
  IF r.id IS NULL THEN
    RAISE EXCEPTION 'Funding request not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO p FROM public.projects WHERE id = r.project_id FOR UPDATE;
  IF p.id IS NULL OR p.status IN ('completed', 'archived') THEN
    RAISE EXCEPTION 'Project is closed or unavailable' USING ERRCODE = '23514';
  END IF;

  IF NOT p_approve AND btrim(COALESCE(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Enter a reason when declining funding certification' USING ERRCODE = '23514';
  END IF;

  v_wf_tok := public.wf_current_entity_token('project_funding', r.id::text, v_actor);

  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND r.status IN ('pending', 'pending_accounting') THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'reject' END,
      COALESCE(btrim(p_reason), '')
    );
    SELECT * INTO r FROM eflow_project.funding_requests WHERE id = p_request;
    RETURN jsonb_build_object(
      'status', r.status,
      'authorized', CASE WHEN r.status = 'approved' THEN COALESCE((SELECT sum((line->>'amount')::numeric) FROM jsonb_array_elements(r.lines) line), 0) ELSE 0 END
    );
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND public.wf_has_active_instance('project_funding', r.id::text) THEN
    RAISE EXCEPTION 'This project funding request is currently waiting on another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF r.status <> 'pending_accounting' THEN
    RAISE EXCEPTION 'Only endorsed requests awaiting final certification can be certified' USING ERRCODE = '23514';
  END IF;

  IF NOT v_syncing AND NOT public.can_certify_project_funding(p.org_id, v_actor) THEN
    RAISE EXCEPTION 'Only active Accounting Staff (or finance-permitted officers) in this office may certify project funding' USING ERRCODE = '42501';
  END IF;

  IF v_actor = r.actor_id
     OR v_actor = r.head_approved_by
     OR v_actor = p.created_by
     OR v_actor = p.project_lead_id THEN
    RAISE EXCEPTION 'Independent approver required to certify project funding; creators, project leads, and endorsing Heads cannot self-certify.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(full_name, 'Accounting Staff') INTO v_actor_name FROM public.profiles WHERE id = v_actor;

  IF p_approve THEN
    total := eflow_project._commit_authorized_funding(
      p.id, r.lines, r.reason, r.id, v_actor, COALESCE(r.head_approved_by, r.actor_id)
    );

    UPDATE eflow_project.funding_requests
    SET status = 'approved',
        accounting_decided_by = v_actor,
        accounting_decided_at = now(),
        accounting_decision_reason = COALESCE(NULLIF(btrim(p_reason), ''), 'Certified by Accounting')
    WHERE id = r.id;

    IF p.activation_scheduled_at IS NOT NULL THEN
      PERFORM pg_catalog.set_config('eflow.updating_activation_schedule', '1', true);
      UPDATE public.projects
      SET activation_scheduled_at = NULL, activation_scheduled_by = NULL
      WHERE id = p.id;
      PERFORM pg_catalog.set_config('eflow.updating_activation_schedule', '', true);
    END IF;

    FOR v_notify_id IN
      SELECT DISTINCT uid FROM unnest(ARRAY[r.actor_id, r.head_approved_by, p.project_lead_id, p.created_by]) uid
      WHERE uid IS NOT NULL AND uid <> v_actor
    LOOP
      INSERT INTO public.notifications (
        user_id, type, title, message, project_id, org_id, actor_id, actor_name,
        entity_type, financial_record_id, financial_record_type
      )
      VALUES (
        v_notify_id, 'project_funding_decided', 'Project funding certified',
        v_actor_name || ' certified ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". The project is now Waiting for activation.',
        p.id, p.org_id, v_actor, v_actor_name, 'project_funding', r.id, 'project_funding'
      );
    END LOOP;

    RETURN jsonb_build_object('status', 'approved', 'authorized', total);
  ELSE
    UPDATE eflow_project.funding_requests
    SET status = 'rejected',
        accounting_decided_by = v_actor,
        accounting_decided_at = now(),
        accounting_decision_reason = btrim(p_reason)
    WHERE id = r.id;

    INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
    VALUES (
      v_actor, 'project', p.id::text, 'project.funding_certification_declined', p.org_id,
      jsonb_build_object('requestId', r.id), btrim(p_reason)
    );

    FOR v_notify_id IN
      SELECT DISTINCT uid FROM unnest(ARRAY[r.actor_id, r.head_approved_by, p.project_lead_id, p.created_by]) uid
      WHERE uid IS NOT NULL AND uid <> v_actor
    LOOP
      INSERT INTO public.notifications (
        user_id, type, title, message, project_id, org_id, actor_id, actor_name,
        reason, entity_type, financial_record_id, financial_record_type
      )
      VALUES (
        v_notify_id, 'project_funding_decided', 'Project funding certification declined',
        v_actor_name || ' declined funding certification for "' || p.title || '": ' || btrim(p_reason),
        p.id, p.org_id, v_actor, v_actor_name, btrim(p_reason), 'project_funding', r.id, 'project_funding'
      );
    END LOOP;

    RETURN jsonb_build_object('status', 'rejected', 'authorized', 0);
  END IF;
END;
$$;

-- Prevent tasks_route_organization_leadership_review trigger from overwriting workflow-assigned reviewers!
CREATE OR REPLACE FUNCTION public.route_organization_leadership_review()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  office_head uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF pg_catalog.has_function_privilege(current_user, 'eflow_r9.staffing_removal_allowed(text,jsonb,jsonb)', 'EXECUTE') THEN
      IF eflow_r9.staffing_removal_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;

  -- Preserve dynamic workflow assignee whenever task is being submitted/routed via task_review_flow
  IF current_setting('app.wf_syncing_domain', true) = '1'
     OR (NEW.status = 'for_review' AND NEW.reviewer_id IS NOT NULL AND (
       current_setting('eflow.allow_status_write', true) = 'on'
       OR public.wf_has_active_instance('task_submission', NEW.id::text)
     )) THEN
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.review_route_mode, 'organization_default') <> 'organization_default' THEN
    RETURN NEW;
  END IF;
  IF NEW.assigned_to IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT o.head_user_id INTO office_head
  FROM public.organizations o
  WHERE o.id = NEW.org_id AND public.is_office_output_reviewer(o.id, o.head_user_id);

  NEW.reviewer_id := office_head;
  NEW.backup_reviewer_id := NULL;

  IF NEW.status = 'for_review' AND office_head IS NULL THEN
    RAISE EXCEPTION 'Assign an active Head for the responsible office before submitting' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

-- Add wf_has_active_instance guard to decide_task_review
CREATE OR REPLACE FUNCTION public.decide_task_review(
  p_task_id uuid,
  p_approve boolean,
  p_feedback text DEFAULT NULL,
  p_audit_hash text DEFAULT NULL
)
RETURNS public.tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  caller_role text;
  caller_name text;
  task_row public.tasks;
  submission public.task_submissions;
  next_status text;
  decision_hash text;
  recipient_id uuid;
  office_finalization boolean;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  PERFORM eflow_r7.lock_impact(p_task_id);
  PERFORM eflow_r7.lock_completion(p_task_id);

  IF caller IS NULL THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501'; END IF;
  IF NOT p_approve AND COALESCE(btrim(p_feedback), '') = '' THEN
    RAISE EXCEPTION 'Feedback is required when requesting changes' USING ERRCODE = '22023';
  END IF;

  SELECT role::text, full_name INTO caller_role, caller_name
  FROM public.profiles WHERE id = caller AND is_active;

  IF caller_role IS NULL OR caller_role = 'admin' THEN
    RAISE EXCEPTION 'Operational account required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO task_row FROM public.tasks WHERE id = p_task_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Task not found' USING ERRCODE = 'P0002'; END IF;
  IF task_row.status <> 'for_review' THEN RAISE EXCEPTION 'Task is not awaiting review' USING ERRCODE = '22023'; END IF;

  SELECT * INTO submission FROM public.task_submissions
  WHERE task_id = p_task_id ORDER BY version DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No review submission exists' USING ERRCODE = '22023'; END IF;

  v_wf_tok := public.wf_current_entity_token('task_submission', p_task_id::text, caller);

  IF NOT v_syncing AND v_wf_tok IS NOT NULL THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'return' END,
      COALESCE(p_feedback, '')
    );
    SELECT * INTO task_row FROM public.tasks WHERE id = p_task_id;
    RETURN task_row;
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND public.wf_has_active_instance('task_submission', p_task_id::text) THEN
    RAISE EXCEPTION 'This task is currently waiting on another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF submission.submitter_id = caller THEN
    office_finalization := task_row.review_route_mode = 'organization_default'
      AND task_row.reviewer_id = caller AND public.is_office_output_reviewer(task_row.org_id, caller);
    IF NOT COALESCE(office_finalization, false) THEN
      RAISE EXCEPTION 'You cannot review your own submission' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.projects WHERE id = task_row.linked_project_id AND project_lead_id IS NOT NULL)
       AND (caller IS DISTINCT FROM eflow_project.reviewer(task_row.id, submission.submitter_id) OR caller = submission.submitter_id) THEN
      RAISE EXCEPTION 'Only the current independent project reviewer may decide this task' USING ERRCODE = '42501';
    END IF;
    IF NOT (task_row.reviewer_id = caller OR task_row.backup_reviewer_id = caller) THEN
      RAISE EXCEPTION 'Only the assigned reviewer may decide this submission' USING ERRCODE = '42501';
    END IF;
  END IF;

  next_status := CASE
    WHEN p_approve AND eflow_work_clearance.cash_open(p_task_id, NULL) THEN 'for_review'
    WHEN p_approve THEN 'completed'
    ELSE 'changes_requested'
  END;

  decision_hash := CASE WHEN p_approve THEN encode(
    extensions.digest(
      p_task_id::text || ':' || submission.id::text || ':' || caller::text || ':' || clock_timestamp()::text,
      'sha256'
    ), 'hex'
  ) ELSE NULL END;

  PERFORM set_config('eflow.allow_status_write', 'on', true);
  PERFORM set_config('eflow.review_decision_authorized', 'on', true);

  UPDATE public.tasks
  SET status = next_status,
      percent_complete = CASE WHEN next_status = 'completed' THEN 100 ELSE 99 END,
      feedback = NULLIF(btrim(p_feedback), ''),
      rejection_note = CASE WHEN p_approve THEN rejection_note ELSE NULLIF(btrim(p_feedback), '') END,
      rejected_at = CASE WHEN p_approve THEN rejected_at ELSE now() END,
      audit_hash = COALESCE(decision_hash, audit_hash),
      last_activity_at = now()
  WHERE id = p_task_id
  RETURNING * INTO task_row;

  PERFORM set_config('eflow.review_decision_authorized', 'off', true);
  PERFORM set_config('eflow.allow_status_write', 'off', true);

  UPDATE public.task_submissions
  SET status = CASE WHEN p_approve THEN 'approved' ELSE 'changes_requested' END,
      decided_by = caller,
      decided_by_name = COALESCE(caller_name, 'Reviewer'),
      decision_feedback = NULLIF(btrim(p_feedback), ''),
      decided_at = now()
  WHERE id = submission.id;

  IF p_approve AND next_status = 'for_review' THEN
    PERFORM eflow_work_clearance.record_acceptance(p_task_id, NULL, submission.id, submission.note, '[]');
  END IF;

  INSERT INTO public.task_status_history (task_id, from_status, to_status, actor_id, actor_name, note)
  VALUES (p_task_id, 'for_review', next_status, caller, COALESCE(caller_name, 'Reviewer'), NULLIF(btrim(p_feedback), ''));

  INSERT INTO public.task_activities (task_id, type, content, actor_id, actor_name)
  VALUES (
    p_task_id, next_status,
    COALESCE(NULLIF(btrim(p_feedback), ''), CASE WHEN p_approve THEN 'Review approved' ELSE 'Changes requested' END),
    caller, COALESCE(caller_name, 'Reviewer')
  );

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, reason, before_data, after_data, org_id)
  VALUES (
    caller, COALESCE(caller_name, 'Reviewer'), 'task', p_task_id::text,
    'task.transition.' || next_status, NULLIF(btrim(p_feedback), ''),
    jsonb_build_object('status', 'for_review', 'submissionId', submission.id),
    jsonb_build_object(
      'status', next_status, 'auditHash', decision_hash,
      'performedBy', submission.submitter_id, 'finalizedBy', caller, 'officeId', task_row.org_id,
      'authority', CASE WHEN v_syncing OR v_wf_tok IS NOT NULL THEN 'Approval flow reviewer' ELSE 'Assigned reviewer' END
    ),
    task_row.org_id
  );

  FOR recipient_id IN
    SELECT DISTINCT recipient.user_id
    FROM unnest(ARRAY[task_row.assigned_to, submission.submitter_id, task_row.recommendation_lead_id]) AS recipient(user_id)
    WHERE recipient.user_id IS NOT NULL AND recipient.user_id <> caller
  LOOP
    INSERT INTO public.notifications (user_id, type, title, message, task_id, task_title, actor_id, actor_name, status_from, status_to, reason)
    VALUES (
      recipient_id,
      CASE WHEN next_status = 'completed' THEN 'completed' ELSE 'status_change' END,
      CASE WHEN next_status = 'completed' THEN 'Task approved' WHEN p_approve THEN 'Work accepted — financial clearance required' ELSE 'Changes requested' END,
      CASE WHEN p_approve THEN 'Your work on "' || task_row.title || '" was approved.' ELSE 'Changes were requested for "' || task_row.title || '".' END,
      p_task_id, task_row.title, caller, COALESCE(caller_name, 'Reviewer'), 'for_review', next_status, COALESCE(NULLIF(btrim(p_feedback), ''), '')
    );
  END LOOP;

  RETURN task_row;
END;
$$;

-- Add wf_has_active_instance guard to eflow_m7.decide_work
CREATE OR REPLACE FUNCTION eflow_m7.decide_work(p_proposal uuid, p_request uuid, p_approve boolean, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  work eflow_m7.work_proposals;
  actor uuid := auth.uid();
  note text := NULLIF(btrim(p_note), '');
  progress integer;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  IF actor IS NULL OR p_request IS NULL OR p_approve IS NULL OR (NOT p_approve AND note IS NULL) OR length(note) > 3000 THEN
    RAISE EXCEPTION 'Choose a review decision and enter a reason for requested changes' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO work FROM eflow_m7.work_proposals WHERE id = p_proposal;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current assigned review required' USING ERRCODE = '42501'; END IF;

  IF work.node_id IS NOT NULL THEN
    v_wf_tok := public.wf_current_entity_token('subtask_submission', work.node_id::text, actor);
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND work.state = 'pending' THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'return' END,
      COALESCE(note, '')
    );
    SELECT * INTO work FROM eflow_m7.work_proposals WHERE id = p_proposal;
    RETURN to_jsonb(work);
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND work.node_id IS NOT NULL
     AND public.wf_has_active_instance('subtask_submission', work.node_id::text) THEN
    RAISE EXCEPTION 'This subtask output is currently waiting on another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL THEN
    IF NOT (
      (work.state = 'pending' AND eflow_m7.work_reviewer(work.root_id, work.node_id, work.author_id, work.kind) = actor)
      OR (work.state <> 'pending' AND work.reviewer_id = actor)
    ) THEN
      RAISE EXCEPTION 'Current assigned review required' USING ERRCODE = '42501';
    END IF;
    IF NOT COALESCE(eflow_r7.read_root(work.root_id), false) OR NOT eflow_r3.eligible(actor) THEN
      RAISE EXCEPTION 'Current assigned review required' USING ERRCODE = '42501';
    END IF;
  END IF;

  PERFORM eflow_r7.lock_impact(work.root_id);
  PERFORM 1 FROM public.tasks WHERE id = work.root_id FOR UPDATE;
  PERFORM 1 FROM public.personal_tasks WHERE id = work.root_id FOR UPDATE;
  SELECT * INTO work FROM eflow_m7.work_proposals WHERE id = p_proposal FOR UPDATE;

  IF work.author_id = actor THEN RAISE EXCEPTION 'Independent Lead review required' USING ERRCODE = '42501'; END IF;

  IF work.decision_request = p_request THEN
    IF work.state IS DISTINCT FROM (CASE WHEN p_approve THEN 'approved' ELSE 'changes_requested' END)
       OR work.decision_note IS DISTINCT FROM note THEN
      RAISE EXCEPTION 'Review request terms changed' USING ERRCODE = '23505';
    END IF;
    RETURN to_jsonb(work);
  END IF;

  IF work.state <> 'pending' OR NOT eflow_m7.work_scope_open(work.root_id, work.node_id) THEN
    RAISE EXCEPTION 'Review access or work state changed' USING ERRCODE = '42501';
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND (
    eflow_m7.work_reviewer(work.root_id, work.node_id, work.author_id, work.kind) IS DISTINCT FROM actor
    OR work.submitted_as_lead IS DISTINCT FROM eflow_m7.is_subtask_lead(work.root_id, work.node_id, work.author_id)
  ) THEN
    RAISE EXCEPTION 'Review access or work state changed' USING ERRCODE = '42501';
  END IF;

  IF work.reviewer_id IS DISTINCT FROM actor THEN
    UPDATE eflow_m7.work_proposals SET reviewer_id = actor WHERE id = work.id RETURNING * INTO work;
    PERFORM eflow_m7.log_proposal(work, 'work.proposal_rerouted');
  END IF;

  IF p_approve THEN
    IF work.baseline IS DISTINCT FROM eflow_m7.work_baseline(work.root_id, work.node_id) THEN
      RAISE EXCEPTION 'Work changed after submission. Return it for a current update.' USING ERRCODE = '40001';
    END IF;
    PERFORM eflow_m7.check_proposal_files(work.terms, work.author_id, work.root_id, work.node_id, work.id);
    INSERT INTO eflow_m7.applying_work_proposal VALUES (txid_current(), work.id) ON CONFLICT DO NOTHING;
    progress := (work.terms->>'progress')::integer;

    IF EXISTS (SELECT 1 FROM public.personal_tasks WHERE id = work.root_id) THEN
      PERFORM eflow_r7.command(
        work.root_id, (work.baseline->>'revision')::integer, work.id,
        CASE WHEN work.kind = 'completion' AND work.submitted_as_lead THEN 'submit' ELSE 'progress' END,
        jsonb_build_object('id', work.node_id, 'note', work.terms->>'note',
          'progress', COALESCE(progress, (SELECT s.percent_complete FROM public.personal_subtasks s WHERE s.id = work.node_id)))
      );
    ELSIF work.kind = 'completion' AND work.submitted_as_lead THEN
      PERFORM eflow_r7.complete_subitem(work.node_id, jsonb_build_object('id', work.id, 'note', work.terms->>'note'));
    ELSIF work.node_id IS NULL THEN
      PERFORM public.submit_task_progress(work.root_id, progress, NULL, work.terms->>'blocker', work.terms->>'next_step', work.terms->>'note', NULL, NULL);
    ELSIF progress IS NOT NULL THEN
      PERFORM public.save_subtask_progress(work.node_id, progress, NULL, work.terms->>'blocker', work.terms->>'next_step', work.terms->>'note', NULL, NULL);
    ELSE
      PERFORM public.save_subtask_work_update(
        work.node_id,
        CASE WHEN NULLIF(btrim(work.terms->>'blocker'), '') IS NULL THEN 'in_progress' ELSE 'stuck' END,
        work.terms->>'blocker', work.terms->>'note', work.terms->>'next_step', NULL, NULL
      );
    END IF;
  END IF;

  UPDATE eflow_m7.work_proposals
  SET state = CASE WHEN p_approve THEN 'approved' ELSE 'changes_requested' END,
      decided_at = clock_timestamp(),
      decision_note = note,
      decision_request = p_request
  WHERE id = work.id
  RETURNING * INTO work;

  PERFORM eflow_m7.log_proposal(work, CASE WHEN p_approve THEN 'work.proposal_approved' ELSE 'work.proposal_changes_requested' END);

  INSERT INTO public.notifications(user_id, type, title, message, task_id, actor_id, work_node_id, entity_type, project_id)
  SELECT work.author_id, 'status_change', CASE WHEN p_approve THEN 'Work update accepted' ELSE 'Changes requested' END,
    'Open the work to see the Lead decision.', work.root_id, actor, work.node_id,
    CASE WHEN EXISTS (SELECT 1 FROM public.personal_tasks WHERE id = work.root_id) THEN 'm7_personal_work_proposal' ELSE 'm7_work_proposal' END,
    (SELECT project_id FROM public.personal_tasks WHERE id = work.root_id);

  RETURN to_jsonb(work);
END;
$$;

-- Fix eflow_r7.complete_subitem so multi-stage subtask_review_flow is NEVER skipped on direct Task Lead completion
CREATE OR REPLACE FUNCTION eflow_r7.complete_subitem(p_subtask_id uuid, p_completion jsonb)
RETURNS public.subtasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  root_id uuid;
  r jsonb;
  s public.subtasks;
  t public.tasks;
  v_request uuid;
  previous_status text;
  terms jsonb;
  receipt eflow_r7.receipts;
  name text;
  attachment jsonb;
  files jsonb := COALESCE(p_completion->'attachments', '[]'::jsonb);
  note text := btrim(COALESCE(p_completion->>'note', ''));
  index integer := 0;
  previous_flag text;
  v_applying_proposal boolean := false;
  v_wf_first_node_id uuid := NULL;
  v_wf_first_role text := NULL;
  v_has_subsequent_role_step boolean := false;
  v_wf_reviewer uuid := NULL;
  v_prop eflow_m7.work_proposals;
  v_proj_uuid uuid := NULL;
BEGIN
  PERFORM eflow_r3.actor();
  SELECT task_id INTO root_id FROM public.subtasks WHERE id = p_subtask_id;
  IF root_id IS NULL THEN RAISE EXCEPTION 'Subitem unavailable' USING ERRCODE = '42501'; END IF;

  v_request := (p_completion->>'id')::uuid;
  v_applying_proposal := EXISTS (
    SELECT 1 FROM eflow_m7.applying_work_proposal a
    JOIN eflow_m7.work_proposals w ON w.id = a.proposal_id
    WHERE a.tx = txid_current() AND w.id = v_request AND w.node_id = p_subtask_id AND w.kind = 'completion'
  );

  r := eflow_r7.root(root_id);
  IF NOT v_applying_proposal AND r IS NOT NULL AND NOT COALESCE(eflow_r7.read_root(root_id), false) THEN
    RAISE EXCEPTION 'Current work access required' USING ERRCODE = '42501';
  END IF;

  PERFORM eflow_r7.lock_impact(root_id);
  IF r IS NOT NULL AND (r->>'project') IS NOT NULL THEN
    PERFORM 1 FROM public.projects WHERE id = (r->>'project')::uuid FOR UPDATE;
  END IF;
  PERFORM eflow_r7.lock_completion(root_id);

  SELECT * INTO t FROM public.tasks WHERE id = root_id AND deleted_at IS NULL FOR UPDATE;
  SELECT * INTO s FROM public.subtasks WHERE id = p_subtask_id AND task_id = root_id FOR UPDATE;
  IF t.id IS NULL OR s.id IS NULL THEN
    RAISE EXCEPTION 'Subitem unavailable' USING ERRCODE = '42501';
  END IF;

  IF NOT v_applying_proposal AND r IS NOT NULL AND (
    NOT eflow_m7.node_activated(root_id, p_subtask_id)
    OR t.assigned_to IS DISTINCT FROM caller
    OR s.lead_id IS DISTINCT FROM caller
  ) THEN
    RAISE EXCEPTION 'Submit this subtask for review through the configured approval flow' USING ERRCODE = '42501';
  END IF;

  previous_status := s.status;
  IF v_request IS NULL OR jsonb_typeof(files) <> 'array' OR jsonb_array_length(files) > 10 OR length(note) > 3000
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_completion) k WHERE k NOT IN ('id', 'note', 'attachments')) THEN
    RAISE EXCEPTION 'Invalid completion details' USING ERRCODE = '22023';
  END IF;

  terms := jsonb_build_object('command', 'complete_subitem', 'payload', p_completion, 'subtask', p_subtask_id);
  SELECT * INTO receipt FROM eflow_r7.receipts q WHERE q.actor_id = caller AND q.request_id = v_request;
  IF FOUND THEN
    IF receipt.root_id <> root_id OR receipt.payload <> terms THEN
      RAISE EXCEPTION 'Completion request terms changed' USING ERRCODE = '22023';
    END IF;
    RETURN s;
  END IF;

  IF NOT v_applying_proposal THEN
    IF r IS NOT NULL THEN
      IF NOT COALESCE((eflow_r7.operation_capabilities(root_id, p_subtask_id)->'submit'->>'allowed')::boolean, false) THEN
        RAISE EXCEPTION 'Only a current subitem lead or task lead may complete this step; finish earlier and child steps first' USING ERRCODE = '42501';
      END IF;
    ELSIF NOT COALESCE(public.can_manage_subtasks(root_id, caller) OR s.assigned_to = caller OR s.lead_id = caller, false) THEN
      RAISE EXCEPTION 'Current task or subitem lead required' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF t.status NOT IN ('todo', 'in_progress', 'changes_requested') OR s.status = 'completed' THEN
    RAISE EXCEPTION 'This work is closed or already completed' USING ERRCODE = '22023';
  END IF;
  IF s.dependency_ids IS NULL AND NOT s.is_standalone AND EXISTS (
    SELECT 1 FROM public.subtasks c
    WHERE c.task_id = root_id AND c.parent_subtask_id IS NOT DISTINCT FROM s.parent_subtask_id
      AND c.sibling_order < s.sibling_order AND NOT c.is_standalone AND c.status <> 'completed'
  ) THEN
    RAISE EXCEPTION 'Complete earlier ordered steps first' USING ERRCODE = '22023';
  END IF;
  PERFORM eflow_r7.require_completed_descendants(root_id, p_subtask_id);

  IF NOT v_applying_proposal THEN
    FOR attachment IN SELECT value FROM jsonb_array_elements(files) LOOP
      IF jsonb_typeof(attachment) <> 'object'
         OR COALESCE(attachment->>'filePath', '') NOT LIKE 'subtasks/' || p_subtask_id::text || '/' || v_request::text || '/%'
         OR length(COALESCE(attachment->>'fileName', '')) NOT BETWEEN 1 AND 255
         OR COALESCE((attachment->>'fileSize')::bigint, 0) NOT BETWEEN 1 AND 26214400
         OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'task-attachments' AND o.name = attachment->>'filePath' AND o.owner_id = caller::text) THEN
        RAISE EXCEPTION 'Completion attachment does not belong to this request' USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END IF;

  v_proj_uuid := COALESCE(t.linked_project_id, public.wf_safe_uuid(t.project_id));

  IF NOT v_applying_proposal AND current_setting('app.wf_syncing_domain', true) IS DISTINCT FROM '1' THEN
    SELECT n.id, n.target_role_key
      INTO v_wf_first_node_id, v_wf_first_role
    FROM public.workflow_blueprints b
    JOIN public.workflow_versions v ON v.blueprint_id = b.id AND v.status = 'published'
    JOIN public.workflow_nodes snode ON snode.version_id = v.id AND snode.node_type = 'start'
    JOIN public.workflow_edges e ON e.source_node_id = snode.id AND e.edge_type NOT IN ('return_for_revision', 'reject')
    JOIN public.workflow_nodes n ON n.id = e.target_node_id AND n.node_type = 'role_step'
    WHERE b.workflow_key = 'subtask_review_flow' AND b.is_active IS TRUE
    ORDER BY e.priority ASC
    LIMIT 1;

    -- Check if there is a 2nd approval stage after Stage 1 (multi-stage flow must NEVER be skipped!)
    IF v_wf_first_node_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.workflow_edges e2
        JOIN public.workflow_nodes n2 ON n2.id = e2.target_node_id
        WHERE e2.source_node_id = v_wf_first_node_id
          AND e2.edge_type NOT IN ('return_for_revision', 'reject')
          AND n2.node_type = 'role_step'
      ) INTO v_has_subsequent_role_step;
    END IF;

    IF v_wf_first_role IS NOT NULL AND (
      v_wf_first_role NOT IN ('nearest_lead', 'subtask_lead', 'task_lead')
      OR v_has_subsequent_role_step
    ) THEN
      SELECT a.user_id INTO v_wf_reviewer
      FROM public.wf_resolve_published_first_assignees(
        'subtask_review_flow', 'subtask_submission', p_subtask_id::text,
        t.org_id, v_proj_uuid, caller,
        jsonb_build_object('subtask_id', p_subtask_id, 'task_id', root_id, 'kind', 'completion')
      ) a
      WHERE a.user_id IS DISTINCT FROM caller
      LIMIT 1;

      IF v_wf_reviewer IS NOT NULL THEN
        INSERT INTO eflow_m7.work_proposals(
          id, root_id, node_id, author_id, reviewer_id, kind, submitted_as_lead, terms, baseline, supersedes
        )
        VALUES (
          v_request, root_id, p_subtask_id, caller, v_wf_reviewer, 'completion', true,
          jsonb_build_object('note', COALESCE(NULLIF(note, ''), 'Submitted subtask output for review.'), 'attachments', files),
          eflow_m7.work_baseline(root_id, p_subtask_id), NULL
        )
        ON CONFLICT (id) DO NOTHING
        RETURNING * INTO v_prop;

        IF v_prop.id IS NOT NULL THEN
          PERFORM eflow_m7.log_proposal(v_prop, 'work.proposed');
        END IF;

        PERFORM public.wf_sync_entity_instance_start(
          'subtask_review_flow', 'subtask_submission', p_subtask_id::text,
          COALESCE(s.title, 'Subtask Output'), t.org_id, v_proj_uuid, caller,
          jsonb_build_object('subtask_id', p_subtask_id, 'task_id', root_id, 'proposal_id', v_request, 'kind', 'completion')
        );

        INSERT INTO eflow_r7.receipts VALUES (caller, v_request, root_id, terms, to_jsonb(s))
        ON CONFLICT DO NOTHING;
        RETURN s;
      END IF;
    END IF;
  END IF;

  IF eflow_work_clearance.cash_open(root_id, p_subtask_id) THEN
    PERFORM eflow_work_clearance.record_acceptance(root_id, p_subtask_id, v_request, note, files);
    INSERT INTO eflow_r7.receipts VALUES (caller, v_request, root_id, terms, to_jsonb(s)) ON CONFLICT DO NOTHING;
    RETURN s;
  END IF;

  SELECT full_name INTO name FROM public.profiles WHERE id = caller;
  INSERT INTO eflow_r7.mutations VALUES (txid_current(), caller, root_id) ON CONFLICT DO NOTHING;
  previous_flag := COALESCE(current_setting('eflow.subtask_workflow_authorized', true), 'off');
  PERFORM set_config('eflow.subtask_workflow_authorized', 'on', true);
  UPDATE public.subtasks
  SET status = 'completed', is_completed = true, percent_complete = 100,
      completed_by = caller, completed_at = now(), reviewer_id = NULL, latest_submission_id = NULL
  WHERE id = p_subtask_id
  RETURNING * INTO s;
  PERFORM set_config('eflow.subtask_workflow_authorized', previous_flag, true);

  INSERT INTO public.subtask_progress_updates(id, subtask_id, task_id, author_id, author_name, percent_complete, blocker_category, note, attachment_path, attachment_name)
  VALUES (v_request, s.id, root_id, caller, COALESCE(name, 'User'), 100, 'None', 'Completed subitem.' || CASE WHEN note = '' THEN '' ELSE E'\n' || note END, files->0->>'filePath', files->0->>'fileName')
  ON CONFLICT DO NOTHING;

  FOR attachment IN SELECT value FROM jsonb_array_elements(files) LOOP
    IF index > 0 THEN
      INSERT INTO public.subtask_progress_updates(subtask_id, task_id, author_id, author_name, percent_complete, blocker_category, note, attachment_path, attachment_name)
      VALUES (s.id, root_id, caller, COALESCE(name, 'User'), 100, 'None', 'Additional completion attachment', attachment->>'filePath', attachment->>'fileName');
    END IF;
    index := index + 1;
  END LOOP;

  INSERT INTO public.task_activities(task_id, type, content, actor_id, actor_name)
  VALUES (root_id, 'subtask_completed', COALESCE(name, 'User') || ' completed subitem "' || s.title || '"', caller, COALESCE(name, 'User'));

  INSERT INTO public.audit_events(actor_id, actor_name, entity_type, entity_id, action, before_data, after_data, org_id)
  VALUES (
    caller, COALESCE(name, 'User'), 'subtask', s.id::text,
    CASE WHEN v_applying_proposal THEN 'subtask.completed_after_lead_review' ELSE 'subtask.completed_directly' END,
    jsonb_build_object('status', previous_status),
    jsonb_build_object('status', 'completed', 'request', v_request),
    t.org_id
  );

  INSERT INTO eflow_r7.receipts VALUES (caller, v_request, root_id, terms, to_jsonb(s)) ON CONFLICT DO NOTHING;
  RETURN s;
END;
$$;

-- Prevent direct Head complete_project from bypassing project_closeout_seal Stage 1 (e.g., Accounting Clearance)
CREATE OR REPLACE FUNCTION public.complete_project(p_project_id uuid, p_note text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  project_row public.projects;
  v_readiness jsonb;
  v_closeout jsonb;
  v_actor_name text;
  v_notify_id uuid;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
  v_has_independent_stage1 boolean := false;
BEGIN
  SELECT * INTO project_row FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF project_row.id IS NULL THEN RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002'; END IF;
  IF project_row.status = 'completed' THEN RETURN; END IF;
  IF project_row.status = 'archived' THEN RAISE EXCEPTION 'This project is already archived' USING ERRCODE = '22023'; END IF;

  v_wf_tok := public.wf_current_entity_token('project_closeout', p_project_id::text, auth.uid());

  IF NOT v_syncing AND v_wf_tok IS NOT NULL THEN
    PERFORM public.wf_advance_token(v_wf_tok, 'approve', COALESCE(btrim(p_note), ''));
    RETURN;
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND EXISTS (
    SELECT 1 FROM public.workflow_instances wi
    WHERE wi.entity_type = 'project_closeout' AND wi.entity_id = p_project_id::text AND wi.status = 'in_progress'
  ) THEN
    RAISE EXCEPTION 'This project closeout is currently awaiting another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  -- Prevent Head from bypassing configured Stage 1 (e.g., Accounting Clearance) when no closeout instance was completed
  IF NOT v_syncing AND NOT EXISTS (
    SELECT 1 FROM public.workflow_instances wi
    WHERE wi.entity_type = 'project_closeout' AND wi.entity_id = p_project_id::text AND wi.status = 'completed'
  ) THEN
    SELECT EXISTS (
      SELECT 1 FROM public.wf_resolve_published_first_assignees(
        'project_closeout_seal', 'project_closeout', p_project_id::text,
        project_row.org_id, project_row.id, auth.uid(),
        jsonb_build_object('project_id', project_row.id)
      ) a
      WHERE a.user_id IS DISTINCT FROM auth.uid()
    ) INTO v_has_independent_stage1;

    IF v_has_independent_stage1 THEN
      RAISE EXCEPTION 'Submit Project Closeout for clearance first so the configured approval flow (such as Accounting Clearance) completes before marking the project complete.' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT v_syncing AND NOT public.phase2_is_office_head(auth.uid(), project_row.org_id) THEN
    RAISE EXCEPTION 'Only the configured closeout approver or appointed Head can approve project completion' USING ERRCODE = '42501';
  END IF;

  v_readiness := public.project_completion_readiness_internal(p_project_id);
  IF NOT COALESCE((v_readiness->>'canComplete')::boolean, false)
     OR jsonb_array_length(COALESCE(v_readiness->'blockers', '[]'::jsonb)) > 0 THEN
    RAISE EXCEPTION 'Project closeout is blocked: %',
      COALESCE(v_readiness->'blockers'->0->>'title', 'Resolve all completion requirements first')
      USING ERRCODE = '22023', DETAIL = COALESCE(v_readiness->'blockers', '[]'::jsonb)::text;
  END IF;

  v_closeout := eflow_project.financial_closeout_summary(p_project_id);
  IF ROUND(COALESCE((v_closeout->>'unreturnedBalance')::numeric, 0) * 100) <> 0
     OR ROUND(COALESCE((v_closeout->>'unusedTaskAllocations')::numeric, 0) * 100) <> 0
     OR ROUND(COALESCE((v_closeout->>'outstandingAdvances')::numeric, 0) * 100) <> 0
     OR ROUND(COALESCE((v_closeout->>'totalCertifiedBudget')::numeric, 0) * 100)
        <> ROUND((COALESCE((v_closeout->>'actualSpent')::numeric, 0)
                + COALESCE((v_closeout->>'returnedToOfficeBudget')::numeric, 0)) * 100) THEN
    RAISE EXCEPTION 'Cannot complete project until all unused project funding is manually returned to the Office Budget (₱% unreturned).',
      to_char(COALESCE((v_closeout->>'unreturnedBalance')::numeric, 0), 'FM999,999,999,990.00')
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(full_name, 'Approver') INTO v_actor_name FROM public.profiles WHERE id = auth.uid();

  v_closeout := v_closeout || jsonb_build_object(
    'status', 'completed', 'completedAt', now(), 'capturedAt', now(),
    'capturedStage', 'completed', 'capturedBy', auth.uid(), 'capturedByName', v_actor_name
  );

  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '1', true);
  PERFORM pg_catalog.set_config('eflow.updating_closeout_snapshot', '1', true);
  UPDATE public.projects
  SET status = 'completed',
      financial_closeout_snapshot = v_closeout,
      completion_review_status = CASE WHEN completion_review_status = 'requested' THEN 'approved' ELSE completion_review_status END,
      completion_reviewed_by = CASE WHEN completion_review_status = 'requested' THEN auth.uid() ELSE completion_reviewed_by END,
      completion_reviewed_at = CASE WHEN completion_review_status = 'requested' THEN now() ELSE completion_reviewed_at END,
      updated_at = now()
  WHERE id = p_project_id;
  PERFORM pg_catalog.set_config('eflow.updating_closeout_snapshot', '', true);
  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '', true);

  INSERT INTO public.audit_events(actor_id, actor_name, entity_type, entity_id, action, reason, before_data, after_data, org_id)
  VALUES (
    auth.uid(), v_actor_name, 'project', p_project_id::text, 'project.completed', NULLIF(btrim(p_note), ''),
    jsonb_build_object('status', project_row.status, 'completionReviewStatus', project_row.completion_review_status),
    jsonb_build_object(
      'status', 'completed',
      'completionReviewStatus', CASE WHEN project_row.completion_review_status = 'requested' THEN 'approved' ELSE project_row.completion_review_status END,
      'financialCloseout', v_closeout
    ),
    project_row.org_id
  );

  FOR v_notify_id IN
    SELECT DISTINCT uid FROM unnest(ARRAY[project_row.project_lead_id, project_row.created_by, project_row.completion_requested_by]) uid
    WHERE uid IS NOT NULL AND uid <> auth.uid()
  LOOP
    INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name)
    VALUES (
      v_notify_id, 'completed', 'Project marked complete',
      v_actor_name || ' approved completion for "' || project_row.title || '".',
      project_row.id, project_row.org_id, auth.uid(), v_actor_name
    );
  END LOOP;
END;
$$;

-- Allow Office Head (as well as Project Lead) to initiate project closeout review when Stage 1 is independent (e.g., Accounting Clearance)
CREATE OR REPLACE FUNCTION public.request_project_completion_review(p_project_id uuid, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_lead_name text;
  v_reviewer_id uuid;
  p public.projects;
  v_readiness jsonb;
  v_wf_inst_id uuid := NULL;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO p FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002'; END IF;

  IF NOT (eflow_project.lead(p.id, v_uid) OR public.phase2_is_office_head(v_uid, p.org_id)) THEN
    RAISE EXCEPTION 'Only the appointed Project Lead or Office Head can submit this project for closeout review' USING ERRCODE = '42501';
  END IF;
  IF p.status <> 'active' THEN RAISE EXCEPTION 'Only active projects can be submitted for completion review' USING ERRCODE = '22023'; END IF;
  IF p.completion_review_status = 'requested' THEN RETURN public.project_completion_readiness_internal(p.id); END IF;
  IF char_length(COALESCE(btrim(p_note), '')) > 2000 THEN RAISE EXCEPTION 'Completion review note may contain up to 2,000 characters' USING ERRCODE = '22023'; END IF;

  v_readiness := public.project_completion_readiness_internal(p.id);
  IF COALESCE((v_readiness->>'workBlockersCount')::integer, 0) > 0 THEN
    RAISE EXCEPTION 'Resolve all open tasks, subtasks, and financial settlement items before requesting completion review'
      USING ERRCODE = '22023', DETAIL = (v_readiness->'blockers')::text;
  END IF;

  SELECT a.user_id INTO v_reviewer_id
  FROM public.wf_resolve_published_first_assignees(
    'project_closeout_seal', 'project_closeout', p.id::text, p.org_id, p.id, v_uid,
    jsonb_build_object('project_id', p.id)
  ) a
  WHERE a.user_id IS DISTINCT FROM v_uid
  LIMIT 1;

  IF v_reviewer_id IS NULL THEN
    IF public.phase2_is_office_head(v_uid, p.org_id) THEN
      RAISE EXCEPTION 'No separate Stage 1 closeout reviewer is configured — you may mark this project complete directly.' USING ERRCODE = '22023';
    END IF;
    SELECT head_user_id INTO v_reviewer_id FROM public.organizations WHERE id = p.org_id;
  END IF;

  IF v_reviewer_id IS NULL THEN RAISE EXCEPTION 'No active approver is assigned to review this project closeout' USING ERRCODE = '22023'; END IF;

  SELECT COALESCE(full_name, 'Project Lead') INTO v_lead_name FROM public.profiles WHERE id = v_uid;

  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '1', true);
  UPDATE public.projects
  SET completion_review_status = 'requested',
      completion_requested_by = v_uid,
      completion_requested_at = now(),
      completion_request_note = NULLIF(btrim(COALESCE(p_note, '')), ''),
      completion_review_feedback = NULL,
      updated_at = now()
  WHERE id = p.id;
  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '', true);

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, reason, after_data, org_id)
  VALUES (
    v_uid, v_lead_name, 'project', p.id::text, 'project.completion_review_requested',
    NULLIF(btrim(COALESCE(p_note, '')), ''),
    jsonb_build_object('completionReviewStatus', 'requested'),
    p.org_id
  );

  v_wf_inst_id := public.wf_sync_entity_instance_start(
    'project_closeout_seal', 'project_closeout', p.id::text,
    'Project Closeout: ' || p.title, p.org_id, p.id, v_uid,
    jsonb_build_object('project_id', p.id)
  );

  IF v_wf_inst_id IS NULL THEN
    INSERT INTO public.notifications (
      user_id, type, title, message, project_id, org_id, actor_id, actor_name, entity_type, reason
    )
    VALUES (
      v_reviewer_id, 'approval_needed', 'Project completion review requested',
      v_lead_name || ' submitted "' || p.title || '" for closeout approval before marking complete, archiving, and sealing.',
      p.id, p.org_id, v_uid, v_lead_name, 'project_completion_review', NULLIF(btrim(COALESCE(p_note, '')), '')
    );
  END IF;

  RETURN public.project_completion_readiness_internal(p.id);
END;
$$;

-- 9. Fix wf_restore_default_flow (all 5 valid action_hook names + clean Task Cash Request & Office Petty Cash defaults)
CREATE OR REPLACE FUNCTION public.wf_restore_default_flow(p_blueprint_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_bp public.workflow_blueprints;
  v_next_num int;
  v_new_ver_id uuid;
  n_start uuid;
  n_step1 uuid;
  n_step2 uuid;
  n_ok uuid;
  n_rej uuid;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Admin can restore default approval flows.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = p_blueprint_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval flow not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_bp.workflow_key NOT IN (
    'subtask_review_flow', 'task_review_flow', 'project_opening_approval',
    'project_funding_approval', 'project_closeout_seal',
    'cash_advance_approval', 'office_petty_cash_flow'
  ) THEN
    RAISE EXCEPTION 'Only built-in LEDIPO system flows have a factory default template.' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(max(version_number), 0) + 1 INTO v_next_num
  FROM public.workflow_versions WHERE blueprint_id = v_bp.id;

  INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, created_by)
  VALUES (v_bp.id, v_next_num, 'draft', 'TB', v_actor)
  RETURNING id INTO v_new_ver_id;

  IF v_bp.workflow_key = 'subtask_review_flow' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start_subtask', 'Subtask Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'nearest_lead_review', 'Nearest Work Lead Review', 'role_step', 'nearest_lead', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'subtask_verified', 'Subtask Verified', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'approve_subtask_output', 260, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit output', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Approve subtask', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20);

  ELSIF v_bp.workflow_key = 'task_review_flow' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Work Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_review', 'Office Head Review', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Completed & Verified', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'complete_work_item', 260, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit for review', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Approve work', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Request changes', 20);

  ELSIF v_bp.workflow_key = 'project_opening_approval' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start_opening', 'Project Plan Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_opening_review', 'Office Head Approval', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 48, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'project_opened', 'Project Opened', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'approve_project_opening', 140, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'opening_rejected', 'Declined', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
    RETURNING id INTO n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit project', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Approve opening', 10),
      (v_new_ver_id, n_step1, n_rej, 'reject', 'Decline', 20),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 30);

  ELSIF v_bp.workflow_key = 'project_funding_approval' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start_funding', 'Funding Request Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_certify', 'Accounting Fund Certification', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'funding_certified', 'Funding Certified', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'certify_project_funding', 140, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'funding_rejected', 'Rejected', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
    RETURNING id INTO n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Request funding', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Certify funds', 10),
      (v_new_ver_id, n_step1, n_rej, 'reject', 'Decline', 20),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 30);

  ELSIF v_bp.workflow_key = 'project_closeout_seal' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Closeout Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_clearance', 'Accounting Clearance', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 200)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_closeout', 'Office Head Sign-off', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 48, 260, 360)
    RETURNING id INTO n_step2;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Archived & Ready to Seal', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'archive_and_seal_project', 260, 520)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit closeout', 10),
      (v_new_ver_id, n_step1, n_step2, 'approve', 'Clear financials', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20),
      (v_new_ver_id, n_step2, n_ok, 'approve', 'Finalize & Archive', 10),
      (v_new_ver_id, n_step2, n_start, 'return_for_revision', 'Send back', 20);

  ELSIF v_bp.workflow_key = 'cash_advance_approval' THEN
    -- Direct to Accounting Staff (task budget is already approved by Office Head)
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Cash Request Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_release', 'Accounting Verification', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Approved for Release', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'release_cash_and_post_ledger', 140, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'rejected', 'Rejected', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
    RETURNING id INTO n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit request', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Approve & Schedule', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20),
      (v_new_ver_id, n_step1, n_rej, 'reject', 'Reject', 30);

  ELSIF v_bp.workflow_key = 'office_petty_cash_flow' THEN
    -- Clean 1-stage Office Head authorization before Accounting physical release (zero double-click theater!)
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Petty Cash Request', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_endorse', 'Office Head Approval', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Approved for Release', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'release_cash_and_post_ledger', 140, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'rejected', 'Declined', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
    RETURNING id INTO n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit request', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Approve for Release', 10),
      (v_new_ver_id, n_step1, n_rej, 'reject', 'Decline', 20);
  END IF;

  SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;
  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, after_data)
  VALUES (
    v_actor, COALESCE(v_actor_name, 'Admin'), 'workflow_version', v_new_ver_id::text,
    'workflow.default_restored', format('%s (v%s LEDIPO Default)', v_bp.name, v_next_num),
    format('Restored original LEDIPO default template for %s into draft v%s', v_bp.name, v_next_num),
    jsonb_build_object('blueprint_id', v_bp.id, 'workflow_key', v_bp.workflow_key, 'new_version_number', v_next_num)
  );

  RETURN v_new_ver_id;
END;
$$;

-- 10. One-time Live Blueprint Baseline Alignment (clean defaults + restore subtask_review_flow -> nearest_lead)
DO $$
DECLARE
  v_open_instances int := 0;
  v_bp_id uuid;
  v_next_num int;
  v_ver_id uuid;
  n_start uuid;
  n_step1 uuid;
  n_ok uuid;
  n_rej uuid;
BEGIN
  SELECT count(*) INTO v_open_instances
  FROM public.workflow_instances
  WHERE status IN ('in_progress', 'returned');

  -- Rename cash_advance_approval to clear operational label
  UPDATE public.workflow_blueprints
  SET name = 'Task Cash Request',
      description = 'Routes task-budget cash requests directly to Accounting for verification and release.',
      updated_at = now()
  WHERE workflow_key = 'cash_advance_approval';

  -- Restore subtask_review_flow published stage back to nearest_lead (Task Leader / Parent Subtask Lead)
  UPDATE public.workflow_nodes n
  SET target_role_key = 'nearest_lead'
  FROM public.workflow_versions v
  JOIN public.workflow_blueprints b ON b.id = v.blueprint_id
  WHERE n.version_id = v.id
    AND b.workflow_key = 'subtask_review_flow'
    AND v.status = 'published'
    AND n.node_key = 'nearest_lead_review'
    AND n.target_role_key = 'head';

  IF v_open_instances = 0 THEN
    -- Align cash_advance_approval to clean direct-to-Accounting baseline
    SELECT id INTO v_bp_id FROM public.workflow_blueprints WHERE workflow_key = 'cash_advance_approval';
    IF v_bp_id IS NOT NULL THEN
      SELECT COALESCE(max(version_number), 0) + 1 INTO v_next_num FROM public.workflow_versions WHERE blueprint_id = v_bp_id;
      UPDATE public.workflow_versions SET status = 'archived', updated_at = now() WHERE blueprint_id = v_bp_id AND status = 'published';
      INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, published_at)
      VALUES (v_bp_id, v_next_num, 'published', 'TB', now())
      RETURNING id INTO v_ver_id;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
      VALUES (v_ver_id, 'start', 'Cash Request Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
      RETURNING id INTO n_start;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
      VALUES (v_ver_id, 'accounting_release', 'Accounting Verification', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
      RETURNING id INTO n_step1;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
      VALUES (v_ver_id, 'approved', 'Approved for Release', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'release_cash_and_post_ledger', 140, 390)
      RETURNING id INTO n_ok;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
      VALUES (v_ver_id, 'rejected', 'Rejected', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
      RETURNING id INTO n_rej;

      INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
      VALUES
        (v_ver_id, n_start, n_step1, 'approve', 'Submit request', 10),
        (v_ver_id, n_step1, n_ok, 'approve', 'Approve & Schedule', 10),
        (v_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20),
        (v_ver_id, n_step1, n_rej, 'reject', 'Reject', 30);
    END IF;

    -- Align office_petty_cash_flow to clean 1-stage Office Head -> Approved for Release (removing broken Stage 2 double-click)
    SELECT id INTO v_bp_id FROM public.workflow_blueprints WHERE workflow_key = 'office_petty_cash_flow';
    IF v_bp_id IS NOT NULL THEN
      SELECT COALESCE(max(version_number), 0) + 1 INTO v_next_num FROM public.workflow_versions WHERE blueprint_id = v_bp_id;
      UPDATE public.workflow_versions SET status = 'archived', updated_at = now() WHERE blueprint_id = v_bp_id AND status = 'published';
      INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, published_at)
      VALUES (v_bp_id, v_next_num, 'published', 'TB', now())
      RETURNING id INTO v_ver_id;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
      VALUES (v_ver_id, 'start', 'Petty Cash Request', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
      RETURNING id INTO n_start;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
      VALUES (v_ver_id, 'head_endorse', 'Office Head Approval', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
      RETURNING id INTO n_step1;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
      VALUES (v_ver_id, 'approved', 'Approved for Release', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'release_cash_and_post_ledger', 140, 390)
      RETURNING id INTO n_ok;

      INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
      VALUES (v_ver_id, 'rejected', 'Declined', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
      RETURNING id INTO n_rej;

      INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
      VALUES
        (v_ver_id, n_start, n_step1, 'approve', 'Submit request', 10),
        (v_ver_id, n_step1, n_ok, 'approve', 'Approve for Release', 10),
        (v_ver_id, n_step1, n_rej, 'reject', 'Decline', 20);
    END IF;
  END IF;

  -- Snapshot initial published monetary thresholds onto existing active fiscal budgets
  PERFORM set_config('app.wf_internal_call', '1', true);
  UPDATE public.department_fiscal_budgets
  SET approval_flow_thresholds = public.wf_published_monetary_thresholds_map()
  WHERE status IN ('locked', 'draft');
  PERFORM set_config('app.wf_internal_call', '', true);
END;
$$;
