-- Phase 2 Live Runtime Wiring (Part 2 of 3):
-- Wire Subtask Output Review (subtask_review_flow) and Task Output Review (task_review_flow) live end-to-end.

-- 1. Live Subtask Reviewer Resolution (reads active workflow token -> published subtask_review_flow -> legacy fallback)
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

  -- Personal projects stay self-contained (non-LEDIPO office workflow)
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

    -- Check live active workflow stage first (handles multi-stage handoffs cleanly)
    SELECT a.user_id INTO v_wf_reviewer
    FROM public.wf_current_entity_assignees('subtask_submission', p_node::text) a
    WHERE a.user_id IS DISTINCT FROM p_author
    LIMIT 1;

    -- Otherwise resolve directly from the currently Published Subtask Output Review flow!
    IF v_wf_reviewer IS NULL THEN
      SELECT a.user_id INTO v_wf_reviewer
      FROM public.wf_resolve_published_first_assignees(
        'subtask_review_flow',
        'subtask_submission',
        p_node::text,
        t.org_id,
        COALESCE(t.project_id, t.linked_project_id),
        p_author,
        jsonb_build_object('subtask_id', p_node, 'task_id', p_root, 'kind', p_kind)
      ) a
      WHERE a.user_id IS DISTINCT FROM p_author
      LIMIT 1;
    END IF;

    IF v_wf_reviewer IS NOT NULL THEN
      RETURN v_wf_reviewer;
    END IF;

    -- Safe legacy fallback if no published flow assignee matched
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

-- 2. Live Subtask Proposal Submission -> starts subtask_review_flow instance automatically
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

  -- Start live Subtask Output Review workflow instance for LEDIPO subtasks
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
        COALESCE(v_task.project_id, v_task.linked_project_id),
        actor,
        jsonb_build_object('subtask_id', p_node, 'task_id', p_root, 'proposal_id', existing.id, 'kind', p_kind)
      );
    END IF;
  END IF;

  RETURN to_jsonb(existing);
END;
$function$;

-- 3. Live Subtask Review Decision -> syncs multi-stage workflow tokens & authorizes published flow approvers
CREATE OR REPLACE FUNCTION eflow_m7.decide_work(
  p_proposal uuid,
  p_request uuid,
  p_approve boolean,
  p_note text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Current assigned review required' USING ERRCODE = '42501';
  END IF;

  IF work.node_id IS NOT NULL THEN
    v_wf_tok := public.wf_current_entity_token('subtask_submission', work.node_id::text, actor);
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

  -- If called from the Subtask drawer while a live workflow token exists, advance through the workflow engine
  -- so multi-stage Subtask Output Reviews (e.g., Task Lead -> Project Lead) route cleanly stage by stage!
  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND work.state = 'pending' THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'return' END,
      COALESCE(note, '')
    );
    SELECT * INTO work FROM eflow_m7.work_proposals WHERE id = p_proposal;
    RETURN to_jsonb(work);
  END IF;

  PERFORM eflow_r7.lock_impact(work.root_id);
  PERFORM 1 FROM public.tasks WHERE id = work.root_id FOR UPDATE;
  PERFORM 1 FROM public.personal_tasks WHERE id = work.root_id FOR UPDATE;
  SELECT * INTO work FROM eflow_m7.work_proposals WHERE id = p_proposal FOR UPDATE;

  IF work.author_id = actor THEN
    RAISE EXCEPTION 'Independent Lead review required' USING ERRCODE = '42501';
  END IF;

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
        work.root_id,
        (work.baseline->>'revision')::integer,
        work.id,
        CASE WHEN work.kind = 'completion' AND work.submitted_as_lead THEN 'submit' ELSE 'progress' END,
        jsonb_build_object(
          'id', work.node_id,
          'note', work.terms->>'note',
          'progress', COALESCE(progress, (SELECT s.percent_complete FROM public.personal_subtasks s WHERE s.id = work.node_id))
        )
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
$function$;

-- 4. Update eflow_r7.complete_subitem so:
--    (a) Any published subtask_review_flow reviewer (Project Lead, Office Head, etc.) approving a proposal commits cleanly!
--    (b) When Task Lead submits directly via submit_subtask_for_review AND Admin configured subtask_review_flow to an explicit
--        higher/independent role (e.g., project_lead, head, accounting_staff, custom role), it routes to that approver first!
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

  -- LIVE APPROVAL FLOW GATE: If Admin configured Subtask Output Review to an explicit independent approver
  -- (e.g., Project Lead, Office Head, Accounting Staff, or custom role), route direct Task Lead submissions
  -- through the published Subtask Output Review flow instead of bypassing it!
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
        COALESCE(t.project_id, t.linked_project_id),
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
          COALESCE(t.project_id, t.linked_project_id),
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

-- 5. Live Task Output Review Submission -> routes via Published task_review_flow & spawns live workflow instance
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

  -- Resolve reviewer from the currently Published Task Output Review flow FIRST!
  SELECT a.user_id INTO resolved_reviewer
  FROM public.wf_resolve_published_first_assignees(
    'task_review_flow',
    'task_submission',
    p_task_id::text,
    t.org_id,
    COALESCE(t.project_id, t.linked_project_id),
    caller,
    jsonb_build_object('task_id', p_task_id)
  ) a
  WHERE a.user_id IS DISTINCT FROM caller
  LIMIT 1;

  -- Legacy fallback if no published flow assignee resolved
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

  -- Start live Task Output Review workflow instance (drives Inbox + multi-stage approvals!)
  PERFORM public.wf_sync_entity_instance_start(
    'task_review_flow',
    'task_submission',
    p_task_id::text,
    t.title,
    t.org_id,
    COALESCE(t.project_id, t.linked_project_id),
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

-- 6. Live Task Review Decision -> honors active task_review_flow stages & multi-stage handoffs
CREATE OR REPLACE FUNCTION public.decide_task_review(
  p_task_id uuid,
  p_approve boolean,
  p_feedback text DEFAULT NULL::text,
  p_audit_hash text DEFAULT NULL::text
)
 RETURNS tasks
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  IF caller IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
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
  IF task_row.status <> 'for_review' THEN
    RAISE EXCEPTION 'Task is not awaiting review' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO submission FROM public.task_submissions
  WHERE task_id = p_task_id ORDER BY version DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No review submission exists' USING ERRCODE = '22023';
  END IF;

  v_wf_tok := public.wf_current_entity_token('task_submission', p_task_id::text, caller);

  -- Delegate through the live workflow engine when called from ForReviewInbox so multi-stage flows advance cleanly!
  IF NOT v_syncing AND v_wf_tok IS NOT NULL THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'return' END,
      COALESCE(p_feedback, '')
    );
    SELECT * INTO task_row FROM public.tasks WHERE id = p_task_id;
    RETURN task_row;
  END IF;

  -- Authorization check (workflow-synced terminal decision bypasses legacy single-reviewer lock while enforcing SoD)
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
$function$;
