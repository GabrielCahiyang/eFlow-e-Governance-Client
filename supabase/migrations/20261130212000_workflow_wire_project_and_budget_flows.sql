-- Phase 2 Live Runtime Wiring (Part 3 of 3):
-- Wire Flows 3-7 live end-to-end:
--   3. Project Opening Approval  (project_opening_approval / project_opening)
--   4. Project Funding Approval  (project_funding_approval / project_funding)
--   5. Project Closeout & Seal   (project_closeout_seal / project_closeout)
--   6. Cash Advance & Liquidation (cash_advance_approval / petty_cash_request)
--   7. Office Petty Cash         (office_petty_cash_flow / office_petty_cash)

-- ============================================================================
-- FLOW 3: PROJECT OPENING APPROVAL (project_opening_approval)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.wf_trg_project_opening_start()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF current_setting('app.wf_syncing_domain', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF NEW.project_approval_status = 'pending_head'
     AND NEW.status = 'planning'
     AND (TG_OP = 'INSERT' OR OLD.project_approval_status IS DISTINCT FROM 'pending_head') THEN
    PERFORM public.wf_sync_entity_instance_start(
      'project_opening_approval',
      'project_opening',
      NEW.id::text,
      COALESCE(NULLIF(btrim(NEW.title), ''), 'Project Opening'),
      NEW.org_id,
      NEW.id,
      COALESCE(NEW.project_approval_requested_by, NEW.created_by),
      jsonb_build_object('project_id', NEW.id)
    );
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_wf_project_opening_start
  AFTER INSERT OR UPDATE OF project_approval_status ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.wf_trg_project_opening_start();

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

  -- Delegate through live workflow engine when called from the Projects UI so multi-stage flows advance cleanly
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

  -- If an active workflow instance exists on another stage, prevent bypassing it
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
    INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name)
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
      v_actor_name
    );
  END LOOP;

  RETURN jsonb_build_object(
    'projectId', p.id,
    'status', p.status,
    'projectApprovalStatus', p.project_approval_status
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.list_pending_project_approvals(p_org_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_org uuid;
  v_is_head boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(p_org_id, pr.org_id) INTO v_org
  FROM public.profiles pr
  WHERE pr.id = v_uid AND pr.is_active = true AND pr.role <> 'admin';

  IF v_org IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  v_is_head := public.phase2_is_office_head(v_uid, v_org);

  RETURN COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'projectId', p.id,
        'title', p.title,
        'description', COALESCE(p.description, ''),
        'scope', COALESCE(p.scope, ''),
        'orgId', p.org_id,
        'officeName', COALESCE(org.name, ''),
        'startDate', p.start_date,
        'targetDate', p.target_date,
        'fundingNotRequired', p.funding_not_required,
        'requestedBy', p.project_approval_requested_by,
        'requestedByName', COALESCE(req_p.full_name, creator_p.full_name, 'Staff'),
        'requestedAt', p.project_approval_requested_at,
        'createdAt', p.created_at,
        'projectLeadId', p.project_lead_id,
        'projectLeadName', COALESCE(lead_p.full_name, 'Assigned project lead'),
        'taskCount', (
          SELECT count(*)
          FROM public.tasks t
          WHERE t.linked_project_id = p.id
            AND t.deleted_at IS NULL
            AND t.status <> 'cancelled'
        ),
        'memberCount', (
          SELECT count(DISTINCT uid)
          FROM (
            SELECT pm.user_id AS uid
            FROM public.project_members pm
            WHERE pm.project_id = p.id
            UNION
            SELECT pom.user_id AS uid
            FROM public.project_offices po
            JOIN public.project_office_members pom ON pom.project_office_id = po.id
            WHERE po.project_id = p.id
            UNION
            SELECT p.project_lead_id AS uid WHERE p.project_lead_id IS NOT NULL
          ) members
        ),
        'tasksPreview', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', pt.id,
              'title', pt.title,
              'dueDate', pt.due_date,
              'assigneeName', pt.assignee_name
            )
          )
          FROM (
            SELECT
              t.id,
              t.title,
              t.due_date,
              COALESCE(ap.full_name, t.assignee_name, 'Unassigned') AS assignee_name
            FROM public.tasks t
            LEFT JOIN public.profiles ap ON ap.id = t.assigned_to
            WHERE t.linked_project_id = p.id
              AND t.deleted_at IS NULL
              AND t.status <> 'cancelled'
            ORDER BY t.due_date NULLS LAST, t.created_at ASC
            LIMIT 5
          ) pt
        ), '[]'::jsonb)
      )
      ORDER BY p.project_approval_requested_at DESC NULLS LAST, p.created_at DESC
    )
    FROM public.projects p
    LEFT JOIN public.organizations org ON org.id = p.org_id
    LEFT JOIN public.profiles req_p ON req_p.id = p.project_approval_requested_by
    LEFT JOIN public.profiles creator_p ON creator_p.id = p.created_by
    LEFT JOIN public.profiles lead_p ON lead_p.id = p.project_lead_id
    WHERE p.org_id = v_org
      AND p.status = 'planning'
      AND p.project_approval_status = 'pending_head'
      AND (
        public.wf_current_entity_token('project_opening', p.id::text, v_uid) IS NOT NULL
        OR (
          v_is_head
          AND NOT EXISTS (
            SELECT 1 FROM public.workflow_instances wi
            WHERE wi.entity_type = 'project_opening'
              AND wi.entity_id = p.id::text
              AND wi.status = 'in_progress'
          )
        )
      )
  ), '[]'::jsonb);
END;
$function$;

-- ============================================================================
-- FLOW 4: PROJECT FUNDING APPROVAL (project_funding_approval)
-- ============================================================================

CREATE OR REPLACE FUNCTION eflow_project.request_funding(
  p_project uuid,
  p_lines jsonb,
  p_reason text,
  p_key uuid
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  p public.projects;
  total numeric := 0;
  v_actor_name text;
  v_head_id uuid;
  v_is_head boolean := false;
  v_has_wf_first boolean := false;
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
  IF v_head_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles hp
    WHERE hp.id = v_head_id AND hp.is_active = true
  ) THEN
    RAISE EXCEPTION 'An active Office Head is required to endorse project funding before Accounting Staff certification.' USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND acc.role::text = 'accounting_staff'
      AND acc.id <> auth.uid()
      AND acc.id IS DISTINCT FROM v_head_id
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id
  ) THEN
    RAISE EXCEPTION 'No active independent Accounting Staff is available in this office to certify funding. Assign an active Accounting Staff account or select No funding required.' USING ERRCODE = '23514';
  END IF;

  PERFORM 1 FROM public.department_fiscal_budgets fb WHERE fb.org_id = p.org_id ORDER BY fb.id FOR UPDATE;
  total := eflow_project._validate_funding_lines(p.org_id, p_lines, NULL);

  -- Check if the published project_funding_approval flow has an eligible Stage 1 approver independent of the requester
  v_has_wf_first := EXISTS (
    SELECT 1 FROM public.wf_resolve_published_first_assignees(
      'project_funding_approval',
      'project_funding',
      p_key::text,
      p.org_id,
      p.id,
      auth.uid(),
      jsonb_build_object('amount', total, 'project_id', p.id, 'request_id', p_key)
    )
  );

  IF v_is_head AND NOT v_has_wf_first THEN
    INSERT INTO eflow_project.funding_requests (
      id, project_id, actor_id, lines, reason, status,
      head_approved_by, head_approved_at, head_decision_reason
    )
    VALUES (
      p_key, p_project, auth.uid(), p_lines, btrim(p_reason), 'pending_accounting',
      auth.uid(), now(), 'Endorsed by Office Head for Accounting Staff certification'
    )
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO eflow_project.funding_requests (id, project_id, actor_id, lines, reason, status)
    VALUES (p_key, p_project, auth.uid(), p_lines, btrim(p_reason), 'pending')
    ON CONFLICT DO NOTHING;
  END IF;

  IF p.funding_not_required THEN
    PERFORM pg_catalog.set_config('eflow.certifying_project_funding', '1', true);
    UPDATE public.projects SET funding_not_required = false, updated_at = clock_timestamp() WHERE id = p.id;
    PERFORM pg_catalog.set_config('eflow.certifying_project_funding', '', true);
  END IF;

  PERFORM eflow_project.sync_funding_approval_status(p.id);

  -- Start live Project Funding Approval workflow instance whenever Stage 1 has an eligible independent approver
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
    SELECT acc.id,
           'project_funding_certification',
           'Project funding certification needed',
           v_actor_name || ' submitted ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Accounting certification is required before funds are committed.',
           p.id, p.org_id, auth.uid(), v_actor_name,
           'project_funding', p_key, 'project_funding'
    FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND acc.role::text = 'accounting_staff'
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
      v_actor_name || ' requested ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Endorse it to forward to Accounting Staff for certification.',
      p.id, p.org_id, auth.uid(), v_actor_name,
      'project_funding', p_key, 'project_funding'
    );
  END IF;

  INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data, reason)
  VALUES (
    auth.uid(), 'project', p.id::text, 'project.funding_requested', p.org_id,
    jsonb_build_object('requestId', p_key, 'requested', total, 'lines', p_lines), btrim(p_reason)
  );

  RETURN p_key;
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_project.decide_funding(
  p_request uuid,
  p_approve boolean,
  p_reason text
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  -- Delegate through live workflow engine when called from the Projects/Budget UI
  IF NOT v_syncing AND v_wf_tok IS NOT NULL AND r.status IN ('pending', 'pending_accounting') THEN
    PERFORM public.wf_advance_token(
      v_wf_tok,
      CASE WHEN p_approve THEN 'approve' ELSE 'reject' END,
      COALESCE(btrim(p_reason), '')
    );
    RETURN;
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
        AND acc.role::text = 'accounting_staff'
        AND acc.id NOT IN (r.actor_id, auth.uid())
        AND acc.id IS DISTINCT FROM p.created_by
        AND acc.id IS DISTINCT FROM p.project_lead_id
    ) THEN
      RAISE EXCEPTION 'No active independent Accounting Staff is available in this office to certify funding. Assign an active Accounting Staff account first.' USING ERRCODE = '23514';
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
    SELECT acc.id,
           'project_funding_certification',
           'Project funding certification needed',
           v_head_name || ' endorsed ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '". Accounting certification is required before funds are committed.',
           p.id, p.org_id, auth.uid(), v_head_name,
           'project_funding', r.id, 'project_funding'
    FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND acc.role::text = 'accounting_staff'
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
        v_notify_id,
        'project_funding_decided',
        'Project funding endorsed — awaiting Accounting certification',
        v_head_name || ' endorsed ₱' || to_char(total, 'FM999,999,999,990.00') || ' for "' || p.title || '" and forwarded it to Accounting Staff for certification.',
        p.id, p.org_id, auth.uid(), v_head_name,
        'project_funding', r.id, 'project_funding'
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
        p.id, p.org_id, auth.uid(), v_head_name,
        btrim(p_reason), 'project_funding', r.id, 'project_funding'
      );
    END LOOP;

    INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, reason)
    VALUES (auth.uid(), 'project', p.id::text, 'project.funding_request_decided', p.org_id, btrim(p_reason));
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_project.certify_funding(
  p_request uuid,
  p_approve boolean,
  p_reason text DEFAULT ''::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  -- Delegate through live workflow engine when called from the Accounting UI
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

  IF r.status <> 'pending_accounting' THEN
    RAISE EXCEPTION 'Only endorsed requests awaiting final certification can be certified' USING ERRCODE = '23514';
  END IF;

  IF NOT v_syncing AND NOT public.can_certify_project_funding(p.org_id, v_actor) THEN
    RAISE EXCEPTION 'Only active Accounting Staff in this office may certify project funding' USING ERRCODE = '42501';
  END IF;

  -- Preserve strict Separation of Duties in ALL flows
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
        accounting_decision_reason = COALESCE(NULLIF(btrim(p_reason), ''), 'Certified by Accounting Staff')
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
        p.id, p.org_id, v_actor, v_actor_name,
        'project_funding', r.id, 'project_funding'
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
        p.id, p.org_id, v_actor, v_actor_name,
        btrim(p_reason), 'project_funding', r.id, 'project_funding'
      );
    END LOOP;

    RETURN jsonb_build_object('status', 'rejected', 'authorized', 0);
  END IF;
END;
$function$;

-- ============================================================================
-- FLOW 5: PROJECT CLOSEOUT & SEAL (project_closeout_seal)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_project_completion_readiness(p_project_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL
     OR NOT (
       COALESCE(public.can_manage_project(p_project_id, auth.uid()), false)
       OR eflow_project.lead(p_project_id, auth.uid())
       OR public.wf_current_entity_token('project_closeout', p_project_id::text, auth.uid()) IS NOT NULL
     )
     OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_active) THEN
    RAISE EXCEPTION 'Only the Office Head, assigned Project Lead, or active closeout approver can view completion requirements for this project' USING ERRCODE = '42501';
  END IF;
  RETURN public.project_completion_readiness_internal(p_project_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_project_completion_review(
  p_project_id uuid,
  p_note text DEFAULT NULL::text
)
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
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF p.id IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT eflow_project.lead(p.id, v_uid) THEN
    RAISE EXCEPTION 'Only the appointed Project Lead can submit this project for completion review' USING ERRCODE = '42501';
  END IF;

  IF p.status <> 'active' THEN
    RAISE EXCEPTION 'Only active projects can be submitted for completion review' USING ERRCODE = '22023';
  END IF;

  IF p.completion_review_status = 'requested' THEN
    RETURN public.project_completion_readiness_internal(p.id);
  END IF;

  IF char_length(COALESCE(btrim(p_note), '')) > 2000 THEN
    RAISE EXCEPTION 'Completion review note may contain up to 2,000 characters' USING ERRCODE = '22023';
  END IF;

  v_readiness := public.project_completion_readiness_internal(p.id);
  IF COALESCE((v_readiness->>'workBlockersCount')::integer, 0) > 0 THEN
    RAISE EXCEPTION 'Resolve all open tasks, subtasks, and financial settlement items before requesting completion review'
      USING ERRCODE = '22023', DETAIL = (v_readiness->'blockers')::text;
  END IF;

  -- Resolve Stage 1 reviewer from the published Project Closeout & Seal flow FIRST!
  SELECT a.user_id INTO v_reviewer_id
  FROM public.wf_resolve_published_first_assignees(
    'project_closeout_seal',
    'project_closeout',
    p.id::text,
    p.org_id,
    p.id,
    v_uid,
    jsonb_build_object('project_id', p.id)
  ) a
  WHERE a.user_id IS DISTINCT FROM v_uid
  LIMIT 1;

  IF v_reviewer_id IS NULL THEN
    IF public.phase2_is_office_head(v_uid, p.org_id) THEN
      RAISE EXCEPTION 'As Office Head and Project Lead, you can mark this project complete directly without submitting a review request.' USING ERRCODE = '22023';
    END IF;
    SELECT head_user_id INTO v_reviewer_id FROM public.organizations WHERE id = p.org_id;
  END IF;

  IF v_reviewer_id IS NULL THEN
    RAISE EXCEPTION 'No active approver is assigned to review this project closeout' USING ERRCODE = '22023';
  END IF;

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

  -- Start live Project Closeout & Seal workflow instance (routes Stage 1 Accounting Clearance -> Stage 2 Office Head Seal, or whatever Admin published!)
  PERFORM public.wf_sync_entity_instance_start(
    'project_closeout_seal',
    'project_closeout',
    p.id::text,
    'Project Closeout: ' || p.title,
    p.org_id,
    p.id,
    v_uid,
    jsonb_build_object('project_id', p.id)
  );

  INSERT INTO public.notifications (
    user_id, type, title, message, project_id, org_id, actor_id, actor_name, entity_type, reason
  )
  VALUES (
    v_reviewer_id,
    'approval_needed',
    'Project completion review requested',
    v_lead_name || ' submitted "' || p.title || '" for closeout approval before marking complete, archiving, and sealing.',
    p.id,
    p.org_id,
    v_uid,
    v_lead_name,
    'project_completion_review',
    NULLIF(btrim(COALESCE(p_note, '')), '')
  );

  RETURN public.project_completion_readiness_internal(p.id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_project(
  p_project_id uuid,
  p_note text DEFAULT NULL::text
)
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
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  SELECT * INTO project_row FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF project_row.id IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;
  IF project_row.status = 'completed' THEN
    RETURN;
  END IF;
  IF project_row.status = 'archived' THEN
    RAISE EXCEPTION 'This project is already archived' USING ERRCODE = '22023';
  END IF;

  v_wf_tok := public.wf_current_entity_token('project_closeout', p_project_id::text, auth.uid());

  -- Delegate through live workflow engine when a closeout workflow instance is active
  IF NOT v_syncing AND v_wf_tok IS NOT NULL THEN
    PERFORM public.wf_advance_token(v_wf_tok, 'approve', COALESCE(btrim(p_note), ''));
    RETURN;
  END IF;

  -- Prevent skipping earlier closeout stages (e.g., Accounting Clearance) while an instance is live
  IF NOT v_syncing AND v_wf_tok IS NULL AND EXISTS (
    SELECT 1 FROM public.workflow_instances wi
    WHERE wi.entity_type = 'project_closeout'
      AND wi.entity_id = p_project_id::text
      AND wi.status = 'in_progress'
  ) THEN
    RAISE EXCEPTION 'This project closeout is currently awaiting another stage in the configured approval flow.' USING ERRCODE = '42501';
  END IF;

  IF NOT v_syncing AND NOT public.phase2_is_office_head(auth.uid(), project_row.org_id) THEN
    RAISE EXCEPTION 'Only the configured closeout approver or appointed Head can approve project completion' USING ERRCODE = '42501';
  END IF;

  v_readiness := public.project_completion_readiness_internal(p_project_id);
  IF NOT COALESCE((v_readiness->>'canComplete')::boolean, false)
     OR jsonb_array_length(COALESCE(v_readiness->'blockers', '[]'::jsonb)) > 0 THEN
    RAISE EXCEPTION 'Project closeout is blocked: %',
      COALESCE(v_readiness->'blockers'->0->>'title', 'Resolve all completion requirements first')
      USING ERRCODE = '22023',
        DETAIL = COALESCE(v_readiness->'blockers', '[]'::jsonb)::text;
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
    'status', 'completed',
    'completedAt', now(),
    'capturedAt', now(),
    'capturedStage', 'completed',
    'capturedBy', auth.uid(),
    'capturedByName', v_actor_name
  );

  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '1', true);
  PERFORM pg_catalog.set_config('eflow.updating_closeout_snapshot', '1', true);
  UPDATE public.projects
  SET status = 'completed',
      financial_closeout_snapshot = v_closeout,
      completion_review_status = CASE
        WHEN completion_review_status = 'requested' THEN 'approved'
        ELSE completion_review_status
      END,
      completion_reviewed_by = CASE
        WHEN completion_review_status = 'requested' THEN auth.uid()
        ELSE completion_reviewed_by
      END,
      completion_reviewed_at = CASE
        WHEN completion_review_status = 'requested' THEN now()
        ELSE completion_reviewed_at
      END,
      updated_at = now()
  WHERE id = p_project_id;
  PERFORM pg_catalog.set_config('eflow.updating_closeout_snapshot', '', true);
  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '', true);

  INSERT INTO public.audit_events(actor_id, actor_name, entity_type, entity_id, action, reason, before_data, after_data, org_id)
  VALUES (
    auth.uid(),
    v_actor_name,
    'project',
    p_project_id::text,
    'project.completed',
    NULLIF(btrim(p_note), ''),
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
      v_notify_id,
      'completed',
      'Project marked complete',
      v_actor_name || ' approved completion for "' || project_row.title || '".',
      project_row.id,
      project_row.org_id,
      auth.uid(),
      v_actor_name
    );
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.return_project_completion_review(
  p_project_id uuid,
  p_feedback text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_actor_name text;
  p public.projects;
  v_notify_id uuid;
  v_wf_tok uuid := NULL;
  v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF p.id IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;

  IF p.status <> 'active' OR p.completion_review_status <> 'requested' THEN
    RAISE EXCEPTION 'This project does not have an open completion review request' USING ERRCODE = '22023';
  END IF;

  IF btrim(COALESCE(p_feedback, '')) = '' THEN
    RAISE EXCEPTION 'Enter feedback explaining what needs to be addressed before completion' USING ERRCODE = '22023';
  END IF;

  IF char_length(btrim(p_feedback)) > 2000 THEN
    RAISE EXCEPTION 'Feedback may contain up to 2,000 characters' USING ERRCODE = '22023';
  END IF;

  v_wf_tok := public.wf_current_entity_token('project_closeout', p.id::text, v_uid);

  IF NOT v_syncing AND v_wf_tok IS NOT NULL THEN
    PERFORM public.wf_advance_token(v_wf_tok, 'return', btrim(p_feedback));
    RETURN public.project_completion_readiness_internal(p.id);
  END IF;

  IF NOT v_syncing AND NOT public.phase2_is_office_head(v_uid, p.org_id) THEN
    RAISE EXCEPTION 'Only the configured closeout approver or appointed Office Head can review project completion requests' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(full_name, 'Approver') INTO v_actor_name FROM public.profiles WHERE id = v_uid;

  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '1', true);
  UPDATE public.projects
  SET completion_review_status = 'changes_requested',
      completion_review_feedback = btrim(p_feedback),
      completion_reviewed_by = v_uid,
      completion_reviewed_at = now(),
      updated_at = now()
  WHERE id = p.id;
  PERFORM pg_catalog.set_config('eflow.updating_completion_review', '', true);

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, reason, after_data, org_id)
  VALUES (
    v_uid, v_actor_name, 'project', p.id::text, 'project.completion_review_changes_requested',
    btrim(p_feedback),
    jsonb_build_object('completionReviewStatus', 'changes_requested'),
    p.org_id
  );

  FOR v_notify_id IN
    SELECT DISTINCT uid FROM unnest(ARRAY[p.project_lead_id, p.created_by, p.completion_requested_by]) uid
    WHERE uid IS NOT NULL AND uid <> v_uid
  LOOP
    INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name, reason)
    VALUES (
      v_notify_id,
      'status_change',
      'Project completion changes requested',
      v_actor_name || ' requested changes before marking "' || p.title || '" complete: ' || btrim(p_feedback),
      p.id,
      p.org_id,
      v_uid,
      v_actor_name,
      btrim(p_feedback)
    );
  END LOOP;

  RETURN public.project_completion_readiness_internal(p.id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.list_pending_project_completion_reviews(p_org_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_org uuid;
  v_is_head boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(p_org_id, pr.org_id) INTO v_org
  FROM public.profiles pr
  WHERE pr.id = v_uid AND pr.is_active = true AND pr.role <> 'admin';

  IF v_org IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  v_is_head := public.phase2_is_office_head(v_uid, v_org);

  RETURN COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'projectId', p.id,
        'projectTitle', p.title,
        'orgId', p.org_id,
        'projectLeadId', p.project_lead_id,
        'projectLeadName', COALESCE(lead_p.full_name, 'Project Lead'),
        'requestedBy', p.completion_requested_by,
        'requestedByName', COALESCE(req_p.full_name, lead_p.full_name, 'Project Lead'),
        'requestedAt', p.completion_requested_at,
        'note', COALESCE(p.completion_request_note, ''),
        'startDate', p.start_date,
        'targetDate', p.target_date
      )
      ORDER BY p.completion_requested_at ASC NULLS LAST
    )
    FROM public.projects p
    LEFT JOIN public.profiles lead_p ON lead_p.id = p.project_lead_id
    LEFT JOIN public.profiles req_p ON req_p.id = p.completion_requested_by
    WHERE p.org_id = v_org
      AND p.status = 'active'
      AND p.completion_review_status = 'requested'
      AND (
        public.wf_current_entity_token('project_closeout', p.id::text, v_uid) IS NOT NULL
        OR (
          v_is_head
          AND NOT EXISTS (
            SELECT 1 FROM public.workflow_instances wi
            WHERE wi.entity_type = 'project_closeout'
              AND wi.entity_id = p.id::text
              AND wi.status = 'in_progress'
          )
        )
      )
  ), '[]'::jsonb);
END;
$function$;

-- ============================================================================
-- FLOW 6: CASH ADVANCE & LIQUIDATION (cash_advance_approval)
-- ============================================================================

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
      SELECT COALESCE(t.project_id, t.linked_project_id) INTO v_project_id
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

CREATE OR REPLACE TRIGGER trg_wf_cash_advance_start
  AFTER INSERT OR UPDATE OF status ON public.petty_cash_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.wf_trg_cash_advance_start();

CREATE OR REPLACE FUNCTION public.decide_petty_cash_leader_review(
  p_request_id uuid,
  p_approve boolean,
  p_reason text
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    SELECT approver_id, 'petty_cash_department_approval', 'Endorsed petty cash needs approval',
      'The Team Leader endorsed ' || to_char(request.requested_amount, 'FM999G999G999G990D00') || ' for "' || task.title || '".',
      task.id, task.title, caller, COALESCE(profile.full_name, ''), request.id, 'petty_cash_request'
    FROM public.organization_approver_ids(request.org_id) approver_id
    LEFT JOIN public.profiles profile ON profile.id = caller
    WHERE approver_id <> caller;
  ELSE
    INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, reason, financial_record_id, financial_record_type)
    SELECT request.requester_id, 'petty_cash_changes', 'Petty-cash request needs changes',
      'Your Team Leader returned the petty-cash request for correction.', task.id, task.title,
      caller, COALESCE(full_name, ''), p_reason, request.id, 'petty_cash_request'
    FROM public.profiles WHERE id = caller;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.decide_petty_cash_request(
  p_request_id uuid,
  p_approve boolean,
  p_reason text
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    RAISE EXCEPTION 'Only the configured approver or Head/Assistant Head can decide this request' USING ERRCODE = '42501';
  END IF;

  IF caller = request.leader_decided_by THEN
    RAISE EXCEPTION 'The Team Leader endorsement and department approval must be made by different people' USING ERRCODE = '42501';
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
      'petty_cash_reserved', request.requested_amount, 'Petty cash approved and scheduled under the daily release cap', caller
    );
  END IF;

  SELECT COALESCE(full_name, '') INTO v_actor_name FROM public.profiles WHERE id = caller;
  SELECT COALESCE(title, '') INTO v_task_title FROM public.tasks WHERE id = request.task_id;

  INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
  VALUES (
    request.requester_id,
    'petty_cash_decision',
    CASE WHEN p_approve THEN 'Petty cash approved and scheduled' ELSE 'Petty cash declined' END,
    CASE WHEN p_approve THEN 'Your request was approved. Cash releases were scheduled under the department daily cap.' ELSE 'Your petty-cash request was declined.' END,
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
      AND acc.role::text = 'accounting_staff'
      AND acc.id <> caller
      AND acc.id IS DISTINCT FROM request.requester_id
      AND acc.id IS DISTINCT FROM request.cash_recipient_id;
  END IF;
END;
$function$;

-- ============================================================================
-- FLOW 7: OFFICE PETTY CASH (office_petty_cash_flow)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.wf_trg_office_petty_cash_start()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status = 'pending' THEN
    PERFORM public.wf_sync_entity_instance_start(
      'office_petty_cash_flow',
      'office_petty_cash',
      NEW.id::text,
      COALESCE(NULLIF(btrim(NEW.purpose), ''), 'Office Petty Cash Request'),
      NEW.office,
      NULL,
      NEW.requester,
      jsonb_build_object('amount', COALESCE(NEW.amount, 0), 'request_id', NEW.id, 'purpose', NEW.purpose)
    );
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_wf_office_petty_cash_start
  AFTER INSERT ON eflow_office_cash.requests
  FOR EACH ROW
  EXECUTE FUNCTION public.wf_trg_office_petty_cash_start();

CREATE OR REPLACE FUNCTION public.wf_trg_office_petty_cash_decision_sync()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_wf_tok uuid := NULL;
  v_res jsonb;
  v_prev_sync text;
BEGIN
  IF current_setting('app.wf_syncing_domain', true) = '1' THEN
    RETURN NEW;
  END IF;

  -- Cancel active workflow instance when requester cancels an unreleased request
  IF NEW.status = 'cancelled' AND OLD.status IN ('pending', 'approved') THEN
    UPDATE public.workflow_active_tokens t
    SET token_status = 'cancelled', completed_at = now()
    FROM public.workflow_instances i
    WHERE t.instance_id = i.id
      AND i.entity_type = 'office_petty_cash'
      AND i.entity_id = NEW.id::text
      AND i.status = 'in_progress'
      AND t.token_status IN ('pending', 'waiting_join');

    UPDATE public.workflow_instances
    SET status = 'cancelled', completed_at = now(), updated_at = now()
    WHERE entity_type = 'office_petty_cash'
      AND entity_id = NEW.id::text
      AND status = 'in_progress';
    RETURN NEW;
  END IF;

  -- Keep native Office Petty Cash approval/rejection synced with multi-stage workflow tokens
  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
    IF EXISTS (
      SELECT 1 FROM public.workflow_instances wi
      WHERE wi.entity_type = 'office_petty_cash'
        AND wi.entity_id = NEW.id::text
        AND wi.status = 'in_progress'
    ) THEN
      v_wf_tok := public.wf_current_entity_token('office_petty_cash', NEW.id::text, auth.uid());
      IF v_wf_tok IS NULL THEN
        RAISE EXCEPTION 'This office petty cash request is waiting on another approval stage in the configured approval flow.' USING ERRCODE = '42501';
      END IF;

      v_prev_sync := COALESCE(current_setting('app.wf_syncing_domain', true), '');
      PERFORM set_config('app.wf_syncing_domain', '1', true);
      v_res := public.wf_advance_token(
        v_wf_tok,
        CASE WHEN NEW.status = 'approved' THEN 'approve' ELSE 'reject' END,
        CASE WHEN NEW.status = 'rejected' THEN 'Declined in Office Petty Cash' ELSE '' END
      );
      -- If multi-stage flow still has another stage pending (e.g., Head -> Accounting), hold at pending until Final Approval!
      IF COALESCE(v_res->>'status', '') = 'in_progress' THEN
        UPDATE eflow_office_cash.requests
        SET status = 'pending', updated_at = now()
        WHERE id = NEW.id;
      END IF;
      PERFORM set_config('app.wf_syncing_domain', v_prev_sync, true);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_wf_office_petty_cash_decision_sync
  AFTER UPDATE OF status ON eflow_office_cash.requests
  FOR EACH ROW
  EXECUTE FUNCTION public.wf_trg_office_petty_cash_decision_sync();
