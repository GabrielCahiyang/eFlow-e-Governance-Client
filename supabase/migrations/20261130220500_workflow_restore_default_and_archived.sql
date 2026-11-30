-- Add Admin Restore RPCs for Approval Flows Studio:
-- 1. wf_restore_archived_version(p_source_version_id uuid) -> clones any archived version into a new editable Draft v(max+1).
-- 2. wf_restore_default_flow(p_blueprint_id uuid) -> restores the exact original LEDIPO system default graph into a new editable Draft v(max+1).
-- Both preserve full version history and keep Publish governed by validation + Strict Active-Project Lock.

CREATE OR REPLACE FUNCTION public.wf_restore_archived_version(p_source_version_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_src public.workflow_versions;
  v_bp public.workflow_blueprints;
  v_next_num int;
  v_new_ver_id uuid;
  v_node_map jsonb := '{}'::jsonb;
  v_node record;
  v_new_node_id uuid;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Admin can restore approval flow versions.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_src FROM public.workflow_versions WHERE id = p_source_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Archived version not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_src.status <> 'archived' THEN
    RAISE EXCEPTION 'Select an archived version to restore.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = v_src.blueprint_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval flow not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE(max(version_number), 0) + 1 INTO v_next_num
  FROM public.workflow_versions WHERE blueprint_id = v_src.blueprint_id;

  INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, viewport_json, created_by)
  VALUES (v_src.blueprint_id, v_next_num, 'draft', v_src.layout_direction, v_src.viewport_json, v_actor)
  RETURNING id INTO v_new_ver_id;

  FOR v_node IN SELECT * FROM public.workflow_nodes WHERE version_id = v_src.id LOOP
    INSERT INTO public.workflow_nodes (
      version_id, node_key, label, node_type, target_role_key, scope_resolution,
      specific_office_id, approval_policy, join_policy, action_hook,
      require_remarks_on_return, sla_hours, config_json, position_x, position_y
    )
    VALUES (
      v_new_ver_id, v_node.node_key, v_node.label, v_node.node_type, v_node.target_role_key, v_node.scope_resolution,
      v_node.specific_office_id, v_node.approval_policy, v_node.join_policy, v_node.action_hook,
      v_node.require_remarks_on_return, v_node.sla_hours, v_node.config_json, v_node.position_x, v_node.position_y
    )
    RETURNING id INTO v_new_node_id;

    v_node_map := v_node_map || jsonb_build_object(v_node.id::text, v_new_node_id::text);
  END LOOP;

  INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority, condition_json)
  SELECT
    v_new_ver_id,
    (v_node_map->>(e.source_node_id::text))::uuid,
    (v_node_map->>(e.target_node_id::text))::uuid,
    e.edge_type,
    e.label,
    e.priority,
    e.condition_json
  FROM public.workflow_edges e
  WHERE e.version_id = v_src.id
    AND v_node_map ? (e.source_node_id::text)
    AND v_node_map ? (e.target_node_id::text);

  SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;
  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, after_data)
  VALUES (
    v_actor,
    COALESCE(v_actor_name, 'Admin'),
    'workflow_version',
    v_new_ver_id::text,
    'workflow.version_restored',
    format('%s (v%s from archived v%s)', v_bp.name, v_next_num, v_src.version_number),
    format('Restored archived v%s of %s into draft v%s', v_src.version_number, v_bp.name, v_next_num),
    jsonb_build_object('blueprint_id', v_bp.id, 'source_version_id', v_src.id, 'source_version_number', v_src.version_number, 'new_version_number', v_next_num)
  );

  RETURN v_new_ver_id;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_restore_archived_version(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.wf_restore_default_flow(p_blueprint_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_bp public.workflow_blueprints;
  v_next_num int;
  v_new_ver_id uuid;
  n_start uuid;
  n_gw uuid;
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
    'subtask_review_flow',
    'task_review_flow',
    'project_opening_approval',
    'project_funding_approval',
    'project_closeout_seal',
    'cash_advance_approval',
    'office_petty_cash_flow'
  ) THEN
    RAISE EXCEPTION 'Only built-in LEDIPO system flows have a factory default template.' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(max(version_number), 0) + 1 INTO v_next_num
  FROM public.workflow_versions WHERE blueprint_id = v_bp.id;

  INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, created_by)
  VALUES (v_bp.id, v_next_num, 'draft', 'TB', v_actor)
  RETURNING id INTO v_new_ver_id;

  -- 1. Subtask Output Review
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

  -- 2. Task Output Review
  ELSIF v_bp.workflow_key = 'task_review_flow' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Work Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_review', 'Office Head Review', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Completed & Verified', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'approve_task_output', 260, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit for review', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Approve work', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Request changes', 20);

  -- 3. Project Opening Approval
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

  -- 4. Project Funding Approval
  ELSIF v_bp.workflow_key = 'project_funding_approval' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start_funding', 'Funding Request Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_fund_cert', 'Accounting Fund Certification', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 210)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'funding_certified', 'Funding Certified', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'approve_project_funding', 140, 390)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'funding_declined', 'Funding Declined', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 390)
    RETURNING id INTO n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Request funding', 10),
      (v_new_ver_id, n_step1, n_ok, 'approve', 'Certify funds', 10),
      (v_new_ver_id, n_step1, n_rej, 'reject', 'Decline', 20),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 30);

  -- 5. Project Closeout & Seal
  ELSIF v_bp.workflow_key = 'project_closeout_seal' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Closeout Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_clear', 'Accounting Clearance', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 200)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_seal', 'Office Head Seal', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 48, 260, 360)
    RETURNING id INTO n_step2;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Sealed & Archived', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'seal_project_archive', 260, 520)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit closeout', 10),
      (v_new_ver_id, n_step1, n_step2, 'approve', 'Clear financials', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20),
      (v_new_ver_id, n_step2, n_ok, 'approve', 'Approve & Seal', 10),
      (v_new_ver_id, n_step2, n_start, 'return_for_revision', 'Send back', 20);

  -- 6. Cash Advance & Liquidation
  ELSIF v_bp.workflow_key = 'cash_advance_approval' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Cash Request Submitted', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, config_json, position_x, position_y)
    VALUES (v_new_ver_id, 'amount_check', 'Amount ₱50,000 or more?', 'condition_gateway', 'same_office_as_requester', 'any_one', 'any_incoming', '{"field":"amount","op":"gte","value":50000}'::jsonb, 260, 190)
    RETURNING id INTO n_gw;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_endorse', 'Office Head Approval', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 90, 350)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_release', 'Accounting Verification', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 520)
    RETURNING id INTO n_step2;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Approved for Release', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'release_petty_cash', 140, 690)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'rejected', 'Rejected', 'terminal_rejected', 'same_office_as_requester', 'any_one', 'any_incoming', 440, 690)
    RETURNING id INTO n_rej;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority, condition_json)
    VALUES
      (v_new_ver_id, n_start, n_gw, 'approve', 'Submit', 10, NULL),
      (v_new_ver_id, n_gw, n_step1, 'conditional', '₱50,000 or more', 10, '{"field":"amount","op":"gte","value":50000}'::jsonb),
      (v_new_ver_id, n_gw, n_step2, 'default', 'Under ₱50,000', 20, NULL),
      (v_new_ver_id, n_step1, n_step2, 'approve', 'Approve', 10, NULL),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20, NULL),
      (v_new_ver_id, n_step2, n_ok, 'approve', 'Approve & Release', 10, NULL),
      (v_new_ver_id, n_step2, n_start, 'return_for_revision', 'Send back', 20, NULL),
      (v_new_ver_id, n_step2, n_rej, 'reject', 'Reject', 30, NULL);

  -- 7. Office Petty Cash
  ELSIF v_bp.workflow_key = 'office_petty_cash_flow' THEN
    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, position_x, position_y)
    VALUES (v_new_ver_id, 'start', 'Petty Cash Request', 'start', 'same_office_as_requester', 'any_one', 'any_incoming', 260, 40)
    RETURNING id INTO n_start;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'head_endorse', 'Office Head Approval', 'role_step', 'head', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 200)
    RETURNING id INTO n_step1;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, approval_policy, join_policy, require_remarks_on_return, sla_hours, position_x, position_y)
    VALUES (v_new_ver_id, 'accounting_disburse', 'Accounting Staff Release', 'role_step', 'accounting_staff', 'same_office_as_requester', 'any_one', 'any_incoming', true, 24, 260, 360)
    RETURNING id INTO n_step2;

    INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, scope_resolution, approval_policy, join_policy, action_hook, position_x, position_y)
    VALUES (v_new_ver_id, 'approved', 'Released & Settled', 'terminal_approved', 'same_office_as_requester', 'any_one', 'any_incoming', 'release_office_petty_cash', 260, 520)
    RETURNING id INTO n_ok;

    INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
    VALUES
      (v_new_ver_id, n_start, n_step1, 'approve', 'Submit request', 10),
      (v_new_ver_id, n_step1, n_step2, 'approve', 'Approve', 10),
      (v_new_ver_id, n_step1, n_start, 'return_for_revision', 'Send back', 20),
      (v_new_ver_id, n_step2, n_ok, 'approve', 'Release & Settle', 10),
      (v_new_ver_id, n_step2, n_start, 'return_for_revision', 'Send back', 20);
  END IF;

  SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;
  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, after_data)
  VALUES (
    v_actor,
    COALESCE(v_actor_name, 'Admin'),
    'workflow_version',
    v_new_ver_id::text,
    'workflow.default_restored',
    format('%s (v%s LEDIPO Default)', v_bp.name, v_next_num),
    format('Restored original LEDIPO default template for %s into draft v%s', v_bp.name, v_next_num),
    jsonb_build_object('blueprint_id', v_bp.id, 'workflow_key', v_bp.workflow_key, 'new_version_number', v_next_num)
  );

  RETURN v_new_ver_id;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_restore_default_flow(uuid) TO authenticated;
