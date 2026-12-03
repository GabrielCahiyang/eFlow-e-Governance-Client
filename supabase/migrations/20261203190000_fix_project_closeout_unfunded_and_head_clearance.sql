-- ============================================================================
-- Fix Project Closeout & Seal for Unfunded Projects + Office Head Clearance
--
-- Fixes three interlocked issues:
-- 1. Unfunded projects (funding_not_required = true with zero funding, budget
--    allocations, petty cash requests, or office petty cash assignments) were
--    falsely blocked by Accounting Clearance in complete_project().
--    Accounting Clearance stages on project_closeout are now skipped whenever
--    public.project_has_financial_activity(project_id) is FALSE.
-- 2. When a funded project (or custom non-accounting Stage 1) DOES require
--    Stage 1 closeout clearance before completion, get_project_completion_readiness
--    now exposes hasProjectFinancialActivity, requiresCloseoutApprovalFlow,
--    closeoutStage1Label, and sets canRequestCompletionReview = true for the
--    Office Head too so ProjectCompleteDialog renders a real Submit button
--    instead of a doomed Confirm completion button.
-- 3. When the Office Head initiates closeout on a funded project and an
--    independent Stage 1 approver (e.g., Accounting Staff) approves, Stage 2
--    (Office Head Sign-off) no longer deadlocks with 0 assignees (SoD self-block)
--    — it auto-confirms cleanly and completes the project.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Project Financial Activity Detector
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.project_has_financial_activity(p_project_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN p_project_id IS NULL THEN false
    ELSE (
      EXISTS (
        SELECT 1
        FROM eflow_project.funding f
        WHERE f.project_id = p_project_id
      )
      OR EXISTS (
        SELECT 1
        FROM eflow_project.funding_requests fr
        WHERE fr.project_id = p_project_id
          AND fr.status NOT IN ('cancelled', 'rejected')
      )
      OR EXISTS (
        SELECT 1
        FROM public.petty_cash_requests r
        JOIN public.tasks t ON t.id = r.task_id
        WHERE t.linked_project_id = p_project_id
          AND r.status NOT IN ('cancelled', 'rejected')
      )
      OR EXISTS (
        SELECT 1
        FROM public.work_cash_assignments wca
        JOIN public.tasks t ON t.id = wca.task_id
        WHERE t.linked_project_id = p_project_id
          AND wca.status = 'active'
      )
      OR EXISTS (
        SELECT 1
        FROM public.work_budget_allocations a
        JOIN public.tasks t ON t.id = a.task_id
        WHERE t.linked_project_id = p_project_id
          AND a.status NOT IN ('cancelled', 'rejected')
      )
    )
  END;
$function$;

REVOKE ALL ON FUNCTION public.project_has_financial_activity(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.project_has_financial_activity(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.project_has_financial_activity(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Effective Project Closeout Stage 1 Clearance Resolver
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_project_closeout_clearance_state(
  p_project_id uuid,
  p_actor_id uuid DEFAULT auth.uid()
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_proj public.projects;
  v_has_fin boolean := false;
  v_ver_id uuid;
  v_curr_node public.workflow_nodes;
  v_next_edge public.workflow_edges;
  v_default_edge public.workflow_edges;
  v_edge record;
  v_depth int := 0;
  v_ctx jsonb;
  v_first_uid uuid := NULL;
  v_is_actor_head boolean := false;
  v_esc_mode text;
  v_esc_role text;
BEGIN
  SELECT * INTO v_proj FROM public.projects WHERE id = p_project_id;
  IF v_proj.id IS NULL THEN
    RETURN jsonb_build_object(
      'hasFinancialActivity', false,
      'requiresClearance', false,
      'firstStageLabel', NULL,
      'firstStageRoleKey', NULL,
      'firstReviewerId', NULL
    );
  END IF;

  v_has_fin := public.project_has_financial_activity(p_project_id);
  v_is_actor_head := (p_actor_id IS NOT NULL AND public.phase2_is_office_head(p_actor_id, v_proj.org_id));

  -- If a completed closeout workflow already cleared this project, no further Stage 1 clearance is required
  IF EXISTS (
    SELECT 1 FROM public.workflow_instances wi
    WHERE wi.entity_type = 'project_closeout'
      AND wi.entity_id = p_project_id::text
      AND wi.status = 'completed'
  ) THEN
    RETURN jsonb_build_object(
      'hasFinancialActivity', v_has_fin,
      'requiresClearance', false,
      'firstStageLabel', NULL,
      'firstStageRoleKey', NULL,
      'firstReviewerId', NULL
    );
  END IF;

  SELECT v.id INTO v_ver_id
  FROM public.workflow_blueprints b
  JOIN public.workflow_versions v ON v.blueprint_id = b.id
  WHERE b.workflow_key = 'project_closeout_seal'
    AND b.is_active IS TRUE
    AND v.status = 'published'
  LIMIT 1;

  IF v_ver_id IS NULL THEN
    RETURN jsonb_build_object(
      'hasFinancialActivity', v_has_fin,
      'requiresClearance', false,
      'firstStageLabel', NULL,
      'firstStageRoleKey', NULL,
      'firstReviewerId', NULL
    );
  END IF;

  SELECT * INTO v_curr_node
  FROM public.workflow_nodes
  WHERE version_id = v_ver_id AND node_type = 'start'
  LIMIT 1;

  v_ctx := jsonb_build_object(
    'project_id', v_proj.id,
    'has_financial_activity', v_has_fin
  );

  WHILE v_curr_node.id IS NOT NULL AND v_depth < 24 LOOP
    v_depth := v_depth + 1;
    v_next_edge := NULL;
    v_default_edge := NULL;

    IF v_curr_node.node_type = 'condition_gateway' THEN
      FOR v_edge IN
        SELECT * FROM public.workflow_edges
        WHERE version_id = v_ver_id
          AND source_node_id = v_curr_node.id
          AND edge_type NOT IN ('return_for_revision', 'reject')
        ORDER BY (edge_type = 'default') ASC, priority ASC, id ASC
      LOOP
        IF v_edge.edge_type = 'default' THEN
          v_default_edge := v_edge;
        ELSIF v_next_edge.id IS NULL AND public.wf_eval_condition(v_edge.condition_json, v_ctx) THEN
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
      EXIT;
    END IF;

    SELECT * INTO v_curr_node FROM public.workflow_nodes WHERE id = v_next_edge.target_node_id;
    IF NOT FOUND OR v_curr_node.node_type IN ('terminal_approved', 'terminal_rejected') THEN
      EXIT;
    END IF;

    IF v_curr_node.node_type = 'role_step' THEN
      -- Accounting Clearance does not apply to projects with zero budget / petty cash activity
      IF v_curr_node.target_role_key = 'accounting_staff' AND NOT v_has_fin THEN
        CONTINUE;
      END IF;

      -- If the first applicable stage IS Office Head Sign-off and the actor IS the Office Head,
      -- no independent pre-Head clearance stage is required.
      IF v_curr_node.target_role_key = 'head' AND v_is_actor_head THEN
        RETURN jsonb_build_object(
          'hasFinancialActivity', v_has_fin,
          'requiresClearance', false,
          'firstStageLabel', v_curr_node.label,
          'firstStageRoleKey', v_curr_node.target_role_key,
          'firstReviewerId', NULL
        );
      END IF;

      -- Resolve eligible independent approvers for this first applicable stage
      IF v_curr_node.target_role_key = 'project_lead' THEN
        SELECT p.id INTO v_first_uid
        FROM public.profiles p
        WHERE p.id = v_proj.project_lead_id
          AND p.is_active IS TRUE
          AND p.role <> 'admin'
          AND (p_actor_id IS NULL OR p.id <> p_actor_id)
        LIMIT 1;
      ELSE
        SELECT p.id INTO v_first_uid
        FROM public.profiles p
        WHERE p.is_active IS TRUE
          AND p.role <> 'admin'
          AND (p_actor_id IS NULL OR p.id <> p_actor_id)
          AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_curr_node.target_role_key
          AND (
            v_curr_node.scope_resolution = 'any_office_global'
            OR (v_curr_node.scope_resolution = 'specific_office' AND p.org_id = v_curr_node.specific_office_id)
            OR (v_curr_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
                AND (v_proj.org_id IS NULL OR p.org_id = v_proj.org_id))
          )
        ORDER BY p.full_name
        LIMIT 1;
      END IF;

      -- Check configured manual/auto escalation fallback if sole role holder is the actor
      IF v_first_uid IS NULL THEN
        v_esc_mode := lower(btrim(COALESCE(v_curr_node.config_json->>'sod_escalation_mode', 'none')));
        IF v_esc_mode = 'manual' THEN
          v_esc_role := NULLIF(btrim(COALESCE(v_curr_node.config_json->>'sod_escalation_role_key', '')), '');
          IF v_esc_role IS NOT NULL AND v_esc_role <> 'admin' THEN
            SELECT p.id INTO v_first_uid
            FROM public.profiles p
            WHERE p.is_active IS TRUE
              AND p.role <> 'admin'
              AND (p_actor_id IS NULL OR p.id <> p_actor_id)
              AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_esc_role
              AND (v_proj.org_id IS NULL OR p.org_id = v_proj.org_id)
            ORDER BY p.full_name
            LIMIT 1;
          END IF;
        ELSIF v_esc_mode = 'auto' AND NOT v_is_actor_head THEN
          SELECT p.id INTO v_first_uid
          FROM public.profiles p
          WHERE p.is_active IS TRUE
            AND p.role = 'head'
            AND (p_actor_id IS NULL OR p.id <> p_actor_id)
            AND (v_proj.org_id IS NULL OR p.org_id = v_proj.org_id)
          ORDER BY p.full_name
          LIMIT 1;
        END IF;
      END IF;

      RETURN jsonb_build_object(
        'hasFinancialActivity', v_has_fin,
        'requiresClearance', (v_first_uid IS NOT NULL),
        'firstStageLabel', v_curr_node.label,
        'firstStageRoleKey', v_curr_node.target_role_key,
        'firstReviewerId', v_first_uid
      );
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'hasFinancialActivity', v_has_fin,
    'requiresClearance', false,
    'firstStageLabel', NULL,
    'firstStageRoleKey', NULL,
    'firstReviewerId', NULL
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.wf_project_closeout_clearance_state(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wf_project_closeout_clearance_state(uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.wf_project_closeout_clearance_state(uuid, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Update complete_project to respect unfunded projects & applicable Stage 1
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.complete_project(p_project_id uuid, p_note text DEFAULT NULL::text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  project_row public.projects;
  v_readiness jsonb;
  v_closeout jsonb;
  v_actor_name text;
  v_notify_id uuid;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (COALESCE(current_setting('app.wf_syncing_domain', true), '') = '1');
  v_clearance jsonb;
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

  -- Require Stage 1 clearance ONLY when an applicable independent Stage 1 exists
  -- (Accounting Clearance is automatically skipped for projects with no budget / petty cash activity).
  IF NOT v_syncing THEN
    v_clearance := public.wf_project_closeout_clearance_state(p_project_id, auth.uid());
    IF COALESCE((v_clearance->>'requiresClearance')::boolean, false) IS TRUE THEN
      RAISE EXCEPTION 'Submit Project Closeout for "%" first so the configured approval flow completes before marking the project complete.',
        COALESCE(NULLIF(v_clearance->>'firstStageLabel', ''), 'closeout clearance')
        USING ERRCODE = '42501';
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
$function$;

-- ----------------------------------------------------------------------------
-- 4. Update request_project_completion_review to use applicable Stage 1 & pass financial flag
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_project_completion_review(p_project_id uuid, p_note text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_lead_name text;
  v_reviewer_id uuid;
  p public.projects;
  v_readiness jsonb;
  v_clearance jsonb;
  v_has_fin boolean := false;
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

  v_clearance := public.wf_project_closeout_clearance_state(p.id, v_uid);
  v_has_fin := COALESCE((v_clearance->>'hasFinancialActivity')::boolean, false);
  v_reviewer_id := public.wf_safe_uuid(v_clearance->>'firstReviewerId');

  IF v_reviewer_id IS NULL THEN
    IF public.phase2_is_office_head(v_uid, p.org_id) THEN
      RAISE EXCEPTION 'No separate closeout clearance stage applies — you may mark this project complete directly.' USING ERRCODE = '22023';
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
    jsonb_build_object('completionReviewStatus', 'requested', 'hasFinancialActivity', v_has_fin),
    p.org_id
  );

  v_wf_inst_id := public.wf_sync_entity_instance_start(
    'project_closeout_seal', 'project_closeout', p.id::text,
    'Project Closeout: ' || p.title, p.org_id, p.id, v_uid,
    jsonb_build_object('project_id', p.id, 'has_financial_activity', v_has_fin)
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
$function$;

-- ----------------------------------------------------------------------------
-- 5. Update wf_enter_node_internal:
--    (a) Auto-skip accounting_staff stages on unfunded project_closeout
--    (b) Prevent Stage 2 Office Head Sign-off 0-assignee deadlock when Office
--        Head initiated closeout and an independent Stage 1 already approved
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wf_enter_node_internal(p_instance_id uuid, p_node_id uuid, p_depth integer DEFAULT 0)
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
  v_closeout_project_id uuid := NULL;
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
      -- Auto-skip Accounting Clearance on unfunded projects (no Office Budget or petty cash activity)
      IF v_inst.entity_type = 'project_closeout' AND v_node.target_role_key = 'accounting_staff' THEN
        v_closeout_project_id := COALESCE(v_inst.project_id, public.wf_safe_uuid(v_inst.entity_id));
        IF v_closeout_project_id IS NOT NULL AND NOT public.project_has_financial_activity(v_closeout_project_id) THEN
          INSERT INTO public.workflow_action_logs (
            instance_id, node_id, node_label_snapshot, action, remarks, metadata_json
          )
          VALUES (
            p_instance_id, v_node.id, v_node.label, 'system_advance',
            format('Skipped "%s" — this project has no Office Budget or petty cash activity.', v_node.label),
            jsonb_build_object('accounting_not_applicable', true)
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

      v_is_subrole := COALESCE(v_node.target_role_key, '') IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead');
      v_esc_mode := lower(btrim(COALESCE(v_node.config_json->>'sod_escalation_mode', 'none')));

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

            SELECT a.role_key INTO v_resolved_esc_role
            FROM public.wf_resolve_instance_node_assignees(v_inst.id, v_node.id) a
            LIMIT 1;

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

      -- Anti-double-approval guard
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

      -- If the Office Head initiated project_closeout and an independent Stage 1 already approved,
      -- auto-confirm the Office Head Sign-off stage instead of deadlocking with 0 assignees.
      IF v_assignee_count = 0
         AND v_inst.entity_type = 'project_closeout'
         AND v_node.target_role_key = 'head'
         AND v_inst.requester_id IS NOT NULL
         AND public.phase2_is_office_head(v_inst.requester_id, v_inst.origin_office_id)
         AND EXISTS (
           SELECT 1 FROM public.workflow_action_logs l
           WHERE l.instance_id = p_instance_id
             AND l.acted_at >= v_round_since
             AND l.action = 'approve'
             AND l.actor_user_id IS DISTINCT FROM v_inst.requester_id
         ) THEN
        INSERT INTO public.workflow_action_logs (
          instance_id, node_id, actor_user_id, node_label_snapshot, action, remarks, metadata_json
        )
        VALUES (
          p_instance_id, v_node.id, v_inst.requester_id, v_node.label, 'system_advance',
          format('Auto-confirmed "%s": Office Head initiated closeout and independent clearance was approved.', v_node.label),
          jsonb_build_object('head_requester_confirmed', true, 'actor_user_id', v_inst.requester_id)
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
-- 6. Update wf_get_entity_approval_journey & wf_instance_progress_summary
--    to omit non-applicable Accounting stages on unfunded project_closeout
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
  v_closeout_has_fin boolean := true;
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

  IF v_inst.entity_type = 'project_closeout' THEN
    v_closeout_has_fin := public.project_has_financial_activity(COALESCE(v_inst.project_id, public.wf_safe_uuid(v_inst.entity_id)));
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
        IF NOT (v_inst.entity_type = 'project_closeout' AND v_curr_node.target_role_key = 'accounting_staff' AND NOT v_closeout_has_fin) THEN
          v_ordered_role_ids := v_ordered_role_ids || v_curr_node.id;
        END IF;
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
        OR COALESCE((l.metadata_json->>'head_requester_confirmed')::boolean, false) IS TRUE
      )
    ORDER BY l.acted_at DESC
    LIMIT 1;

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

    IF v_pending_tok.id IS NOT NULL THEN
      v_stage_status := 'active';
      IF v_current_step_idx IS NULL THEN
        v_current_step_idx := v_step_idx;
      END IF;
    ELSIF v_inst.status = 'rejected' AND v_decision_log.action = 'reject' THEN
      v_stage_status := 'rejected';
    ELSIF v_inst.status = 'returned' AND v_decision_log.action = 'return' THEN
      v_stage_status := 'returned';
    ELSIF v_sod_log.id IS NOT NULL AND COALESCE((v_sod_log.metadata_json->>'head_requester_confirmed')::boolean, false) IS TRUE THEN
      v_stage_status := 'completed';
      v_completed_steps := v_completed_steps + 1;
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

    v_esc_mode := lower(btrim(COALESCE(v_node.config_json->>'sod_escalation_mode', 'none')));
    v_sod_json := NULL;

    IF v_sod_log.id IS NOT NULL AND COALESCE((v_sod_log.metadata_json->>'head_requester_confirmed')::boolean, false) IS FALSE THEN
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
  v_closeout_has_fin boolean := true;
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

  IF v_inst.entity_type = 'project_closeout' THEN
    v_closeout_has_fin := public.project_has_financial_activity(COALESCE(v_inst.project_id, public.wf_safe_uuid(v_inst.entity_id)));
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
        IF NOT (v_inst.entity_type = 'project_closeout' AND v_curr_node.target_role_key = 'accounting_staff' AND NOT v_closeout_has_fin) THEN
          v_role_ids := v_role_ids || v_curr_node.id;
        END IF;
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

-- ----------------------------------------------------------------------------
-- 7. Update eflow_budget.pre_subtask_budget_closeout to surface closeout clearance
--    metadata and allow Office Head to submit Stage 1 clearance when applicable
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION eflow_budget.pre_subtask_budget_closeout(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  result jsonb;
  blockers jsonb;
  p public.projects;
  unallocated numeric := 0;
  returnable numeric := 0;
  task_lines jsonb := '[]'::jsonb;
  unallocated_sources jsonb := '[]'::jsonb;
  v_head_id uuid;
  v_lead_name text;
  v_req_name text;
  v_rev_name text;
  v_lead_active_non_head boolean := false;
  v_requires_handover boolean := false;
  v_work_blockers_count integer := 0;
  v_uid uuid := auth.uid();
  v_is_head boolean := false;
  v_closeout_summary jsonb;
  v_closeout_clearance jsonb;
  v_has_project_fin boolean := false;
  v_requires_closeout_flow boolean := false;
BEGIN
  result := eflow_phase7.baseline_completion(p_project_id);
  blockers := result->'blockers';
  SELECT * INTO p FROM public.projects WHERE id = p_project_id;

  IF p.status NOT IN ('completed', 'archived') AND p.source_collaboration_draft_id IS NULL THEN
    blockers := blockers || COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'kind', 'governance',
        'id', p.id,
        'title', c->>'label',
        'status', 'review_required',
        'detail', c->>'detail'
      ))
      FROM jsonb_array_elements(eflow_phase7.readiness(p.id)->'checks') c
      WHERE NOT (c->>'ok')::boolean
    ), '[]'::jsonb);

    blockers := blockers || COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'kind', 'task',
        'id', t.id,
        'taskId', t.id,
        'title', t.title,
        'status', 'evidence_required',
        'detail', 'An approved task submission with completion evidence is required.'
      ))
      FROM public.tasks t
      WHERE t.linked_project_id = p.id
        AND t.deleted_at IS NULL
        AND t.status = 'completed'
        AND NOT EXISTS (
          SELECT 1 FROM public.task_submissions s
          WHERE s.task_id = t.id AND s.status = 'approved'
        )
    ), '[]'::jsonb);
  END IF;

  blockers := blockers || COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'kind', 'cash',
      'id', wca.id,
      'taskId', t.id,
      'title', 'Office Petty Cash · ' || t.title || COALESCE(' → ' || s.title, ''),
      'status', COALESCE(wca.receipt_review_status, 'pending'),
      'amount', wca.amount,
      'detail', 'Obtain Accounting settlement for this Office Petty Cash assignment before completing or archiving the project.'
    ) ORDER BY wca.created_at, wca.id)
    FROM public.work_cash_assignments wca
    JOIN public.tasks t ON t.id = wca.task_id
    LEFT JOIN public.subtasks s ON s.id = wca.subtask_id
    WHERE t.linked_project_id = p.id
      AND wca.status = 'active'
      AND wca.source_kind = 'office_petty_cash'
      AND wca.receipt_review_status <> 'approved'
  ), '[]'::jsonb);

  blockers := blockers || COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'kind', 'funding',
      'id', fr.id,
      'title', 'Pending project funding certification request',
      'status', fr.status,
      'amount', ROUND(COALESCE((SELECT SUM((ln->>'amount')::numeric) FROM jsonb_array_elements(fr.lines) ln), 0), 2),
      'detail', 'Withdraw or resolve this open project funding request in the Budget tab before completing or archiving the project.'
    ) ORDER BY fr.created_at, fr.id)
    FROM eflow_project.funding_requests fr
    WHERE fr.project_id = p.id
      AND fr.status IN ('pending', 'pending_accounting')
  ), '[]'::jsonb);

  blockers := blockers || COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'kind', 'funding',
      'id', a.id,
      'taskId', t.id,
      'title', 'Pending budget allocation · ' || t.title || COALESCE(' → ' || s.title, ''),
      'status', a.status,
      'amount', a.amount,
      'detail', 'Approve or cancel this pending budget allocation proposal before completing or archiving the project.'
    ) ORDER BY a.requested_at, a.id)
    FROM public.work_budget_allocations a
    JOIN public.tasks t ON t.id = a.task_id
    LEFT JOIN public.subtasks s ON s.id = a.subtask_id
    WHERE t.linked_project_id = p.id
      AND a.status = 'pending'
  ), '[]'::jsonb);

  IF p.status IN ('planning', 'active', 'on_hold', 'completed') THEN
    WITH active_funds AS MATERIALIZED (
      SELECT f.id, f.amount, f.fiscal_year, f.partition_id, s.name AS source_name
      FROM eflow_project.funding f
      JOIN public.budget_commitments c ON c.id = f.commitment_id AND c.status = 'active'
      JOIN public.office_budget_sections s ON s.id = f.partition_id
      WHERE f.project_id = p.id AND f.amount > 0
    ),
    task_allocations AS MATERIALIZED (
      SELECT
        f.id AS funding_id,
        l.id,
        l.amount,
        t.id AS task_id,
        t.title,
        f.source_name AS name,
        f.fiscal_year,
        CASE
          WHEN t.linked_project_id = p.id THEN ROUND(public.task_budget_line_available(l.id, NULL), 2)
          ELSE 0::numeric
        END AS available
      FROM active_funds f
      JOIN public.work_budget_allocation_lines l ON l.project_funding_id = f.id
      JOIN public.work_budget_allocations a ON a.id = l.allocation_id AND a.subtask_id IS NULL AND a.status = 'approved'
      LEFT JOIN public.tasks t ON t.id = a.task_id
    ),
    source_unallocated AS (
      SELECT
        f.id AS source_id,
        f.source_name AS name,
        f.fiscal_year,
        GREATEST(0, ROUND(f.amount - COALESCE(allocated.amount, 0), 2)) AS available
      FROM active_funds f
      LEFT JOIN (
        SELECT funding_id, SUM(amount) AS amount
        FROM task_allocations
        GROUP BY funding_id
      ) allocated ON allocated.funding_id = f.id
    )
    SELECT
      ROUND(COALESCE((SELECT SUM(su.available) FROM source_unallocated su), 0), 2),
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', su.source_id,
          'source', su.name,
          'fiscalYear', su.fiscal_year,
          'available', su.available
        ) ORDER BY su.fiscal_year, lower(su.name), su.name)
        FROM source_unallocated su
        WHERE su.available > 0
      ), '[]'::jsonb),
      ROUND(COALESCE((SELECT SUM(ta.available) FROM task_allocations ta), 0), 2),
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', ta.id,
          'taskId', ta.task_id,
          'task', COALESCE(ta.title, 'Task allocation'),
          'source', ta.name,
          'fiscalYear', ta.fiscal_year,
          'available', ta.available
        ) ORDER BY ta.title, ta.name, ta.id)
        FROM task_allocations ta
        WHERE ta.available > 0
      ), '[]'::jsonb)
    INTO unallocated, unallocated_sources, returnable, task_lines;

    IF ROUND(COALESCE(returnable, 0) * 100) > 0 THEN
      blockers := blockers || jsonb_build_array(jsonb_build_object(
        'kind', 'funding',
        'id', p.id,
        'title', 'Unused task funding must be returned to the project budget',
        'status', 'unused_task_funding',
        'amount', returnable,
        'detail', 'Return all remaining unused task budget allocations (₱' || to_char(returnable, 'FM999,999,999,990.00') || ') to the project budget in the Budget tab, then return unused project funding to the Office Budget.',
        'unusedFunding', jsonb_build_object(
          'unallocated', 0,
          'taskAllocations', task_lines,
          'unallocatedSources', '[]'::jsonb
        )
      ));
    END IF;
  END IF;

  v_work_blockers_count := jsonb_array_length(blockers);

  IF p.status IN ('planning', 'active', 'on_hold', 'completed') AND ROUND(COALESCE(unallocated, 0) * 100) > 0 THEN
    blockers := blockers || jsonb_build_array(jsonb_build_object(
      'kind', 'funding',
      'id', p.id,
      'title', 'Unused project budget must be returned to Office Budget',
      'status', 'unreturned_project_funding',
      'amount', unallocated,
      'detail', 'The Office Head must manually return all remaining unallocated project funds (₱' || to_char(unallocated, 'FM999,999,999,990.00') || ') to the Office Budget via the Budget tab before marking this project complete.',
      'unusedFunding', jsonb_build_object(
        'unallocated', unallocated,
        'taskAllocations', '[]'::jsonb,
        'unallocatedSources', unallocated_sources
      )
    ));
  END IF;

  SELECT head_user_id INTO v_head_id FROM public.organizations WHERE id = p.org_id;
  SELECT full_name INTO v_lead_name FROM public.profiles WHERE id = p.project_lead_id;
  SELECT full_name INTO v_req_name FROM public.profiles WHERE id = p.completion_requested_by;
  SELECT full_name INTO v_rev_name FROM public.profiles WHERE id = p.completion_reviewed_by;

  v_lead_active_non_head := (
    p.project_lead_id IS NOT NULL
    AND v_head_id IS NOT NULL
    AND p.project_lead_id IS DISTINCT FROM v_head_id
    AND EXISTS (
      SELECT 1 FROM public.profiles lp
      WHERE lp.id = p.project_lead_id
        AND lp.is_active = true
        AND lp.org_id = p.org_id
    )
  );
  v_requires_handover := (p.source_collaboration_draft_id IS NULL AND v_lead_active_non_head);

  IF v_requires_handover
     AND p.status IN ('planning', 'active', 'on_hold')
     AND p.completion_review_status <> 'requested' THEN
    blockers := blockers || jsonb_build_array(jsonb_build_object(
      'kind', 'lead_review',
      'id', p.id,
      'title', 'Project Lead completion review required',
      'status', p.completion_review_status,
      'detail', CASE
        WHEN p.completion_review_status = 'changes_requested' THEN
          'The Office Head requested changes before marking this project complete. ' || COALESCE(v_lead_name, 'The Project Lead') || ' must resubmit for final completion review.'
        ELSE
          COALESCE(v_lead_name, 'The Project Lead') || ' must submit this project for final completion review before the Office Head can mark it complete.'
      END
    ));
  END IF;

  v_is_head := (v_uid IS NOT NULL AND public.phase2_is_office_head(v_uid, p.org_id));
  v_closeout_clearance := public.wf_project_closeout_clearance_state(p.id, v_uid);
  v_has_project_fin := COALESCE((v_closeout_clearance->>'hasFinancialActivity')::boolean, false);
  v_requires_closeout_flow := COALESCE((v_closeout_clearance->>'requiresClearance')::boolean, false);

  v_closeout_summary := CASE
    WHEN p.status IN ('completed', 'archived') AND p.financial_closeout_snapshot IS NOT NULL THEN p.financial_closeout_snapshot
    ELSE eflow_project.financial_closeout_summary(p.id)
  END;

  RETURN result || jsonb_build_object(
    'blockers', blockers,
    'canComplete', p.status IN ('planning', 'active', 'on_hold') AND jsonb_array_length(blockers) = 0,
    'workBlockersCount', v_work_blockers_count,
    'unreturnedProjectFunding', unallocated,
    'financialCloseoutSummary', v_closeout_summary,
    'hasProjectFinancialActivity', v_has_project_fin,
    'requiresCloseoutApprovalFlow', v_requires_closeout_flow,
    'closeoutStage1Label', v_closeout_clearance->>'firstStageLabel',
    'projectLeadId', p.project_lead_id,
    'projectLeadName', COALESCE(v_lead_name, ''),
    'requiresHeadCompletionReview', v_requires_handover,
    'completionReviewStatus', p.completion_review_status,
    'completionRequestedBy', p.completion_requested_by,
    'completionRequestedByName', COALESCE(v_req_name, ''),
    'completionRequestedAt', p.completion_requested_at,
    'completionRequestNote', COALESCE(p.completion_request_note, ''),
    'completionReviewFeedback', COALESCE(p.completion_review_feedback, ''),
    'completionReviewedByName', COALESCE(v_rev_name, ''),
    'completionReviewedAt', p.completion_reviewed_at,
    'canRequestCompletionReview', (
      p.status = 'active'
      AND v_uid IS NOT NULL
      AND p.completion_review_status IN ('none', 'changes_requested')
      AND v_work_blockers_count = 0
      AND (
        (v_requires_handover AND p.project_lead_id = v_uid AND NOT v_is_head)
        OR (v_is_head AND v_requires_closeout_flow AND jsonb_array_length(blockers) = 0)
      )
    ),
    'canApproveCompletion', (
      v_is_head
      AND p.status IN ('planning', 'active', 'on_hold')
      AND jsonb_array_length(blockers) = 0
    )
  );
END;
$function$;
