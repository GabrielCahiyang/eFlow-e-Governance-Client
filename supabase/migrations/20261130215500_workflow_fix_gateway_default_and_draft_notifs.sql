-- Critical Runtime Hotfix (caught by live E2E simulation!):
-- 1. Fix PostgreSQL composite IS NOT NULL trap in wf_enter_node_internal & wf_resolve_published_first_assignees:
--    Default edges on Amount Check gateways have condition_json = NULL, making `(v_matched_edge IS NOT NULL)` evaluate FALSE!
--    Use `v_matched_edge.id IS NULL` / `v_matched_edge.id IS NOT NULL` so default branches (< ₱50,000) ALWAYS route cleanly.
-- 2. Whitelist approval-flow notifications in eflow_publication.suppress_draft_notice() so Planning projects
--    (publication_state = 'draft') actually deliver Project Opening & Project Funding notifications!

CREATE OR REPLACE FUNCTION eflow_publication.suppress_draft_notice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF new.type IN (
    'project_funding_request',
    'project_funding_certification',
    'project_funding_decided',
    'project_approval_request',
    'workflow_approval',
    'workflow_completed',
    'workflow_returned',
    'workflow_rejected'
  ) OR COALESCE(new.entity_type, '') IN (
    'workflow_token',
    'workflow_instance',
    'project_approval',
    'project_funding'
  ) THEN
    RETURN new;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.publication_state = 'draft'
      AND p.id IN (new.project_id, (SELECT t.linked_project_id FROM public.tasks t WHERE t.id = new.task_id))
  ) THEN
    RETURN null;
  END IF;
  RETURN new;
END;
$function$;

CREATE OR REPLACE FUNCTION public.decide_non_head_project_approval(
  p_project uuid,
  p_approve boolean,
  p_feedback text DEFAULT ''::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  p public.projects;
  v_uid uuid := auth.uid();
  v_actor_name text;
  v_notify_id uuid;
  v_clean_feedback text := btrim(COALESCE(p_feedback, ''));
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p FROM public.projects WHERE id = p_project FOR UPDATE;
  IF p.id IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;

  v_wf_tok := public.wf_current_entity_token('project_opening', p.id::text, v_uid);

  IF NOT v_syncing AND v_wf_tok IS NULL AND NOT public.phase2_is_office_head(v_uid, p.org_id) THEN
    RAISE EXCEPTION 'Only the configured approver or appointed Office Head can approve or decline this project' USING ERRCODE = '42501';
  END IF;

  IF p.status <> 'planning' THEN
    RAISE EXCEPTION 'Only planning projects can undergo initial approval' USING ERRCODE = '23514';
  END IF;
  IF p.project_approval_status <> 'pending_head' THEN
    RAISE EXCEPTION 'This project is not awaiting initial approval' USING ERRCODE = '23514';
  END IF;
  IF NOT p_approve AND v_clean_feedback = '' THEN
    RAISE EXCEPTION 'Enter feedback explaining why this project was returned or declined' USING ERRCODE = '23514';
  END IF;
  IF char_length(v_clean_feedback) > 2000 THEN
    RAISE EXCEPTION 'Approval feedback may contain up to 2,000 characters' USING ERRCODE = '23514';
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NOT NULL THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'return' END,
      v_clean_feedback
    );
    SELECT * INTO p FROM public.projects WHERE id = p_project;
    RETURN jsonb_build_object(
      'projectId', p.id,
      'status', p.status,
      'projectApprovalStatus', p.project_approval_status
    );
  END IF;

  IF NOT v_syncing AND v_wf_tok IS NULL AND EXISTS (
    SELECT 1 FROM public.workflow_instances wi
    WHERE wi.entity_type = 'project_opening' AND wi.entity_id = p.id::text AND wi.status = 'in_progress'
  ) THEN
    RAISE EXCEPTION 'This project opening is currently waiting on another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(full_name, 'Approver') INTO v_actor_name FROM public.profiles WHERE id = v_uid;

  PERFORM pg_catalog.set_config('eflow.updating_project_approval', '1', true);
  PERFORM pg_catalog.set_config('eflow.updating_activation_schedule', '1', true);
  UPDATE public.projects
  SET project_approval_status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      project_approved_by = v_uid,
      project_approved_at = now(),
      project_approval_feedback = NULLIF(v_clean_feedback, ''),
      activation_scheduled_at = NULL,
      activation_scheduled_by = NULL,
      updated_at = now()
  WHERE id = p.id
  RETURNING * INTO p;
  PERFORM pg_catalog.set_config('eflow.updating_project_approval', '', true);
  PERFORM pg_catalog.set_config('eflow.updating_activation_schedule', '', true);

  INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
  VALUES (
    v_uid,
    'project',
    p.id::text,
    CASE WHEN p_approve THEN 'project.head_approved' ELSE 'project.head_approval_declined' END,
    p.org_id,
    jsonb_build_object('projectApprovalStatus', p.project_approval_status, 'status', p.status),
    NULLIF(v_clean_feedback, '')
  );

  FOR v_notify_id IN
    SELECT DISTINCT uid FROM unnest(ARRAY[p.created_by, p.owner_id, p.project_lead_id, p.project_approval_requested_by]) uid
    WHERE uid IS NOT NULL AND uid <> v_uid
  LOOP
    INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name, entity_type)
    VALUES (
      v_notify_id,
      'status_change',
      CASE WHEN p_approve THEN 'Project approved — waiting for activation' ELSE 'Project approval returned' END,
      CASE
        WHEN p_approve THEN v_actor_name || ' approved "' || p.title || '". Status is now Waiting for activation.'
        ELSE v_actor_name || ' returned "' || p.title || '" for revisions: ' || v_clean_feedback
      END,
      p.id,
      p.org_id,
      v_uid,
      v_actor_name,
      'project_approval'
    );
  END LOOP;

  RETURN jsonb_build_object(
    'projectId', p.id,
    'status', p.status,
    'projectApprovalStatus', p.project_approval_status
  );
END;
$function$;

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

  IF v_curr_node.id IS NULL OR v_curr_node.node_type <> 'role_step' OR v_curr_node.target_role_key IS NULL OR v_curr_node.target_role_key = 'admin' THEN
    RETURN;
  END IF;

  IF v_curr_node.target_role_key IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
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

      IF p_depth > 0 AND EXISTS (
        SELECT 1 FROM public.workflow_action_logs
        WHERE instance_id = p_instance_id AND action = 'approve'
      ) THEN
        PERFORM public.wf_execute_domain_transition(p_instance_id, 'stage_advanced', auth.uid(), v_remarks);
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
          v_inst.requester_id,
          v_requester_name,
          v_inst.origin_office_id,
          v_inst.project_id,
          v_task_id,
          v_work_node_id,
          v_fin_id,
          v_fin_type,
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
        v_inst.origin_office_id,
        v_inst.project_id,
        'workflow_instance'
      );
    END IF;
  END IF;
END;
$function$;
