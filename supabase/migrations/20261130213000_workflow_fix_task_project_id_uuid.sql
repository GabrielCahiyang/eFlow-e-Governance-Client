-- Hotfix: public.tasks.project_id is text while public.tasks.linked_project_id is uuid.
-- Use public.wf_safe_uuid(text) + t.linked_project_id everywhere to guarantee type-safe project UUID resolution.

CREATE OR REPLACE FUNCTION public.wf_safe_uuid(p_val text)
 RETURNS uuid
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN COALESCE(p_val, '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN p_val::uuid
    ELSE NULL::uuid
  END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_safe_uuid(text) TO authenticated;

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

CREATE OR REPLACE FUNCTION public.wf_resolve_instance_node_assignees(p_instance_id uuid, p_node_id uuid)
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

  IF v_node.target_role_key IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN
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

    IF v_node.target_role_key = 'project_lead' THEN
      v_candidate_id := v_project_lead_id;
    ELSIF v_node.target_role_key = 'task_lead' THEN
      v_candidate_id := v_task_lead_id;
    ELSIF v_node.target_role_key = 'subtask_lead' THEN
      v_candidate_id := COALESCE(
        CASE WHEN v_parent_subtask_lead_id IS NOT NULL AND v_parent_subtask_lead_id IS DISTINCT FROM v_inst.requester_id THEN v_parent_subtask_lead_id ELSE NULL END,
        v_subtask_lead_id
      );
    ELSIF v_node.target_role_key = 'nearest_lead' THEN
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
    SELECT p.id AS user_id, p.full_name, v_node.target_role_key::text AS role_key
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
    AND COALESCE(NULLIF(btrim(p.custom_role_key), ''), p.role) = v_node.target_role_key
    AND (v_inst.origin_office_id IS NULL OR p.org_id = v_inst.origin_office_id)
  ORDER BY p.full_name;
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_m7.work_reviewer(
  p_root uuid,
  p_node uuid,
  p_author uuid,
  p_kind text
)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  t public.tasks;
  n public.subtasks;
  chosen uuid;
  v_wf_reviewer uuid;
  personal public.personal_tasks;
  child public.personal_subtasks;
BEGIN
  IF NOT COALESCE(eflow_r3.eligible(p_author), false) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO personal FROM public.personal_tasks WHERE id = p_root;
  IF FOUND THEN
    IF p_node IS NULL OR NOT eflow_r7.member(personal.project_id, NULL, p_author) OR personal.lead_id = p_author THEN
      RETURN NULL;
    END IF;
    SELECT * INTO child FROM public.personal_subtasks WHERE id = p_node AND task_id = p_root;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF child.lead_id = p_author AND p_kind = 'completion' THEN
      chosen := personal.lead_id;
    ELSIF child.lead_id IS DISTINCT FROM p_author AND p_author = ANY(child.assigned_to_ids) THEN
      chosen := CASE WHEN eflow_r7.member(personal.project_id, NULL, child.lead_id) THEN child.lead_id ELSE eflow_r7.reviewer(child.id, p_author) END;
    END IF;
    IF chosen IS NULL OR chosen = p_author OR NOT eflow_r7.member(personal.project_id, NULL, chosen) THEN
      RETURN NULL;
    END IF;
    RETURN chosen;
  END IF;

  IF NOT public.can_see_task(p_root, p_author) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO t FROM public.tasks WHERE id = p_root;
  IF t.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_node IS NULL THEN
    IF p_author = t.assigned_to OR NOT COALESCE(p_author = ANY(t.team_member_ids), false) THEN
      RETURN NULL;
    END IF;
    chosen := t.assigned_to;
  ELSE
    SELECT * INTO n FROM public.subtasks WHERE task_id = p_root AND id = p_node;
    IF n.id IS NULL THEN
      RETURN NULL;
    END IF;

    SELECT a.user_id INTO v_wf_reviewer
    FROM public.wf_current_entity_assignees('subtask_submission', p_node::text) a
    WHERE a.user_id IS DISTINCT FROM p_author
    LIMIT 1;

    IF v_wf_reviewer IS NULL THEN
      SELECT a.user_id INTO v_wf_reviewer
      FROM public.wf_resolve_published_first_assignees(
        'subtask_review_flow',
        'subtask_submission',
        p_node::text,
        t.org_id,
        COALESCE(t.linked_project_id, public.wf_safe_uuid(t.project_id)),
        p_author,
        jsonb_build_object('subtask_id', p_node, 'task_id', p_root, 'kind', p_kind)
      ) a
      WHERE a.user_id IS DISTINCT FROM p_author
      LIMIT 1;
    END IF;

    IF v_wf_reviewer IS NOT NULL THEN
      RETURN v_wf_reviewer;
    END IF;

    IF p_author = n.lead_id THEN
      IF p_kind <> 'completion' THEN RETURN NULL; END IF;
      chosen := t.assigned_to;
    ELSIF COALESCE(p_author = ANY(n.assigned_to_ids), false) THEN
      chosen := eflow_r7.reviewer(n.id, p_author);
    END IF;
  END IF;

  IF chosen IS NULL OR chosen = p_author OR NOT eflow_r7.member(t.linked_project_id, t.org_id, chosen)
     OR NOT public.can_see_task(t.id, chosen) THEN
    RETURN NULL;
  END IF;
  RETURN chosen;
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_m7.propose_work(
  p_root uuid,
  p_node uuid,
  p_request uuid,
  p_kind text,
  p_terms jsonb,
  p_supersedes uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  existing eflow_m7.work_proposals;
  chosen uuid;
  actor uuid := auth.uid();
  note text;
  progress integer;
  v_task public.tasks;
  v_subtask public.subtasks;
BEGIN
  IF NOT COALESCE(eflow_r7.read_root(p_root), false) OR NOT COALESCE(eflow_r3.eligible(actor), false) THEN
    RAISE EXCEPTION 'Current work scope required' USING ERRCODE = '42501';
  END IF;
  IF p_request IS NULL OR p_kind IS NULL OR p_kind NOT IN ('progress', 'completion') OR p_terms IS NULL
     OR jsonb_typeof(p_terms) <> 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_terms) k WHERE k NOT IN ('note', 'progress', 'blocker', 'next_step', 'attachments')) THEN
    RAISE EXCEPTION 'Choose valid work submission terms' USING ERRCODE = '22023';
  END IF;
  note := NULLIF(btrim(p_terms->>'note'), '');
  IF (note IS NULL AND p_kind = 'completion') OR length(note) > 3000
     OR length(COALESCE(p_terms->>'blocker', '')) > 3000
     OR length(COALESCE(p_terms->>'next_step', '')) > 300 THEN
    RAISE EXCEPTION 'Enter a work note of up to 3000 characters' USING ERRCODE = '22023';
  END IF;
  progress := (p_terms->>'progress')::integer;
  IF progress IS NOT NULL AND progress NOT BETWEEN 0 AND 99 OR p_kind = 'progress' AND progress IS NULL AND p_node IS NULL THEN
    RAISE EXCEPTION 'Enter progress from 0 to 99' USING ERRCODE = '22023';
  END IF;

  PERFORM eflow_r7.lock_impact(p_root);
  PERFORM 1 FROM public.tasks WHERE id = p_root FOR UPDATE;
  PERFORM 1 FROM public.personal_tasks WHERE id = p_root FOR UPDATE;

  IF NOT COALESCE(eflow_r7.read_root(p_root), false) OR NOT COALESCE(eflow_r3.eligible(actor), false) THEN
    RAISE EXCEPTION 'Current work scope required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO existing FROM eflow_m7.work_proposals WHERE id = p_request;
  IF FOUND THEN
    IF existing.author_id IS DISTINCT FROM actor OR existing.root_id IS DISTINCT FROM p_root OR existing.node_id IS DISTINCT FROM p_node
       OR existing.kind IS DISTINCT FROM p_kind OR existing.terms IS DISTINCT FROM p_terms OR existing.supersedes IS DISTINCT FROM p_supersedes THEN
      RAISE EXCEPTION 'Work submission identity already in use' USING ERRCODE = '23505';
    END IF;
    RETURN to_jsonb(existing);
  END IF;

  IF NOT eflow_m7.work_scope_open(p_root, p_node) THEN
    RAISE EXCEPTION 'Current work scope required' USING ERRCODE = '42501';
  END IF;

  chosen := eflow_m7.work_reviewer(p_root, p_node, actor, p_kind);
  IF chosen IS NULL THEN
    RAISE EXCEPTION 'No eligible Lead can review this submission' USING ERRCODE = '42501';
  END IF;

  IF p_supersedes IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM eflow_m7.work_proposals p
    WHERE p.id = p_supersedes AND p.author_id = actor AND p.root_id = p_root
      AND p.node_id IS NOT DISTINCT FROM p_node AND p.kind = p_kind AND p.state = 'changes_requested'
  ) THEN
    RAISE EXCEPTION 'Choose the returned submission for this work' USING ERRCODE = '42501';
  END IF;

  PERFORM eflow_m7.check_proposal_files(p_terms, actor, p_root, p_node, p_request);

  INSERT INTO eflow_m7.work_proposals(id, root_id, node_id, author_id, reviewer_id, kind, submitted_as_lead, terms, baseline, supersedes)
  VALUES (
    p_request, p_root, p_node, actor, chosen, p_kind,
    eflow_m7.is_subtask_lead(p_root, p_node, actor),
    p_terms, eflow_m7.work_baseline(p_root, p_node), p_supersedes
  )
  RETURNING * INTO existing;

  PERFORM eflow_m7.log_proposal(existing, 'work.proposed');

  INSERT INTO public.notifications(user_id, type, title, message, task_id, actor_id, work_node_id, entity_type, project_id)
  SELECT chosen, 'approval_needed', 'Work awaiting Lead review', 'Open the work to review the submission.', p_root, actor, p_node,
    CASE WHEN EXISTS (SELECT 1 FROM public.personal_tasks WHERE id = p_root) THEN 'm7_personal_work_proposal' ELSE 'm7_work_proposal' END,
    (SELECT project_id FROM public.personal_tasks WHERE id = p_root);

  IF p_node IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.personal_tasks WHERE id = p_root) THEN
    SELECT * INTO v_task FROM public.tasks WHERE id = p_root;
    SELECT * INTO v_subtask FROM public.subtasks WHERE id = p_node;
    IF v_task.id IS NOT NULL AND v_subtask.id IS NOT NULL THEN
      PERFORM public.wf_sync_entity_instance_start(
        'subtask_review_flow',
        'subtask_submission',
        p_node::text,
        COALESCE(v_subtask.title, 'Subtask Output'),
        v_task.org_id,
        COALESCE(v_task.linked_project_id, public.wf_safe_uuid(v_task.project_id)),
        actor,
        jsonb_build_object('subtask_id', p_node, 'task_id', p_root, 'proposal_id', existing.id, 'kind', p_kind)
      );
    END IF;
  END IF;

  RETURN to_jsonb(existing);
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_r7.complete_subitem(p_subtask_id uuid, p_completion jsonb)
 RETURNS subtasks
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_wf_first_role text := NULL;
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
    SELECT n.target_role_key INTO v_wf_first_role
    FROM public.workflow_blueprints b
    JOIN public.workflow_versions v ON v.blueprint_id = b.id AND v.status = 'published'
    JOIN public.workflow_nodes snode ON snode.version_id = v.id AND snode.node_type = 'start'
    JOIN public.workflow_edges e ON e.source_node_id = snode.id AND e.edge_type NOT IN ('return_for_revision', 'reject')
    JOIN public.workflow_nodes n ON n.id = e.target_node_id AND n.node_type = 'role_step'
    WHERE b.workflow_key = 'subtask_review_flow' AND b.is_active IS TRUE
    ORDER BY e.priority ASC
    LIMIT 1;

    IF v_wf_first_role IS NOT NULL AND v_wf_first_role NOT IN ('nearest_lead', 'subtask_lead', 'task_lead') THEN
      SELECT a.user_id INTO v_wf_reviewer
      FROM public.wf_resolve_published_first_assignees(
        'subtask_review_flow',
        'subtask_submission',
        p_subtask_id::text,
        t.org_id,
        v_proj_uuid,
        caller,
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
          eflow_m7.work_baseline(root_id, p_subtask_id),
          NULL
        )
        ON CONFLICT (id) DO NOTHING
        RETURNING * INTO v_prop;

        IF v_prop.id IS NOT NULL THEN
          PERFORM eflow_m7.log_proposal(v_prop, 'work.proposed');
        END IF;

        PERFORM public.wf_sync_entity_instance_start(
          'subtask_review_flow',
          'subtask_submission',
          p_subtask_id::text,
          COALESCE(s.title, 'Subtask Output'),
          t.org_id,
          v_proj_uuid,
          caller,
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
$function$;

CREATE OR REPLACE FUNCTION public.submit_task_for_review(p_task_id uuid, p_submission jsonb)
 RETURNS tasks
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  caller uuid := auth.uid();
  caller_name text;
  completion_note text;
  submission_id uuid;
  submission_version int;
  attachment jsonb;
  normalized_submission jsonb;
  t public.tasks;
  resolved_reviewer uuid;
  v_proj_uuid uuid := NULL;
BEGIN
  PERFORM eflow_r7.lock_impact(p_task_id);
  PERFORM eflow_r7.lock_completion(p_task_id);

  IF caller IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  completion_note := NULLIF(btrim(p_submission ->> 'note'), '');
  IF completion_note IS NULL THEN
    RAISE EXCEPTION 'Completion note is required' USING ERRCODE = '22023';
  END IF;
  IF p_submission ? 'attachments'
     AND jsonb_typeof(p_submission -> 'attachments') <> 'array' THEN
    RAISE EXCEPTION 'Submission attachments must be an array' USING ERRCODE = '22023';
  END IF;

  SELECT full_name INTO caller_name FROM public.profiles WHERE id = caller;
  SELECT * INTO t FROM public.tasks WHERE id = p_task_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Task not found'; END IF;
  IF t.archived_at IS NOT NULL OR t.status NOT IN ('todo', 'in_progress', 'changes_requested') THEN
    RAISE EXCEPTION 'This task is no longer open for submission' USING ERRCODE = '22023';
  END IF;
  IF COALESCE(t.assigned_to, t.recommendation_lead_id) IS DISTINCT FROM caller THEN
    RAISE EXCEPTION 'Only the assignee or task lead may submit this work' USING ERRCODE = '42501';
  END IF;
  IF public.auth_role(caller) IS NULL OR public.auth_role(caller) = 'admin' THEN
    RAISE EXCEPTION 'Operational account required' USING ERRCODE = '42501';
  END IF;

  v_proj_uuid := COALESCE(t.linked_project_id, public.wf_safe_uuid(t.project_id));

  SELECT a.user_id INTO resolved_reviewer
  FROM public.wf_resolve_published_first_assignees(
    'task_review_flow',
    'task_submission',
    p_task_id::text,
    t.org_id,
    v_proj_uuid,
    caller,
    jsonb_build_object('task_id', p_task_id)
  ) a
  WHERE a.user_id IS DISTINCT FROM caller
  LIMIT 1;

  IF resolved_reviewer IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.projects WHERE id = t.linked_project_id AND project_lead_id IS NOT NULL) THEN
      resolved_reviewer := eflow_project.reviewer(t.id, caller);
    ELSIF t.review_route_mode = 'organization_default' THEN
      SELECT o.head_user_id INTO resolved_reviewer
      FROM public.organizations o
      WHERE o.id = t.org_id AND public.is_office_output_reviewer(o.id, o.head_user_id);
    ELSE
      SELECT p.id INTO resolved_reviewer
      FROM public.profiles p
      WHERE p.id IN (t.reviewer_id, t.backup_reviewer_id) AND p.is_active AND p.role <> 'admin'
        AND p.id <> caller AND p.id IS DISTINCT FROM t.assigned_to
      ORDER BY (p.id = t.reviewer_id) DESC
      LIMIT 1;
    END IF;
  END IF;

  IF resolved_reviewer IS NULL THEN
    RAISE EXCEPTION 'Assign an eligible reviewer before submitting' USING ERRCODE = '22023';
  END IF;

  IF NOT COALESCE(eflow_r3.eligible(caller), false) THEN
    RAISE EXCEPTION 'Your current work access could not be verified' USING ERRCODE = '42501';
  END IF;

  IF t.status <> 'in_progress' THEN
    PERFORM public.transition_task_status(p_task_id, 'in_progress', NULL, 'Work submitted by task lead');
  END IF;

  submission_id := CASE
    WHEN COALESCE(p_submission ->> 'id', '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      THEN (p_submission ->> 'id')::uuid
    ELSE gen_random_uuid()
  END;

  SELECT COALESCE(max(version), 0) + 1 INTO submission_version
  FROM public.task_submissions WHERE task_id = p_task_id;

  INSERT INTO public.task_submissions (id, task_id, version, submitter_id, submitter_name, note)
  VALUES (submission_id, p_task_id, submission_version, caller, COALESCE(caller_name, 'User'), completion_note);

  FOR attachment IN SELECT value FROM jsonb_array_elements(COALESCE(p_submission -> 'attachments', '[]'::jsonb)) LOOP
    INSERT INTO public.task_attachments (task_id, submission_id, uploaded_by, uploader_name, file_name, file_path, file_size, mime_type)
    VALUES (
      p_task_id, submission_id, caller, COALESCE(caller_name, 'User'),
      COALESCE(attachment ->> 'fileName', 'Attachment'),
      attachment ->> 'filePath',
      CASE WHEN COALESCE(attachment ->> 'fileSize', '') ~ '^\d+$' THEN (attachment ->> 'fileSize')::bigint ELSE 0 END,
      COALESCE(attachment ->> 'mimeType', '')
    );
  END LOOP;

  normalized_submission := jsonb_build_object(
    'id', submission_id::text,
    'version', submission_version,
    'note', completion_note,
    'submitterId', caller::text,
    'submitterName', COALESCE(caller_name, 'User'),
    'submittedAt', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
    'attachments', COALESCE(p_submission -> 'attachments', '[]'::jsonb)
  );

  PERFORM set_config('eflow.allow_status_write', 'on', true);
  UPDATE public.tasks
  SET reviewer_id = resolved_reviewer,
      latest_submission = normalized_submission,
      feedback = NULL,
      percent_complete = 100,
      status = 'for_review',
      last_activity_at = now()
  WHERE id = p_task_id
  RETURNING * INTO t;
  PERFORM set_config('eflow.allow_status_write', 'off', true);

  INSERT INTO public.task_status_history (task_id, from_status, to_status, actor_id, actor_name, note)
  VALUES (p_task_id, 'in_progress', 'for_review', caller, COALESCE(caller_name, 'User'), completion_note);

  INSERT INTO public.task_activities (task_id, type, content, actor_id, actor_name)
  VALUES (p_task_id, 'for_review', completion_note, caller, COALESCE(caller_name, 'User'));

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, reason, before_data, after_data, org_id)
  VALUES (
    caller, COALESCE(caller_name, 'User'), 'task', p_task_id::text,
    'task.transition.for_review', completion_note,
    jsonb_build_object('status', 'in_progress'),
    jsonb_build_object('status', 'for_review', 'submissionId', submission_id, 'submissionVersion', submission_version, 'reviewerId', resolved_reviewer),
    t.org_id
  );

  PERFORM public.wf_sync_entity_instance_start(
    'task_review_flow',
    'task_submission',
    p_task_id::text,
    t.title,
    t.org_id,
    v_proj_uuid,
    caller,
    jsonb_build_object('task_id', p_task_id, 'submission_id', submission_id)
  );

  IF resolved_reviewer <> caller THEN
    INSERT INTO public.notifications (user_id, type, title, message, task_id, task_title, actor_id, actor_name, status_from, status_to, reason)
    VALUES (
      resolved_reviewer, 'approval_needed', 'Task ready for review',
      COALESCE(caller_name, 'Someone') || ' submitted "' || t.title || '" for review.',
      p_task_id, t.title, caller, COALESCE(caller_name, 'User'), 'in_progress', 'for_review', completion_note
    );
  END IF;

  RETURN t;
END;
$function$;

CREATE OR REPLACE FUNCTION public.wf_trg_cash_advance_start()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_project_id uuid := NULL;
BEGIN
  IF current_setting('app.wf_syncing_domain', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IN ('pending_leader_review', 'pending_department_approval')
     AND (TG_OP = 'INSERT' OR OLD.status NOT IN ('pending_leader_review', 'pending_department_approval')) THEN
    IF NEW.task_id IS NOT NULL THEN
      SELECT COALESCE(t.linked_project_id, public.wf_safe_uuid(t.project_id)) INTO v_project_id
      FROM public.tasks t WHERE t.id = NEW.task_id;
    END IF;

    PERFORM public.wf_sync_entity_instance_start(
      'cash_advance_approval',
      'petty_cash_request',
      NEW.id::text,
      COALESCE(NULLIF(btrim(NEW.purpose), ''), 'Cash Advance Request'),
      NEW.org_id,
      v_project_id,
      NEW.requester_id,
      jsonb_build_object(
        'amount', COALESCE(NEW.requested_amount, 0),
        'task_id', NEW.task_id,
        'subtask_id', NEW.subtask_id,
        'request_id', NEW.id
      )
    );
  END IF;

  RETURN NEW;
END;
$function$;
