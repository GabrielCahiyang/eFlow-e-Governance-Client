-- ============================================================================
-- Dynamic Approval Journey RPC + Conditional Financial Clearance (All 7 Flows)
-- ============================================================================
-- 1. Updates public.work_financial_clearance so unfunded tasks/subtasks return
--    hasFinancialActivity = false & financeState = 'not_applicable' instead of
--    falsely showing "2. Accounting settlement — Cleared".
-- 2. Adds public.wf_get_entity_approval_journey(p_entity_type, p_entity_id)
--    returning the full evaluated multi-stage pipeline (1..N stages) with real
--    resolved approver names, quorum counts, SLA due dates, SoD escalations,
--    and audit history in 1 RLS-enforced RPC call.
-- 3. Extends public.wf_active_entity_states with currentStepIndex, totalSteps,
--    completedSteps, currentAssignees, nextNodeLabel, nextRoleLabel, nextAssignees
--    so list/card views scale to any number of approval stages with 0 extra queries.

-- ----------------------------------------------------------------------------
-- 1. Conditional Financial Clearance (hide Accounting settlement when unfunded)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.work_financial_clearance(p_root uuid, p_node uuid DEFAULT NULL::uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  t public.tasks;
  n public.subtasks;
  a boolean;
  submitted boolean;
  pending boolean;
  done boolean;
  can_finish boolean;
  v_has_financial_activity boolean := false;
  v_work_state text;
  v_finance_state text;
  v_finance_msg text;
  v_has_pending_acct boolean := false;
  v_has_changes_acct boolean := false;
BEGIN
  IF auth.uid() IS NULL
     OR NOT COALESCE(eflow_r3.eligible(auth.uid()), false)
     OR NOT COALESCE(public.can_see_task(p_root, auth.uid()), false) THEN
    RAISE EXCEPTION 'Current work access required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO t FROM public.tasks WHERE id = p_root AND deleted_at IS NULL;
  IF p_node IS NOT NULL THEN
    IF NOT COALESCE(eflow_r7.read_root(p_root), false) THEN
      RAISE EXCEPTION 'Current branch access required' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO n FROM public.subtasks WHERE id = p_node AND task_id = p_root;
    IF n.id IS NULL OR NOT eflow_r7.chain(p_root, p_node) THEN
      RAISE EXCEPTION 'Current branch access required' USING ERRCODE = '42501';
    END IF;
  END IF;

  a := eflow_work_clearance.accepted(p_root, p_node);
  submitted := eflow_work_clearance.completion_submitted(p_root, p_node);
  pending := eflow_work_clearance.cash_open(p_root, p_node);
  done := CASE WHEN p_node IS NULL THEN t.status = 'completed' ELSE n.status = 'completed' END;

  -- Check whether this task/subtask actually has any funding or petty cash assigned/requested
  IF p_node IS NOT NULL THEN
    v_has_financial_activity :=
      EXISTS (
        SELECT 1
        FROM public.petty_cash_requests r
        WHERE r.task_id = p_root
          AND r.subtask_id = p_node
          AND r.status NOT IN ('cancelled', 'rejected')
      )
      OR EXISTS (
        SELECT 1
        FROM public.work_cash_assignments wca
        WHERE wca.task_id = p_root
          AND wca.subtask_id = p_node
          AND wca.status = 'active'
      );
  ELSE
    v_has_financial_activity :=
      EXISTS (
        SELECT 1
        FROM public.petty_cash_requests r
        WHERE r.task_id = p_root
          AND r.status NOT IN ('cancelled', 'rejected')
      )
      OR EXISTS (
        SELECT 1
        FROM public.work_cash_assignments wca
        WHERE wca.task_id = p_root
          AND wca.status = 'active'
          AND (wca.source_kind = 'office_petty_cash' OR wca.subtask_id IS NOT NULL)
      );
  END IF;

  IF done OR a THEN
    v_work_state := 'approved';
  ELSIF submitted THEN
    v_work_state := 'pending_review';
  ELSIF (p_node IS NULL AND t.status = 'changes_requested')
     OR (p_node IS NOT NULL AND n.status = 'changes_requested') THEN
    v_work_state := 'changes_requested';
  ELSE
    v_work_state := 'not_submitted';
  END IF;

  IF NOT pending AND NOT v_has_financial_activity THEN
    v_finance_state := 'not_applicable';
    v_finance_msg := NULL;
  ELSIF NOT pending THEN
    v_finance_state := 'cleared';
    v_finance_msg := 'All cash and receipts cleared.';
  ELSE
    IF p_node IS NOT NULL THEN
      SELECT
        BOOL_OR(
          wca.receipt_review_status = 'pending_accounting'
        ) OR EXISTS (
          SELECT 1 FROM public.petty_cash_requests r
          WHERE r.task_id = p_root AND r.subtask_id = p_node
            AND r.status IN ('liquidation_submitted', 'pending_leader_liquidation_review', 'pending_department_settlement')
        ),
        BOOL_OR(
          wca.receipt_review_status = 'changes_requested'
        ) OR EXISTS (
          SELECT 1 FROM public.petty_cash_requests r
          WHERE r.task_id = p_root AND r.subtask_id = p_node
            AND r.status = 'changes_requested'
        )
      INTO v_has_pending_acct, v_has_changes_acct
      FROM public.work_cash_assignments wca
      WHERE wca.task_id = p_root AND wca.subtask_id = p_node AND wca.status = 'active';
    ELSE
      SELECT
        EXISTS (
          SELECT 1 FROM public.petty_cash_requests r
          WHERE r.task_id = p_root
            AND r.status IN ('liquidation_submitted', 'pending_leader_liquidation_review', 'pending_department_settlement')
        ) OR EXISTS (
          SELECT 1 FROM public.work_cash_assignments wca
          WHERE wca.task_id = p_root AND wca.status = 'active'
            AND wca.receipt_review_status = 'pending_accounting'
        ),
        EXISTS (
          SELECT 1 FROM public.petty_cash_requests r
          WHERE r.task_id = p_root AND r.status = 'changes_requested'
        ) OR EXISTS (
          SELECT 1 FROM public.work_cash_assignments wca
          WHERE wca.task_id = p_root AND wca.status = 'active'
            AND wca.receipt_review_status = 'changes_requested'
        )
      INTO v_has_pending_acct, v_has_changes_acct;
    END IF;

    IF COALESCE(v_has_changes_acct, false) THEN
      v_finance_state := 'changes_requested';
      v_finance_msg := 'Accounting requested corrections on the submitted receipts. Review feedback in Funding details and resubmit.';
    ELSIF COALESCE(v_has_pending_acct, false) THEN
      v_finance_state := 'pending_accounting';
      v_finance_msg := 'Receipts submitted — awaiting Accounting Officer review and settlement.';
    ELSE
      v_finance_state := 'awaiting_receipts';
      v_finance_msg := CASE
        WHEN p_node IS NOT NULL THEN 'Submit receipts for the assigned cash in Funding details (any unspent cash automatically returns to the task pool).'
        ELSE 'Submit receipts and any unused cash return in Task funding so Accounting can settle the released cash.'
      END;
    END IF;
  END IF;

  can_finish := a AND NOT pending AND NOT done AND t.archived_at IS NULL
    AND (t.linked_project_id IS NULL OR EXISTS (
      SELECT 1 FROM public.projects p WHERE p.id = t.linked_project_id AND p.status = 'active'
    ))
    AND (auth.uid() = t.assigned_to OR (p_node IS NOT NULL AND auth.uid() = n.lead_id));

  IF can_finish THEN
    BEGIN
      PERFORM eflow_r7.require_completed_descendants(p_root, COALESCE(p_node, p_root));
    EXCEPTION WHEN check_violation THEN
      can_finish := false;
    END;
    IF p_node IS NULL THEN
      can_finish := can_finish AND COALESCE(cardinality(t.dependency_ids), 0) = (
        SELECT count(*)
        FROM public.tasks dependency
        WHERE dependency.id = ANY(t.dependency_ids)
          AND dependency.status = 'completed'
          AND dependency.deleted_at IS NULL
          AND dependency.linked_project_id IS NOT DISTINCT FROM t.linked_project_id
      );
    ELSE
      can_finish := can_finish
        AND eflow_r7.subtask_dependencies_ready(p_root, n.dependency_ids)
        AND NOT (
          n.dependency_ids IS NULL
          AND NOT n.is_standalone
          AND EXISTS (
            SELECT 1
            FROM public.subtasks earlier
            WHERE earlier.task_id = p_root
              AND earlier.parent_subtask_id IS NOT DISTINCT FROM n.parent_subtask_id
              AND earlier.sibling_order < n.sibling_order
              AND NOT earlier.is_standalone
              AND earlier.status <> 'completed'
          )
        );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'version', 1,
    'rootId', p_root,
    'nodeId', p_node,
    'workAccepted', a,
    'completionSubmitted', submitted,
    'cashOutstanding', pending,
    'hasFinancialActivity', v_has_financial_activity,
    'completed', done,
    'canFinalize', COALESCE(can_finish, false),
    'workReviewState', v_work_state,
    'financeState', v_finance_state,
    'financeMessage', v_finance_msg
  );
END;
$function$;

-- ----------------------------------------------------------------------------
-- 2. Full Evaluated Multi-Stage Approval Journey RPC (1..N Stages)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_get_entity_approval_journey(
  p_entity_type text,
  p_entity_id text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_inst public.workflow_instances;
  v_bp public.workflow_blueprints;
  v_ver_num int := 1;
  v_requester_name text := 'Staff';
  v_round_since timestamptz := '-infinity'::timestamptz;
  v_start_node public.workflow_nodes;
  v_start_label text := 'Submitted';
  v_terminal_label text := 'Approved';
  v_queue uuid[];
  v_visited uuid[] := ARRAY[]::uuid[];
  v_ordered_role_ids uuid[] := ARRAY[]::uuid[];
  v_curr_id uuid;
  v_curr_node public.workflow_nodes;
  v_edge record;
  v_matched_edge public.workflow_edges;
  v_default_edge public.workflow_edges;
  v_guard int := 0;
  v_step_idx int := 0;
  v_total_steps int := 0;
  v_completed_steps int := 0;
  v_current_step_idx int := NULL;
  v_stages jsonb := '[]'::jsonb;
  v_logs jsonb := '[]'::jsonb;
  v_node public.workflow_nodes;
  v_pending_tok public.workflow_active_tokens;
  v_stage_status text;
  v_assignees jsonb;
  v_primary_count int;
  v_esc_mode text;
  v_first_assignee_role text;
  v_sod_log record;
  v_decision_log record;
  v_sod_json jsonb;
  v_decision_json jsonb;
  v_approvals_rec int;
  v_approvals_req int;
  v_can_act boolean;
  v_can_return boolean;
  v_can_reject boolean;
BEGIN
  IF v_actor IS NULL OR NULLIF(btrim(COALESCE(p_entity_type, '')), '') IS NULL OR NULLIF(btrim(COALESCE(p_entity_id, '')), '') IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT i.* INTO v_inst
  FROM public.workflow_instances i
  WHERE i.entity_type = p_entity_type
    AND i.entity_id = p_entity_id
    AND public.wf_user_can_view_instance(v_actor, i.id)
  ORDER BY
    CASE WHEN i.status IN ('in_progress', 'returned') THEN 0 ELSE 1 END ASC,
    i.started_at DESC
  LIMIT 1;

  IF v_inst.id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = v_inst.blueprint_id;
  SELECT COALESCE(v.version_number, 1) INTO v_ver_num FROM public.workflow_versions v WHERE v.id = v_inst.version_id;
  SELECT COALESCE(p.full_name, 'Staff') INTO v_requester_name FROM public.profiles p WHERE p.id = v_inst.requester_id;

  SELECT COALESCE(max(l.acted_at), v_inst.started_at) INTO v_round_since
  FROM public.workflow_action_logs l
  WHERE l.instance_id = v_inst.id
    AND l.action IN ('start', 'resubmit');

  SELECT * INTO v_start_node
  FROM public.workflow_nodes
  WHERE version_id = v_inst.version_id AND node_type = 'start'
  LIMIT 1;

  IF v_start_node.id IS NOT NULL THEN
    v_start_label := v_start_node.label;
    v_queue := ARRAY[v_start_node.id];

    WHILE array_length(v_queue, 1) IS NOT NULL AND v_guard < 48 LOOP
      v_guard := v_guard + 1;
      v_curr_id := v_queue[1];
      v_queue := v_queue[2:array_length(v_queue, 1)];

      IF v_curr_id = ANY(v_visited) THEN
        CONTINUE;
      END IF;
      v_visited := v_visited || v_curr_id;

      SELECT * INTO v_curr_node FROM public.workflow_nodes WHERE id = v_curr_id;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;

      IF v_curr_node.node_type = 'role_step' THEN
        v_ordered_role_ids := v_ordered_role_ids || v_curr_node.id;
      ELSIF v_curr_node.node_type = 'terminal_approved' THEN
        IF v_inst.status <> 'rejected' THEN
          v_terminal_label := v_curr_node.label;
        END IF;
        CONTINUE;
      ELSIF v_curr_node.node_type = 'terminal_rejected' THEN
        IF v_inst.status = 'rejected' THEN
          v_terminal_label := v_curr_node.label;
        END IF;
        CONTINUE;
      END IF;

      IF v_curr_node.node_type = 'condition_gateway' THEN
        v_matched_edge := NULL;
        v_default_edge := NULL;
        FOR v_edge IN
          SELECT * FROM public.workflow_edges
          WHERE version_id = v_inst.version_id
            AND source_node_id = v_curr_node.id
            AND edge_type NOT IN ('return_for_revision', 'reject')
          ORDER BY (edge_type = 'default') ASC, priority ASC, id ASC
        LOOP
          IF v_edge.edge_type = 'default' THEN
            v_default_edge := v_edge;
          ELSIF v_matched_edge.id IS NULL AND public.wf_eval_condition(v_edge.condition_json, COALESCE(v_inst.context_snapshot, '{}'::jsonb)) THEN
            v_matched_edge := v_edge;
          END IF;
        END LOOP;
        IF v_matched_edge.id IS NULL THEN
          v_matched_edge := v_default_edge;
        END IF;
        IF v_matched_edge.id IS NOT NULL AND NOT (v_matched_edge.target_node_id = ANY(v_visited)) THEN
          v_queue := v_queue || v_matched_edge.target_node_id;
        END IF;
      ELSE
        FOR v_edge IN
          SELECT * FROM public.workflow_edges
          WHERE version_id = v_inst.version_id
            AND source_node_id = v_curr_node.id
            AND edge_type NOT IN ('return_for_revision', 'reject')
          ORDER BY priority ASC, id ASC
        LOOP
          IF v_edge.edge_type <> 'conditional'
             OR public.wf_eval_condition(v_edge.condition_json, COALESCE(v_inst.context_snapshot, '{}'::jsonb)) THEN
            IF NOT (v_edge.target_node_id = ANY(v_visited)) THEN
              v_queue := v_queue || v_edge.target_node_id;
            END IF;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  IF v_inst.status = 'rejected' THEN
    SELECT COALESCE(
      (SELECT label FROM public.workflow_nodes WHERE version_id = v_inst.version_id AND node_type = 'terminal_rejected' LIMIT 1),
      'Rejected'
    ) INTO v_terminal_label;
  END IF;

  v_total_steps := COALESCE(array_length(v_ordered_role_ids, 1), 0);

  PERFORM set_config('app.wf_internal_call', '1', true);

  FOR v_step_idx IN 1..v_total_steps LOOP
    SELECT * INTO v_node FROM public.workflow_nodes WHERE id = v_ordered_role_ids[v_step_idx];
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    v_pending_tok := NULL;
    SELECT * INTO v_pending_tok
    FROM public.workflow_active_tokens t
    WHERE t.instance_id = v_inst.id
      AND t.node_id = v_node.id
      AND t.token_status IN ('pending', 'waiting_join')
    ORDER BY t.entered_at DESC
    LIMIT 1;

    -- Latest SoD escalation / dedup system_advance log in current round
    v_sod_log := NULL;
    SELECT l.* INTO v_sod_log
    FROM public.workflow_action_logs l
    WHERE l.instance_id = v_inst.id
      AND l.node_id = v_node.id
      AND l.acted_at >= v_round_since
      AND l.action = 'system_advance'
      AND (
        COALESCE((l.metadata_json->>'sod_escalated')::boolean, false) IS TRUE
        OR COALESCE((l.metadata_json->>'sod_deduped')::boolean, false) IS TRUE
      )
    ORDER BY l.acted_at DESC
    LIMIT 1;

    -- Latest human decision log on this node in current round
    v_decision_log := NULL;
    SELECT l.action, l.actor_user_id, l.actor_role_name_snapshot, l.remarks, l.acted_at,
           COALESCE(p.full_name, 'Approver') AS actor_name
      INTO v_decision_log
    FROM public.workflow_action_logs l
    LEFT JOIN public.profiles p ON p.id = l.actor_user_id
    WHERE l.instance_id = v_inst.id
      AND l.node_id = v_node.id
      AND l.acted_at >= v_round_since
      AND l.action IN ('approve', 'return', 'reject')
    ORDER BY l.acted_at DESC
    LIMIT 1;

    -- Resolve real eligible approvers for this stage
    SELECT
      COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'userId', a.user_id,
            'fullName', COALESCE(a.full_name, 'Officer'),
            'roleKey', a.role_key,
            'roleLabel', public.wf_role_label(a.role_key),
            'hasApproved', EXISTS (
              SELECT 1 FROM public.workflow_action_logs l
              WHERE l.instance_id = v_inst.id
                AND l.node_id = v_node.id
                AND l.acted_at >= v_round_since
                AND l.action = 'approve'
                AND l.actor_user_id = a.user_id
            )
          )
          ORDER BY a.full_name
        ),
        '[]'::jsonb
      ),
      min(a.role_key)
    INTO v_assignees, v_first_assignee_role
    FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id) a;

    -- Determine stage status
    IF v_pending_tok.id IS NOT NULL THEN
      v_stage_status := 'active';
      IF v_current_step_idx IS NULL THEN
        v_current_step_idx := v_step_idx;
      END IF;
    ELSIF v_inst.status = 'rejected' AND v_decision_log.action = 'reject' THEN
      v_stage_status := 'rejected';
    ELSIF v_inst.status = 'returned' AND v_decision_log.action = 'return' THEN
      v_stage_status := 'returned';
    ELSIF v_sod_log.id IS NOT NULL AND (
      COALESCE((v_sod_log.metadata_json->>'sod_deduped')::boolean, false) IS TRUE
      OR NULLIF(COALESCE(v_sod_log.metadata_json->>'to_node_id', ''), '') IS NOT NULL
    ) THEN
      v_stage_status := 'escalated_skip';
      v_completed_steps := v_completed_steps + 1;
    ELSIF v_decision_log.action = 'approve' THEN
      v_stage_status := 'completed';
      v_completed_steps := v_completed_steps + 1;
    ELSIF v_inst.status = 'completed' THEN
      v_stage_status := 'completed';
      v_completed_steps := v_completed_steps + 1;
    ELSE
      v_stage_status := 'upcoming';
    END IF;

    -- Build SoD escalation info (actual runtime event OR upcoming preview)
    v_esc_mode := lower(btrim(COALESCE(v_node.config_json->>'sod_escalation_mode', 'none')));
    v_sod_json := NULL;

    IF v_sod_log.id IS NOT NULL THEN
      v_sod_json := jsonb_build_object(
        'mode', COALESCE(v_sod_log.metadata_json->>'mode', v_esc_mode),
        'triggered', true,
        'deduped', COALESCE((v_sod_log.metadata_json->>'sod_deduped')::boolean, false),
        'fromRoleLabel', CASE WHEN v_sod_log.metadata_json ? 'from_role' THEN public.wf_role_label(v_sod_log.metadata_json->>'from_role') ELSE public.wf_role_label(v_node.target_role_key) END,
        'toRoleLabel', CASE WHEN v_sod_log.metadata_json ? 'to_role' THEN public.wf_role_label(v_sod_log.metadata_json->>'to_role') ELSE NULL END,
        'note', COALESCE(v_sod_log.remarks, '')
      );
    ELSIF v_stage_status IN ('upcoming', 'active')
          AND COALESCE(v_node.target_role_key, '') NOT IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead', '')
          AND v_esc_mode IN ('auto', 'manual') THEN
      SELECT count(*)::int INTO v_primary_count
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

      IF v_primary_count = 0 AND v_first_assignee_role IS NOT NULL THEN
        v_sod_json := jsonb_build_object(
          'mode', v_esc_mode,
          'triggered', true,
          'deduped', false,
          'fromRoleLabel', public.wf_role_label(v_node.target_role_key),
          'toRoleLabel', public.wf_role_label(v_first_assignee_role),
          'note', format('%s-escalates from %s to %s (separation of duties).',
            CASE WHEN v_esc_mode = 'auto' THEN 'Auto' ELSE 'Manually' END,
            public.wf_role_label(v_node.target_role_key),
            public.wf_role_label(v_first_assignee_role))
        );
      END IF;
    END IF;

    -- Decision summary for completed / returned / rejected stage
    v_decision_json := NULL;
    IF v_decision_log.action IS NOT NULL THEN
      v_decision_json := jsonb_build_object(
        'action', v_decision_log.action,
        'actorName', v_decision_log.actor_name,
        'actorRoleLabel', NULLIF(btrim(COALESCE(v_decision_log.actor_role_name_snapshot, '')), ''),
        'remarks', COALESCE(v_decision_log.remarks, ''),
        'actedAt', v_decision_log.acted_at
      );
    END IF;

    -- Active token quorum & viewer capability flags
    v_approvals_rec := 0;
    v_approvals_req := 1;
    v_can_act := false;
    v_can_return := false;
    v_can_reject := false;

    IF v_pending_tok.id IS NOT NULL THEN
      v_can_act := public.can_act_on_workflow_token(v_actor, v_pending_tok.id);
      v_can_return := EXISTS (
        SELECT 1 FROM public.workflow_edges e WHERE e.source_node_id = v_node.id AND e.edge_type = 'return_for_revision'
      );
      v_can_reject := EXISTS (
        SELECT 1 FROM public.workflow_edges e WHERE e.source_node_id = v_node.id AND e.edge_type = 'reject'
      );
      IF v_node.approval_policy = 'all_in_scope' THEN
        SELECT count(DISTINCT l.actor_user_id)::int INTO v_approvals_rec
        FROM public.workflow_action_logs l
        WHERE l.token_id = v_pending_tok.id AND l.action = 'approve' AND l.actor_user_id IS NOT NULL;
        v_approvals_req := GREATEST(1, jsonb_array_length(v_assignees));
      END IF;
    END IF;

    v_stages := v_stages || jsonb_build_object(
      'stepNumber', v_step_idx,
      'nodeId', v_node.id,
      'label', v_node.label,
      'targetRoleKey', v_node.target_role_key,
      'targetRoleLabel', public.wf_role_label(v_node.target_role_key),
      'approvalPolicy', v_node.approval_policy,
      'slaHours', v_node.sla_hours,
      'status', v_stage_status,
      'tokenId', v_pending_tok.id,
      'enteredAt', v_pending_tok.entered_at,
      'dueAt', v_pending_tok.due_at,
      'approvalsRecorded', v_approvals_rec,
      'approvalsRequired', v_approvals_req,
      'canAct', v_can_act,
      'canReturn', v_can_return,
      'canReject', v_can_reject,
      'assignees', v_assignees,
      'sodEscalation', v_sod_json,
      'decision', v_decision_json
    );
  END LOOP;

  -- Chronological audit history across all rounds
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', l.id,
        'nodeId', l.node_id,
        'nodeLabel', l.node_label_snapshot,
        'action', l.action,
        'actorName', p.full_name,
        'actorRoleLabel', NULLIF(btrim(COALESCE(l.actor_role_name_snapshot, '')), ''),
        'remarks', COALESCE(l.remarks, ''),
        'actedAt', l.acted_at
      )
      ORDER BY l.acted_at ASC
    ),
    '[]'::jsonb
  ) INTO v_logs
  FROM public.workflow_action_logs l
  LEFT JOIN public.profiles p ON p.id = l.actor_user_id
  WHERE l.instance_id = v_inst.id;

  RETURN jsonb_build_object(
    'instanceId', v_inst.id,
    'workflowKey', v_bp.workflow_key,
    'workflowName', v_bp.name,
    'versionNumber', v_ver_num,
    'entityType', v_inst.entity_type,
    'entityId', v_inst.entity_id,
    'entityTitle', COALESCE(NULLIF(v_inst.entity_title, ''), v_bp.name),
    'status', v_inst.status,
    'requesterId', v_inst.requester_id,
    'requesterName', v_requester_name,
    'startedAt', v_inst.started_at,
    'completedAt', v_inst.completed_at,
    'startLabel', v_start_label,
    'terminalLabel', v_terminal_label,
    'currentStepIndex', v_current_step_idx,
    'totalSteps', v_total_steps,
    'completedSteps', v_completed_steps,
    'stages', v_stages,
    'logs', v_logs
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.wf_get_entity_approval_journey(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wf_get_entity_approval_journey(text, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.wf_get_entity_approval_journey(text, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Lightweight Instance Progress Summary Helper + Extended wf_active_entity_states
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_instance_progress_summary(p_instance_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_inst public.workflow_instances;
  v_start_id uuid;
  v_queue uuid[];
  v_visited uuid[] := ARRAY[]::uuid[];
  v_role_ids uuid[] := ARRAY[]::uuid[];
  v_curr_id uuid;
  v_curr_node public.workflow_nodes;
  v_edge record;
  v_matched_edge public.workflow_edges;
  v_default_edge public.workflow_edges;
  v_guard int := 0;
  v_active_node_id uuid;
  v_total int := 0;
  v_curr_idx int := NULL;
  v_completed int := 0;
  v_curr_assignees jsonb := '[]'::jsonb;
  v_next_node public.workflow_nodes;
  v_next_assignees jsonb := '[]'::jsonb;
  v_i int;
BEGIN
  IF auth.uid() IS NULL AND current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RETURN '{}'::jsonb;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id;
  IF v_inst.id IS NULL THEN
    RETURN '{}'::jsonb;
  END IF;

  IF auth.uid() IS NOT NULL AND NOT public.wf_user_can_view_instance(auth.uid(), v_inst.id) THEN
    RETURN '{}'::jsonb;
  END IF;

  SELECT t.node_id INTO v_active_node_id
  FROM public.workflow_active_tokens t
  WHERE t.instance_id = v_inst.id AND t.token_status IN ('pending', 'waiting_join')
  ORDER BY t.entered_at DESC
  LIMIT 1;

  SELECT id INTO v_start_id
  FROM public.workflow_nodes
  WHERE version_id = v_inst.version_id AND node_type = 'start'
  LIMIT 1;

  IF v_start_id IS NOT NULL THEN
    v_queue := ARRAY[v_start_id];
    WHILE array_length(v_queue, 1) IS NOT NULL AND v_guard < 48 LOOP
      v_guard := v_guard + 1;
      v_curr_id := v_queue[1];
      v_queue := v_queue[2:array_length(v_queue, 1)];
      IF v_curr_id = ANY(v_visited) THEN CONTINUE; END IF;
      v_visited := v_visited || v_curr_id;

      SELECT * INTO v_curr_node FROM public.workflow_nodes WHERE id = v_curr_id;
      IF NOT FOUND THEN CONTINUE; END IF;

      IF v_curr_node.node_type = 'role_step' THEN
        v_role_ids := v_role_ids || v_curr_node.id;
      ELSIF v_curr_node.node_type IN ('terminal_approved', 'terminal_rejected') THEN
        CONTINUE;
      END IF;

      IF v_curr_node.node_type = 'condition_gateway' THEN
        v_matched_edge := NULL;
        v_default_edge := NULL;
        FOR v_edge IN
          SELECT * FROM public.workflow_edges
          WHERE version_id = v_inst.version_id AND source_node_id = v_curr_node.id AND edge_type NOT IN ('return_for_revision', 'reject')
          ORDER BY (edge_type = 'default') ASC, priority ASC, id ASC
        LOOP
          IF v_edge.edge_type = 'default' THEN v_default_edge := v_edge;
          ELSIF v_matched_edge.id IS NULL AND public.wf_eval_condition(v_edge.condition_json, COALESCE(v_inst.context_snapshot, '{}'::jsonb)) THEN
            v_matched_edge := v_edge;
          END IF;
        END LOOP;
        IF v_matched_edge.id IS NULL THEN v_matched_edge := v_default_edge; END IF;
        IF v_matched_edge.id IS NOT NULL AND NOT (v_matched_edge.target_node_id = ANY(v_visited)) THEN
          v_queue := v_queue || v_matched_edge.target_node_id;
        END IF;
      ELSE
        FOR v_edge IN
          SELECT * FROM public.workflow_edges
          WHERE version_id = v_inst.version_id AND source_node_id = v_curr_node.id AND edge_type NOT IN ('return_for_revision', 'reject')
          ORDER BY priority ASC, id ASC
        LOOP
          IF v_edge.edge_type <> 'conditional' OR public.wf_eval_condition(v_edge.condition_json, COALESCE(v_inst.context_snapshot, '{}'::jsonb)) THEN
            IF NOT (v_edge.target_node_id = ANY(v_visited)) THEN
              v_queue := v_queue || v_edge.target_node_id;
            END IF;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  v_total := COALESCE(array_length(v_role_ids, 1), 0);

  IF v_active_node_id IS NOT NULL AND v_total > 0 THEN
    FOR v_i IN 1..v_total LOOP
      IF v_role_ids[v_i] = v_active_node_id THEN
        v_curr_idx := v_i;
        v_completed := GREATEST(0, v_i - 1);
        EXIT;
      END IF;
    END LOOP;

    PERFORM set_config('app.wf_internal_call', '1', true);

    SELECT COALESCE(jsonb_agg(COALESCE(a.full_name, 'Officer') ORDER BY a.full_name), '[]'::jsonb)
      INTO v_curr_assignees
    FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_active_node_id) a;

    IF v_curr_idx IS NOT NULL AND v_curr_idx < v_total THEN
      SELECT * INTO v_next_node FROM public.workflow_nodes WHERE id = v_role_ids[v_curr_idx + 1];
      IF FOUND THEN
        SELECT COALESCE(jsonb_agg(COALESCE(a.full_name, 'Officer') ORDER BY a.full_name), '[]'::jsonb)
          INTO v_next_assignees
        FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_next_node.id) a;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'currentStepIndex', v_curr_idx,
    'totalSteps', v_total,
    'completedSteps', v_completed,
    'currentAssignees', v_curr_assignees,
    'nextNodeLabel', v_next_node.label,
    'nextRoleLabel', CASE WHEN v_next_node.id IS NOT NULL THEN public.wf_role_label(v_next_node.target_role_key) ELSE NULL END,
    'nextAssignees', v_next_assignees
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.wf_instance_progress_summary(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wf_instance_progress_summary(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.wf_instance_progress_summary(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.wf_active_entity_states(p_entity_type text, p_entity_ids text[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_result jsonb := '{}'::jsonb;
BEGIN
  IF v_actor IS NULL OR p_entity_ids IS NULL OR array_length(p_entity_ids, 1) IS NULL THEN
    RETURN '{}'::jsonb;
  END IF;

  SELECT COALESCE(jsonb_object_agg(sub.entity_id, sub.payload), '{}'::jsonb)
    INTO v_result
  FROM (
    SELECT DISTINCT ON (i.entity_id)
      i.entity_id,
      jsonb_build_object(
        'instanceId', i.id,
        'workflowKey', b.workflow_key,
        'workflowName', b.name,
        'instanceStatus', i.status,
        'tokenId', t.id,
        'nodeId', n.id,
        'nodeLabel', n.label,
        'targetRoleKey', n.target_role_key,
        'targetRoleLabel', public.wf_role_label(n.target_role_key),
        'approvalPolicy', n.approval_policy,
        'approvalsRecorded', CASE
          WHEN t.id IS NOT NULL AND n.approval_policy = 'all_in_scope' THEN (
            SELECT count(DISTINCT l.actor_user_id)::int
            FROM public.workflow_action_logs l
            WHERE l.token_id = t.id AND l.action = 'approve' AND l.actor_user_id IS NOT NULL
          )
          ELSE 0
        END,
        'approvalsRequired', CASE
          WHEN t.id IS NOT NULL AND n.approval_policy = 'all_in_scope'
               AND COALESCE(n.target_role_key, '') NOT IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN (
            SELECT GREATEST(1, count(DISTINCT a.user_id))::int
            FROM public.wf_resolve_instance_node_assignees(i.id, n.id) a
          )
          ELSE 1
        END,
        'dueAt', t.due_at,
        'canAct', CASE WHEN t.id IS NOT NULL THEN public.can_act_on_workflow_token(v_actor, t.id) ELSE false END,
        'canReturn', CASE WHEN n.id IS NOT NULL THEN EXISTS (
          SELECT 1 FROM public.workflow_edges e WHERE e.source_node_id = n.id AND e.edge_type = 'return_for_revision'
        ) ELSE false END,
        'canReject', CASE WHEN n.id IS NOT NULL THEN EXISTS (
          SELECT 1 FROM public.workflow_edges e WHERE e.source_node_id = n.id AND e.edge_type = 'reject'
        ) ELSE false END
      ) || public.wf_instance_progress_summary(i.id) AS payload
    FROM public.workflow_instances i
    JOIN public.workflow_blueprints b ON b.id = i.blueprint_id
    LEFT JOIN public.workflow_active_tokens t ON t.instance_id = i.id AND t.token_status = 'pending'
    LEFT JOIN public.workflow_nodes n ON n.id = t.node_id
    WHERE i.entity_type = p_entity_type
      AND i.entity_id = ANY(p_entity_ids)
      AND i.status IN ('in_progress', 'returned')
      AND public.wf_user_can_view_instance(v_actor, i.id)
    ORDER BY i.entity_id, (t.id IS NOT NULL AND public.can_act_on_workflow_token(v_actor, t.id)) DESC, i.started_at DESC, t.entered_at DESC
  ) sub;

  RETURN v_result;
END;
$function$;
