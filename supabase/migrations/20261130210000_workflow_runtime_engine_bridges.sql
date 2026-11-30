-- Phase 2 Live Runtime Wiring (Part 1 of 3):
-- Core workflow runtime bridge helpers + atomic domain outcome executor for all 7 LEDIPO approval flows.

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
  v_subtask_id uuid := NULL;
  v_parent_subtask_id uuid := NULL;
  v_task_id uuid := NULL;
  v_project_id uuid := p_project_id;
  v_parent_subtask_lead_id uuid := NULL;
  v_subtask_lead_id uuid := NULL;
  v_task_lead_id uuid := NULL;
  v_project_lead_id uuid := NULL;
  v_candidate_id uuid := NULL;
  v_uuid_regex constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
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

  -- Walk from start through any condition gateways to find the first active role_step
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
        ELSIF v_next_edge IS NULL AND public.wf_eval_condition(v_edge.condition_json, COALESCE(p_context, '{}'::jsonb)) THEN
          v_next_edge := v_edge;
        END IF;
      END LOOP;
      v_next_edge := COALESCE(v_next_edge, v_default_edge);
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

  IF v_curr_node.id IS NULL OR v_curr_node.node_type <> 'role_step' OR v_curr_node.target_role_key IS NULL OR v_curr_node.target_role_key = 'admin' THEN
    RETURN;
  END IF;

  IF v_curr_node.target_role_key IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
    IF p_entity_type = 'subtask_submission' AND COALESCE(p_entity_id, '') ~ v_uuid_regex THEN
      v_subtask_id := p_entity_id::uuid;
    ELSIF COALESCE(p_context->>'subtask_id', '') ~ v_uuid_regex THEN
      v_subtask_id := (p_context->>'subtask_id')::uuid;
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
      IF p_entity_type = 'task_submission' AND COALESCE(p_entity_id, '') ~ v_uuid_regex THEN
        v_task_id := p_entity_id::uuid;
      ELSIF COALESCE(p_context->>'task_id', '') ~ v_uuid_regex THEN
        v_task_id := (p_context->>'task_id')::uuid;
      END IF;
    END IF;

    IF v_task_id IS NOT NULL THEN
      SELECT t.assigned_to, COALESCE(v_project_id, t.project_id, t.linked_project_id)
        INTO v_task_lead_id, v_project_id
      FROM public.tasks t
      WHERE t.id = v_task_id;
    END IF;

    v_project_id := COALESCE(
      v_project_id,
      CASE
        WHEN p_entity_type IN ('project_closeout', 'project_opening', 'project_funding')
             AND COALESCE(p_entity_id, '') ~ v_uuid_regex
          THEN p_entity_id::uuid
        WHEN COALESCE(p_context->>'project_id', '') ~ v_uuid_regex
          THEN (p_context->>'project_id')::uuid
        ELSE NULL
      END
    );

    IF v_project_id IS NOT NULL THEN
      SELECT pr.project_lead_id INTO v_project_lead_id
      FROM public.projects pr
      WHERE pr.id = v_project_id;
    END IF;

    IF v_curr_node.target_role_key = 'project_lead' THEN
      v_candidate_id := v_project_lead_id;
    ELSIF v_curr_node.target_role_key = 'task_lead' THEN
      v_candidate_id := v_task_lead_id;
    ELSIF v_curr_node.target_role_key = 'subtask_lead' THEN
      v_candidate_id := COALESCE(
        CASE WHEN v_parent_subtask_lead_id IS NOT NULL AND v_parent_subtask_lead_id IS DISTINCT FROM p_requester_id THEN v_parent_subtask_lead_id ELSE NULL END,
        v_subtask_lead_id
      );
    ELSIF v_curr_node.target_role_key = 'nearest_lead' THEN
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
    SELECT p.id, p.full_name, v_curr_node.target_role_key::text, v_curr_node.id, v_curr_node.label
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
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_curr_node.target_role_key
    AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id)
  ORDER BY p.full_name;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_resolve_published_first_assignees(text, text, text, uuid, uuid, uuid, jsonb) TO authenticated;

-- Returns resolved assignees for the active pending workflow token of an entity (if any).
CREATE OR REPLACE FUNCTION public.wf_current_entity_assignees(
  p_entity_type text,
  p_entity_id text
)
 RETURNS TABLE(token_id uuid, instance_id uuid, node_id uuid, node_label text, user_id uuid, full_name text, role_key text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tok record;
BEGIN
  SELECT t.id AS token_id, i.id AS instance_id, n.id AS node_id, n.label AS node_label
    INTO v_tok
  FROM public.workflow_instances i
  JOIN public.workflow_active_tokens t ON t.instance_id = i.id AND t.token_status = 'pending'
  JOIN public.workflow_nodes n ON n.id = t.node_id
  WHERE i.entity_type = p_entity_type
    AND i.entity_id = p_entity_id
    AND i.status = 'in_progress'
  ORDER BY t.entered_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    v_tok.token_id,
    v_tok.instance_id,
    v_tok.node_id,
    v_tok.node_label,
    a.user_id,
    a.full_name,
    a.role_key
  FROM public.wf_resolve_instance_node_assignees(v_tok.instance_id, v_tok.node_id) a;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_current_entity_assignees(text, text) TO authenticated;

-- Returns the pending token_id that p_user_id is currently authorized to decide for an entity.
CREATE OR REPLACE FUNCTION public.wf_current_entity_token(
  p_entity_type text,
  p_entity_id text,
  p_user_id uuid DEFAULT auth.uid()
)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT t.id
  FROM public.workflow_instances i
  JOIN public.workflow_active_tokens t ON t.instance_id = i.id AND t.token_status = 'pending'
  WHERE i.entity_type = p_entity_type
    AND i.entity_id = p_entity_id
    AND i.status = 'in_progress'
    AND public.can_act_on_workflow_token(p_user_id, t.id)
  ORDER BY t.entered_at DESC
  LIMIT 1;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_current_entity_token(text, text, uuid) TO authenticated;

-- Internal helper called by real domain submission RPCs & triggers to start/sync a live workflow instance.
CREATE OR REPLACE FUNCTION public.wf_sync_entity_instance_start(
  p_workflow_key text,
  p_entity_type text,
  p_entity_id text,
  p_entity_title text,
  p_origin_office_id uuid DEFAULT NULL::uuid,
  p_project_id uuid DEFAULT NULL::uuid,
  p_requester_id uuid DEFAULT NULL::uuid,
  p_context jsonb DEFAULT '{}'::jsonb
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := COALESCE(p_requester_id, auth.uid());
  v_bp public.workflow_blueprints;
  v_ver public.workflow_versions;
  v_start_node public.workflow_nodes;
  v_inst_id uuid;
  v_office_id uuid;
  v_role_key text;
  v_prev_internal text;
BEGIN
  IF v_actor IS NULL OR NULLIF(btrim(COALESCE(p_entity_id, '')), '') IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE workflow_key = p_workflow_key AND is_active IS TRUE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_ver FROM public.workflow_versions
  WHERE blueprint_id = v_bp.id AND status = 'published'
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_start_node FROM public.workflow_nodes
  WHERE version_id = v_ver.id AND node_type = 'start'
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Cancel any previous open instance for the same entity (clean resubmission)
  UPDATE public.workflow_active_tokens t
  SET token_status = 'cancelled', completed_at = now()
  FROM public.workflow_instances i
  WHERE t.instance_id = i.id
    AND i.entity_type = p_entity_type
    AND i.entity_id = p_entity_id
    AND i.status IN ('in_progress', 'returned')
    AND t.token_status IN ('pending', 'waiting_join');

  UPDATE public.workflow_instances
  SET status = 'cancelled', completed_at = now(), updated_at = now()
  WHERE entity_type = p_entity_type
    AND entity_id = p_entity_id
    AND status IN ('in_progress', 'returned');

  SELECT COALESCE(p_origin_office_id, pr.org_id) INTO v_office_id
  FROM public.profiles pr WHERE pr.id = v_actor;

  v_role_key := COALESCE(public.user_effective_role_key(v_actor), 'member');

  INSERT INTO public.workflow_instances (
    blueprint_id, version_id, entity_type, entity_id, entity_title,
    origin_office_id, project_id, requester_id, status, context_snapshot
  )
  VALUES (
    v_bp.id, v_ver.id, p_entity_type, p_entity_id, left(btrim(COALESCE(NULLIF(p_entity_title, ''), v_bp.name)), 200),
    v_office_id, p_project_id, v_actor, 'in_progress', COALESCE(p_context, '{}'::jsonb)
  )
  RETURNING id INTO v_inst_id;

  INSERT INTO public.workflow_action_logs (
    instance_id, node_id, actor_user_id, actor_role_key, actor_role_name_snapshot,
    node_label_snapshot, action, remarks
  )
  VALUES (
    v_inst_id, v_start_node.id, v_actor, v_role_key, public.wf_role_label(v_role_key),
    v_start_node.label, 'start', ''
  );

  v_prev_internal := COALESCE(current_setting('app.wf_internal_call', true), '');
  PERFORM set_config('app.wf_internal_call', '1', true);
  PERFORM public.wf_enter_node_internal(v_inst_id, v_start_node.id, 0);
  PERFORM set_config('app.wf_internal_call', v_prev_internal, true);

  RETURN v_inst_id;
END;
$function$;

-- Real Domain Outcome Executor: synchronizes stage handoffs, final approvals, returns, and rejections
-- back to the real EflowWeb domain tables (subtasks, tasks, projects, project funding, cash advance, office petty cash).
CREATE OR REPLACE FUNCTION public.wf_execute_domain_transition(
  p_instance_id uuid,
  p_event text,
  p_actor_id uuid,
  p_remarks text DEFAULT ''::text
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_inst public.workflow_instances;
  v_uuid_regex constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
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
  v_prev_sync text;
BEGIN
  -- Guard against re-entrant loops when domain RPCs call wf_advance_token
  IF current_setting('app.wf_syncing_domain', true) = '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF COALESCE(v_inst.entity_id, '') ~ v_uuid_regex THEN
    v_entity_uuid := v_inst.entity_id::uuid;
  END IF;

  IF v_entity_uuid IS NULL THEN
    RETURN;
  END IF;

  IF p_actor_id IS NOT NULL THEN
    SELECT COALESCE(full_name, 'Approver') INTO v_actor_name
    FROM public.profiles WHERE id = p_actor_id;
  END IF;

  v_prev_sync := COALESCE(current_setting('app.wf_syncing_domain', true), '');
  PERFORM set_config('app.wf_syncing_domain', '1', true);

  -- Lookup next stage assignee for stage handoffs
  IF p_event = 'stage_advanced' THEN
    SELECT a.user_id, a.node_label INTO v_next_assignee, v_next_node_label
    FROM public.wf_current_entity_assignees(v_inst.entity_type, v_inst.entity_id) a
    LIMIT 1;
  END IF;

  -- 1. SUBTASK OUTPUT REVIEW
  IF v_inst.entity_type = 'subtask_submission' THEN
    IF COALESCE(v_inst.context_snapshot->>'proposal_id', '') ~ v_uuid_regex THEN
      v_proposal_id := (v_inst.context_snapshot->>'proposal_id')::uuid;
    ELSE
      SELECT wp.id INTO v_proposal_id
      FROM eflow_m7.work_proposals wp
      WHERE wp.node_id = v_entity_uuid AND wp.state = 'pending'
      ORDER BY wp.created_at DESC
      LIMIT 1;
    END IF;

    IF v_proposal_id IS NOT NULL THEN
      IF p_event = 'stage_advanced' AND v_next_assignee IS NOT NULL THEN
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
            v_proposal_id,
            gen_random_uuid(),
            false,
            COALESCE(NULLIF(v_clean_remarks, ''), 'Changes requested by reviewer.')
          );
        END IF;
      END IF;
    END IF;

  -- 2. TASK OUTPUT REVIEW
  ELSIF v_inst.entity_type = 'task_submission' THEN
    IF p_event = 'stage_advanced' AND v_next_assignee IS NOT NULL THEN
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
        format('Approved stage — forwarded to %s.', COALESCE(v_next_node_label, 'next approval stage')),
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
          v_entity_uuid,
          false,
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
          v_entity_uuid,
          false,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Returned for revision.')
        );
      END IF;
    END IF;

  -- 4. PROJECT FUNDING APPROVAL
  ELSIF v_inst.entity_type = 'project_funding' THEN
    SELECT * INTO v_pf FROM eflow_project.funding_requests WHERE id = v_entity_uuid FOR UPDATE;
    IF v_pf.id IS NOT NULL THEN
      SELECT * INTO v_proj FROM public.projects WHERE id = v_pf.project_id FOR UPDATE;

      IF p_event = 'stage_advanced' AND v_pf.status = 'pending' THEN
        UPDATE eflow_project.funding_requests
        SET status = 'pending_accounting',
            head_approved_by = COALESCE(p_actor_id, head_approved_by),
            head_approved_at = now(),
            head_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Endorsed to next approval stage')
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

  -- 6. CASH ADVANCE & LIQUIDATION (petty_cash_request)
  ELSIF v_inst.entity_type = 'petty_cash_request' THEN
    SELECT * INTO v_req FROM public.petty_cash_requests WHERE id = v_entity_uuid FOR UPDATE;
    IF v_req.id IS NOT NULL AND v_req.status IN ('pending_leader_review', 'pending_department_approval') THEN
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
          'Petty cash approved via approval flow and scheduled under the daily release cap', p_actor_id
        );

        SELECT COALESCE(title, '') INTO v_task_title FROM public.tasks WHERE id = v_req.task_id;
        INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
        VALUES (
          v_req.requester_id, 'petty_cash_decision', 'Cash advance approved and scheduled',
          'Your cash advance request was approved and scheduled for release.',
          v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
        );
      ELSIF p_event = 'returned' THEN
        UPDATE public.petty_cash_requests
        SET status = 'department_changes_requested',
            department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Returned for revision'),
            updated_at = now()
        WHERE id = v_req.id;
      ELSIF p_event = 'rejected' THEN
        UPDATE public.petty_cash_requests
        SET status = 'rejected',
            approved_by = p_actor_id,
            department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Declined'),
            decided_at = now(),
            updated_at = now()
        WHERE id = v_req.id;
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
          COALESCE(NULLIF(v_clean_remarks, ''), 'Approved via LEDIPO approval flow'),
          (now() AT TIME ZONE 'Asia/Manila')::date,
          jsonb_build_object('source', 'workflow_engine', 'instanceId', v_inst.id)
        );
      ELSIF p_event IN ('returned', 'rejected') THEN
        UPDATE eflow_office_cash.requests
        SET status = 'rejected', updated_at = now()
        WHERE id = v_oc.id;

        INSERT INTO eflow_office_cash.events(office, request, actor, action, amount, reference, occurred_on, details)
        VALUES (
          v_oc.office, v_oc.id, p_actor_id, 'reject', v_oc.amount,
          COALESCE(NULLIF(v_clean_remarks, ''), 'Declined via LEDIPO approval flow'),
          (now() AT TIME ZONE 'Asia/Manila')::date,
          jsonb_build_object('source', 'workflow_engine', 'instanceId', v_inst.id)
        );
      END IF;
    END IF;
  END IF;

  PERFORM set_config('app.wf_syncing_domain', v_prev_sync, true);
END;
$function$;

-- Upgrade wf_enter_node_internal to fire real domain handoff & terminal outcome execution!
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
  v_remarks text := COALESCE(current_setting('app.wf_last_remarks', true), '');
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

      -- If entering Stage 2+ (after an approval handoff), sync the domain item's current reviewer pointer!
      IF p_depth > 0 AND EXISTS (
        SELECT 1 FROM public.workflow_action_logs
        WHERE instance_id = p_instance_id AND action = 'approve'
      ) THEN
        PERFORM public.wf_execute_domain_transition(p_instance_id, 'stage_advanced', auth.uid(), v_remarks);
      END IF;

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

    -- Execute the REAL domain state mutation atomically in the same transaction!
    PERFORM public.wf_execute_domain_transition(
      p_instance_id,
      CASE WHEN v_node.node_type = 'terminal_approved' THEN 'approved' ELSE 'rejected' END,
      auth.uid(),
      v_remarks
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

-- Upgrade wf_advance_token to propagate remarks and trigger real domain updates on Return / Reject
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

      PERFORM public.wf_execute_domain_transition(v_inst.id, 'returned', v_actor, v_clean_remarks);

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

    PERFORM public.wf_execute_domain_transition(v_inst.id, 'rejected', v_actor, v_clean_remarks);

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
