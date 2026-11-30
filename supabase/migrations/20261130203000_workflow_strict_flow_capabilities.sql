-- Enforce strict per-flow capability rules & single-terminal anchors in wf_validate_version:
-- 1. Strictly 1 Submission AND strictly 1 Final Approval (blocks duplicate Final Approval stages)
-- 2. Disallow Amount Check (condition_gateway) on non-financial flows (task/subtask/project_opening/project_closeout)
-- 3. Disallow Rejection (terminal_rejected / reject edges) on work output & closeout flows (task/subtask/project_closeout), and allow at most 1 Rejection stage where supported
-- 4. Block mismatched dynamic sub-roles (e.g. subtask_lead/task_lead on non-work flows) as hard errors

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
  v_staff_count int;
  v_is_subrole boolean;
BEGIN
  SELECT COALESCE(b.entity_type, '') INTO v_entity_type
  FROM public.workflow_versions v
  JOIN public.workflow_blueprints b ON b.id = v.blueprint_id
  WHERE v.id = p_version_id;

  v_allow_amount_check := v_entity_type NOT IN (
    'task_submission', 'subtask_submission', 'project_opening', 'project_closeout'
  );
  v_allow_rejection := v_entity_type NOT IN (
    'task_submission', 'subtask_submission', 'project_closeout'
  );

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
      IF NOT v_allow_amount_check THEN
        v_errors := v_errors || jsonb_build_object(
          'code', 'disallowed_amount_check',
          'nodeId', v_rec.id,
          'message', format('Remove Amount Check "%s" — this flow does not have a ₱ request amount.', v_rec.label)
        );
      ELSE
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
        IF (v_rec.target_role_key = 'subtask_lead' AND v_entity_type <> 'subtask_submission')
           OR (v_rec.target_role_key IN ('task_lead', 'nearest_lead') AND v_entity_type NOT IN ('task_submission', 'subtask_submission'))
           OR (v_rec.target_role_key = 'project_lead' AND v_entity_type IN ('office_petty_cash', 'project_opening')) THEN
          v_errors := v_errors || jsonb_build_object(
            'code', 'subrole_context_mismatch',
            'nodeId', v_rec.id,
            'roleKey', v_rec.target_role_key,
            'message', format('"%s" cannot use %s on this flow type. Pick an approver role that exists for this request.', v_rec.label, public.wf_role_label(v_rec.target_role_key))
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
