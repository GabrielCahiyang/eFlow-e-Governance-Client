-- ============================================================================
-- Git Parity Migration for Hosted Workflow DAG Base RPCs, RLS & Initial Seed
-- ============================================================================
-- Restores repo-to-DB parity for the 3 base workflow migrations applied directly
-- to hosted Supabase on 2026-11-29 (20261129141752, 20261129141925, 20261129143231)
-- right after 20261129223000_dynamic_rbac_hierarchy_and_workflow_dag.sql.
-- Safe and idempotent on both fresh resets and existing databases.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.user_effective_role_key(p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role)
  FROM public.profiles p
  WHERE p.id = p_user_id
    AND p.is_active IS TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.wf_safe_uuid(p_val text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN COALESCE(p_val, '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN p_val::uuid
    ELSE NULL::uuid
  END;
$$;

CREATE OR REPLACE FUNCTION public.wf_role_label(p_role_key text)
RETURNS text
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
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
$$;

CREATE OR REPLACE FUNCTION public.wf_version_has_instances(p_version_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.workflow_instances i
    WHERE i.version_id = p_version_id
  );
$$;

CREATE OR REPLACE FUNCTION public.wf_eval_condition(p_condition jsonb, p_context jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  v_item jsonb;
  v_field text;
  v_op text;
  v_target jsonb;
  v_actual jsonb;
  v_actual_num numeric;
  v_target_num numeric;
  v_actual_txt text;
  v_target_txt text;
  v_matched boolean;
BEGIN
  IF p_condition IS NULL OR p_condition = '{}'::jsonb THEN
    RETURN true;
  END IF;

  IF p_condition ? 'all' AND jsonb_typeof(p_condition->'all') = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_condition->'all') LOOP
      IF NOT public.wf_eval_condition(v_item, p_context) THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN true;
  END IF;

  IF p_condition ? 'any' AND jsonb_typeof(p_condition->'any') = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_condition->'any') LOOP
      IF public.wf_eval_condition(v_item, p_context) THEN
        RETURN true;
      END IF;
    END LOOP;
    RETURN false;
  END IF;

  v_field := COALESCE(p_condition->>'field', '');
  v_op := COALESCE(p_condition->>'op', 'eq');
  v_target := p_condition->'value';
  v_actual := COALESCE(p_context, '{}'::jsonb)->v_field;

  IF v_op = 'exists' THEN
    RETURN v_actual IS NOT NULL AND v_actual <> 'null'::jsonb;
  END IF;

  IF v_actual IS NULL OR v_actual = 'null'::jsonb THEN
    RETURN false;
  END IF;

  v_actual_txt := COALESCE(p_context->>v_field, '');
  v_target_txt := COALESCE(p_condition->>'value', '');

  IF v_op IN ('gt', 'gte', 'lt', 'lte') THEN
    BEGIN
      v_actual_num := v_actual_txt::numeric;
      v_target_num := v_target_txt::numeric;
    EXCEPTION WHEN others THEN
      RETURN false;
    END;
    IF v_op = 'gt' THEN RETURN v_actual_num > v_target_num; END IF;
    IF v_op = 'gte' THEN RETURN v_actual_num >= v_target_num; END IF;
    IF v_op = 'lt' THEN RETURN v_actual_num < v_target_num; END IF;
    IF v_op = 'lte' THEN RETURN v_actual_num <= v_target_num; END IF;
  END IF;

  IF v_op = 'eq' THEN
    RETURN lower(v_actual_txt) = lower(v_target_txt);
  ELSIF v_op = 'neq' THEN
    RETURN lower(v_actual_txt) <> lower(v_target_txt);
  ELSIF v_op = 'in' AND jsonb_typeof(v_target) = 'array' THEN
    SELECT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(v_target) elem
      WHERE lower(elem) = lower(v_actual_txt)
    ) INTO v_matched;
    RETURN v_matched;
  ELSIF v_op = 'not_in' AND jsonb_typeof(v_target) = 'array' THEN
    SELECT NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(v_target) elem
      WHERE lower(elem) = lower(v_actual_txt)
    ) INTO v_matched;
    RETURN v_matched;
  END IF;

  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.wf_resolve_node_assignees(
  p_node_id uuid,
  p_origin_office_id uuid,
  p_requester_id uuid DEFAULT NULL
)
RETURNS TABLE(user_id uuid, full_name text, role_key text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_node public.workflow_nodes;
  v_effective_target text;
  v_requester_role text;
BEGIN
  IF auth.uid() IS NULL AND current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_node FROM public.workflow_nodes WHERE id = p_node_id;
  IF NOT FOUND OR v_node.node_type <> 'role_step' THEN
    RETURN;
  END IF;

  v_effective_target := v_node.target_role_key;
  IF v_node.scope_resolution = 'reporting_parent_role' AND p_requester_id IS NOT NULL THEN
    v_requester_role := public.user_effective_role_key(p_requester_id);
    SELECT rh.parent_role_key INTO v_effective_target
    FROM public.role_hierarchy rh
    WHERE rh.role_key = v_requester_role;
  END IF;

  IF v_effective_target IS NULL OR v_effective_target = 'admin' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    p.id AS user_id,
    p.full_name,
    COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) AS role_key
  FROM public.profiles p
  WHERE p.is_active IS TRUE
    AND p.role <> 'admin'
    AND (p_requester_id IS NULL OR p.id <> p_requester_id)
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_effective_target
    AND (
      v_node.scope_resolution = 'any_office_global'
      OR (v_node.scope_resolution = 'specific_office' AND p.org_id = v_node.specific_office_id)
      OR (v_node.scope_resolution IN ('same_office_as_requester', 'project_scoped', 'reporting_parent_role')
          AND (p_origin_office_id IS NULL OR p.org_id = p_origin_office_id))
    )
  ORDER BY p.full_name;
END;
$$;

CREATE OR REPLACE FUNCTION public.wf_create_blueprint(
  p_name text,
  p_entity_type text,
  p_description text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_name text := btrim(COALESCE(p_name, ''));
  v_entity text := lower(btrim(COALESCE(p_entity_type, 'general_request')));
  v_desc text := left(btrim(COALESCE(p_description, '')), 240);
  v_key text;
  v_bp_id uuid;
  v_ver_id uuid;
  v_n_start uuid;
  v_n_step uuid;
  v_n_done uuid;
  v_counter int := 1;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Admin can create approval flows.' USING ERRCODE = '42501';
  END IF;

  IF char_length(v_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Flow name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  v_key := regexp_replace(lower(v_name), '[^a-z0-9]+', '_', 'g');
  v_key := regexp_replace(v_key, '^_+|_+$', '', 'g');
  IF v_key = '' OR v_key !~ '^[a-z]' THEN
    v_key := 'flow_' || COALESCE(NULLIF(v_key, ''), 'custom');
  END IF;
  v_key := left(v_key, 56);
  WHILE EXISTS (SELECT 1 FROM public.workflow_blueprints WHERE workflow_key = v_key) LOOP
    v_counter := v_counter + 1;
    v_key := left(v_key, 50) || '_' || v_counter::text;
  END LOOP;

  INSERT INTO public.workflow_blueprints (workflow_key, name, entity_type, description)
  VALUES (v_key, v_name, v_entity, v_desc)
  RETURNING id INTO v_bp_id;

  INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, created_by)
  VALUES (v_bp_id, 1, 'draft', 'TB', v_actor)
  RETURNING id INTO v_ver_id;

  INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, position_x, position_y)
  VALUES (v_ver_id, 'start', 'Submitted', 'start', 220, 40)
  RETURNING id INTO v_n_start;

  INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, target_role_key, scope_resolution, position_x, position_y)
  VALUES (v_ver_id, 'head_review', 'Office Head Review', 'role_step', 'head', 'same_office_as_requester', 220, 180)
  RETURNING id INTO v_n_step;

  INSERT INTO public.workflow_nodes (version_id, node_key, label, node_type, position_x, position_y)
  VALUES (v_ver_id, 'approved', 'Approved', 'terminal_approved', 220, 340)
  RETURNING id INTO v_n_done;

  INSERT INTO public.workflow_edges (version_id, source_node_id, target_node_id, edge_type, label, priority)
  VALUES
    (v_ver_id, v_n_start, v_n_step, 'approve', 'Submit', 10),
    (v_ver_id, v_n_step, v_n_done, 'approve', 'Approve', 10),
    (v_ver_id, v_n_step, v_n_start, 'return_for_revision', 'Send back', 20);

  RETURN jsonb_build_object('blueprint_id', v_bp_id, 'workflow_key', v_key, 'version_id', v_ver_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.wf_clone_to_draft(p_blueprint_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_existing_draft uuid;
  v_source_ver public.workflow_versions;
  v_next_num int;
  v_new_ver_id uuid;
  v_node_map jsonb := '{}'::jsonb;
  v_node record;
  v_new_node_id uuid;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Admin can edit approval flows.' USING ERRCODE = '42501';
  END IF;

  SELECT id INTO v_existing_draft
  FROM public.workflow_versions
  WHERE blueprint_id = p_blueprint_id AND status = 'draft'
  ORDER BY version_number DESC
  LIMIT 1;

  IF v_existing_draft IS NOT NULL THEN
    RETURN v_existing_draft;
  END IF;

  SELECT * INTO v_source_ver
  FROM public.workflow_versions
  WHERE blueprint_id = p_blueprint_id
  ORDER BY (status = 'published') DESC, version_number DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No version found for this approval flow.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE(max(version_number), 0) + 1 INTO v_next_num
  FROM public.workflow_versions WHERE blueprint_id = p_blueprint_id;

  INSERT INTO public.workflow_versions (blueprint_id, version_number, status, layout_direction, viewport_json, created_by)
  VALUES (p_blueprint_id, v_next_num, 'draft', v_source_ver.layout_direction, v_source_ver.viewport_json, v_actor)
  RETURNING id INTO v_new_ver_id;

  FOR v_node IN SELECT * FROM public.workflow_nodes WHERE version_id = v_source_ver.id LOOP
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
  WHERE e.version_id = v_source_ver.id
    AND v_node_map ? (e.source_node_id::text)
    AND v_node_map ? (e.target_node_id::text);

  RETURN v_new_ver_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.wf_start_instance(
  p_workflow_key text,
  p_entity_type text,
  p_entity_id text,
  p_entity_title text,
  p_origin_office_id uuid DEFAULT NULL,
  p_project_id uuid DEFAULT NULL,
  p_context jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_profile public.profiles;
  v_bp public.workflow_blueprints;
  v_ver public.workflow_versions;
  v_start_node public.workflow_nodes;
  v_inst_id uuid;
  v_office_id uuid;
  v_role_key text;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Sign in required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = v_actor AND is_active IS TRUE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active profile required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE workflow_key = p_workflow_key AND is_active IS TRUE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval flow "%" is not active.', p_workflow_key USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_ver FROM public.workflow_versions
  WHERE blueprint_id = v_bp.id AND status = 'published'
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval flow "%" has no live published version.', v_bp.name USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_start_node FROM public.workflow_nodes
  WHERE version_id = v_ver.id AND node_type = 'start'
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval flow "%" is missing a Start step.', v_bp.name USING ERRCODE = '22023';
  END IF;

  v_office_id := COALESCE(p_origin_office_id, v_profile.org_id);
  v_role_key := public.user_effective_role_key(v_actor);

  INSERT INTO public.workflow_instances (
    blueprint_id, version_id, entity_type, entity_id, entity_title,
    origin_office_id, project_id, requester_id, status, context_snapshot
  )
  VALUES (
    v_bp.id, v_ver.id, p_entity_type, p_entity_id, left(btrim(COALESCE(p_entity_title, v_bp.name)), 200),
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

  PERFORM set_config('app.wf_internal_call', '1', true);
  PERFORM public.wf_enter_node_internal(v_inst_id, v_start_node.id, 0);
  RETURN v_inst_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.wf_resubmit_instance(
  p_instance_id uuid,
  p_context jsonb DEFAULT NULL,
  p_remarks text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_inst public.workflow_instances;
  v_start_node public.workflow_nodes;
  v_role_key text;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Sign in required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Workflow record not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_inst.requester_id <> v_actor THEN
    RAISE EXCEPTION 'Only the original requester can resubmit.' USING ERRCODE = '42501';
  END IF;

  IF v_inst.status <> 'returned' THEN
    RAISE EXCEPTION 'Only returned requests can be resubmitted.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_start_node FROM public.workflow_nodes
  WHERE version_id = v_inst.version_id AND node_type = 'start'
  LIMIT 1;

  UPDATE public.workflow_instances
  SET status = 'in_progress',
      context_snapshot = COALESCE(p_context, context_snapshot),
      updated_at = now()
  WHERE id = p_instance_id;

  v_role_key := public.user_effective_role_key(v_actor);

  INSERT INTO public.workflow_action_logs (
    instance_id, node_id, actor_user_id, actor_role_key, actor_role_name_snapshot,
    node_label_snapshot, action, remarks
  )
  VALUES (
    p_instance_id, v_start_node.id, v_actor, v_role_key, public.wf_role_label(v_role_key),
    v_start_node.label, 'resubmit', left(btrim(COALESCE(p_remarks, '')), 1000)
  );

  PERFORM set_config('app.wf_internal_call', '1', true);
  PERFORM public.wf_enter_node_internal(p_instance_id, v_start_node.id, 0);
  RETURN jsonb_build_object('instance_id', p_instance_id, 'status', 'in_progress');
END;
$$;

-- Base workflow RLS policies (idempotent)
DROP POLICY IF EXISTS wf_blueprints_select ON public.workflow_blueprints;
CREATE POLICY wf_blueprints_select ON public.workflow_blueprints
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS wf_versions_select ON public.workflow_versions;
CREATE POLICY wf_versions_select ON public.workflow_versions
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS wf_versions_admin_draft_manage ON public.workflow_versions;
CREATE POLICY wf_versions_admin_draft_manage ON public.workflow_versions
  FOR ALL TO authenticated
  USING (public.is_admin((SELECT auth.uid())) AND status = 'draft' AND NOT public.wf_version_has_instances(id))
  WITH CHECK (public.is_admin((SELECT auth.uid())) AND status = 'draft');

DROP POLICY IF EXISTS wf_versions_admin_draft_update ON public.workflow_versions;
CREATE POLICY wf_versions_admin_draft_update ON public.workflow_versions
  FOR UPDATE TO authenticated
  USING (public.is_admin((SELECT auth.uid())) AND status = 'draft')
  WITH CHECK (public.is_admin((SELECT auth.uid())) AND status = 'draft');

DROP POLICY IF EXISTS wf_nodes_select ON public.workflow_nodes;
CREATE POLICY wf_nodes_select ON public.workflow_nodes
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS wf_nodes_admin_draft_manage ON public.workflow_nodes;
CREATE POLICY wf_nodes_admin_draft_manage ON public.workflow_nodes
  FOR ALL TO authenticated
  USING (public.is_admin((SELECT auth.uid())) AND EXISTS (
    SELECT 1 FROM public.workflow_versions v WHERE v.id = workflow_nodes.version_id AND v.status = 'draft'
  ))
  WITH CHECK (public.is_admin((SELECT auth.uid())) AND EXISTS (
    SELECT 1 FROM public.workflow_versions v WHERE v.id = workflow_nodes.version_id AND v.status = 'draft'
  ));

DROP POLICY IF EXISTS wf_edges_select ON public.workflow_edges;
CREATE POLICY wf_edges_select ON public.workflow_edges
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS wf_edges_admin_draft_manage ON public.workflow_edges;
CREATE POLICY wf_edges_admin_draft_manage ON public.workflow_edges
  FOR ALL TO authenticated
  USING (public.is_admin((SELECT auth.uid())) AND EXISTS (
    SELECT 1 FROM public.workflow_versions v WHERE v.id = workflow_edges.version_id AND v.status = 'draft'
  ))
  WITH CHECK (public.is_admin((SELECT auth.uid())) AND EXISTS (
    SELECT 1 FROM public.workflow_versions v WHERE v.id = workflow_edges.version_id AND v.status = 'draft'
  ));

-- Seed initial 4 core blueprints if missing (fresh DB bootstrap)
INSERT INTO public.workflow_blueprints (workflow_key, name, entity_type, description)
VALUES
  ('cash_advance_approval', 'Task Cash Request', 'petty_cash_request', 'Routes task-budget cash requests directly to Accounting for verification and release.'),
  ('office_petty_cash_flow', 'Office Petty Cash', 'office_petty_cash', 'Authorizes office petty cash requests before Accounting releases cash from the revolving fund.'),
  ('task_review_flow', 'Task Output Review', 'task_submission', 'Routes completed task outputs for independent review before marking complete.'),
  ('project_closeout_seal', 'Project Closeout & Seal', 'project_closeout', 'Clears project financials with Accounting and obtains Office Head sign-off before closeout.')
ON CONFLICT (workflow_key) DO NOTHING;
