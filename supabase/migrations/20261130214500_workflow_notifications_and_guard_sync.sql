-- Phase 2 Notification & Runtime Integrity Polish:
-- 1. Fix eflow_project.guard_definition() so non-Head Final Approvers configured in project_closeout_seal can complete projects cleanly.
-- 2. Make wf_enter_node_internal the single, rich notification source for ALL active workflow stages (populating task_id, work_node_id, project_id, financial_record_id/type).
-- 3. Silence legacy hardcoded notifications across Flows 1-7 whenever a live workflow instance is active (zero wrong-person alerts, zero duplicate alerts!).
-- 4. Add Accounting disbursement alerts (petty_cash_release_ready) & requester decision alerts inside wf_execute_domain_transition for Cash Advance and Office Petty Cash.
-- 5. Allow configured Office Petty Cash approvers to submit/approve via eflow_office_cash.command even when Office Head is replaced or is the requester.

-- Helper: returns true if an entity currently has an active in-progress workflow instance
CREATE OR REPLACE FUNCTION public.wf_has_active_instance(p_entity_type text, p_entity_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.workflow_instances i
    WHERE i.entity_type = p_entity_type
      AND i.entity_id = p_entity_id
      AND i.status = 'in_progress'
  );
$function$;

GRANT EXECUTE ON FUNCTION public.wf_has_active_instance(text, text) TO authenticated;

-- 1. Allow authorized workflow-synced Final Approvers to complete projects in guard_definition()
CREATE OR REPLACE FUNCTION eflow_project.guard_definition()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF new.funding_approval_status IS DISTINCT FROM old.funding_approval_status
     AND pg_catalog.current_setting('eflow.syncing_funding_approval_status', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Funding approval status is managed automatically by funding workflows' USING ERRCODE = '42501';
  END IF;

  IF new.financial_closeout_snapshot IS DISTINCT FROM old.financial_closeout_snapshot
     AND pg_catalog.current_setting('eflow.updating_closeout_snapshot', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Financial closeout records are sealed automatically by completion and archive workflows' USING ERRCODE = '42501';
  END IF;

  IF ROW(
       new.project_approval_status,
       new.project_approval_requested_by,
       new.project_approval_requested_at,
       new.project_approved_by,
       new.project_approved_at,
       new.project_approval_feedback
     ) IS DISTINCT FROM ROW(
       old.project_approval_status,
       old.project_approval_requested_by,
       old.project_approval_requested_at,
       old.project_approved_by,
       old.project_approved_at,
       old.project_approval_feedback
     )
     AND pg_catalog.current_setting('eflow.updating_project_approval', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Use the project approval workflow to update project approval status' USING ERRCODE = '42501';
  END IF;

  IF ROW(new.activation_scheduled_at, new.activation_scheduled_by)
     IS DISTINCT FROM ROW(old.activation_scheduled_at, old.activation_scheduled_by)
     AND pg_catalog.current_setting('eflow.updating_activation_schedule', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Use the project activation workflow to schedule or cancel activation' USING ERRCODE = '42501';
  END IF;

  IF ROW(
       new.completion_review_status,
       new.completion_requested_by,
       new.completion_requested_at,
       new.completion_request_note,
       new.completion_review_feedback,
       new.completion_reviewed_by,
       new.completion_reviewed_at
     ) IS DISTINCT FROM ROW(
       old.completion_review_status,
       old.completion_requested_by,
       old.completion_requested_at,
       old.completion_request_note,
       old.completion_review_feedback,
       old.completion_reviewed_by,
       old.completion_reviewed_at
     )
     AND pg_catalog.current_setting('eflow.updating_completion_review', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Use the project completion review workflow to update completion approval status' USING ERRCODE = '42501';
  END IF;

  IF new.status = 'completed' AND old.status IS DISTINCT FROM new.status
     AND pg_catalog.current_setting('app.wf_syncing_domain', true) IS DISTINCT FROM '1'
     AND NOT public.phase2_is_office_head(auth.uid(), new.org_id) THEN
    RAISE EXCEPTION 'Only the configured closeout approver or appointed Head can approve project completion' USING ERRCODE = '42501';
  END IF;

  IF ROW(new.scope, new.project_lead_id, new.funding_not_required, new.setup_completed_at)
     IS DISTINCT FROM ROW(old.scope, old.project_lead_id, old.funding_not_required, old.setup_completed_at) THEN
    IF NOT (
      pg_catalog.current_setting('eflow.certifying_project_funding', true) = '1'
      AND ROW(new.scope, new.project_lead_id, new.setup_completed_at)
          IS NOT DISTINCT FROM ROW(old.scope, old.project_lead_id, old.setup_completed_at)
      AND new.funding_not_required = false
    ) THEN
      IF auth.uid() IS NULL OR NOT public.can_configure_project(old.id, auth.uid()) THEN
        RAISE EXCEPTION 'Only the Office Head or owning project creator may authorize project setup' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF old.status IN ('completed', 'archived') THEN
      RAISE EXCEPTION 'Closed project setup is read-only' USING ERRCODE = '23514';
    END IF;
    IF new.project_lead_id IS DISTINCT FROM old.project_lead_id
       AND EXISTS (SELECT 1 FROM public.tasks WHERE linked_project_id = old.id AND status = 'for_review' AND deleted_at IS NULL) THEN
      RAISE EXCEPTION 'Resolve pending task reviews before changing the project lead' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF new.funding_not_required AND EXISTS (
    SELECT 1 FROM eflow_project.funding WHERE project_id = new.id AND amount > 0
  ) THEN
    RAISE EXCEPTION 'Release existing project funding before declaring no funding required' USING ERRCODE = '23514';
  END IF;

  IF new.funding_not_required AND EXISTS (
    SELECT 1 FROM eflow_project.funding_requests WHERE project_id = new.id AND status IN ('pending', 'pending_accounting')
  ) THEN
    RAISE EXCEPTION 'Cancel or resolve open funding requests before declaring no funding required' USING ERRCODE = '23514';
  END IF;

  RETURN new;
END;
$function$;

-- 2. Complete requester & Accounting disbursement notifications inside wf_execute_domain_transition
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
  v_notify_id uuid;
  v_prev_sync text;
BEGIN
  IF current_setting('app.wf_syncing_domain', true) = '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = p_instance_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_entity_uuid := public.wf_safe_uuid(v_inst.entity_id);
  IF v_entity_uuid IS NULL THEN
    RETURN;
  END IF;

  IF p_actor_id IS NOT NULL THEN
    SELECT COALESCE(full_name, 'Approver') INTO v_actor_name
    FROM public.profiles WHERE id = p_actor_id;
  END IF;

  v_prev_sync := COALESCE(current_setting('app.wf_syncing_domain', true), '');
  PERFORM set_config('app.wf_syncing_domain', '1', true);

  IF p_event = 'stage_advanced' THEN
    SELECT a.user_id, a.node_label INTO v_next_assignee, v_next_node_label
    FROM public.wf_current_entity_assignees(v_inst.entity_type, v_inst.entity_id) a
    LIMIT 1;
  END IF;

  -- 1. SUBTASK OUTPUT REVIEW
  IF v_inst.entity_type = 'subtask_submission' THEN
    v_proposal_id := public.wf_safe_uuid(v_inst.context_snapshot->>'proposal_id');
    IF v_proposal_id IS NULL THEN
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

        FOR v_notify_id IN
          SELECT DISTINCT uid FROM unnest(ARRAY[v_pf.actor_id, v_proj.project_lead_id, v_proj.created_by]) uid
          WHERE uid IS NOT NULL AND uid IS DISTINCT FROM p_actor_id
        LOOP
          INSERT INTO public.notifications (
            user_id, type, title, message, project_id, org_id, actor_id, actor_name,
            reason, entity_type, financial_record_id, financial_record_type
          )
          VALUES (
            v_notify_id,
            'project_funding_decided',
            CASE WHEN p_event = 'returned' THEN 'Project funding returned for changes' ELSE 'Project funding declined' END,
            format('%s %s the funding request for "%s"%s',
              v_actor_name,
              CASE WHEN p_event = 'returned' THEN 'returned' ELSE 'declined' END,
              COALESCE(v_proj.title, 'project'),
              CASE WHEN v_clean_remarks <> '' THEN ': ' || v_clean_remarks ELSE '.' END
            ),
            v_proj.id, v_proj.org_id, p_actor_id, v_actor_name,
            NULLIF(v_clean_remarks, ''), 'project_funding', v_pf.id, 'project_funding'
          );
        END LOOP;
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
      SELECT COALESCE(title, '') INTO v_task_title FROM public.tasks WHERE id = v_req.task_id;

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

        IF v_req.requester_id IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_req.requester_id, 'petty_cash_decision', 'Petty cash approved and scheduled',
            'Your request was approved. Cash releases were scheduled for Accounting disbursement.',
            v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
          );
        END IF;

        -- Notify Accounting Staff that cash release is ready for disbursement!
        INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        SELECT acc.id,
               'petty_cash_release_ready',
               'Cash release scheduled — Accounting action required',
               v_actor_name || ' approved ₱' || to_char(v_req.requested_amount, 'FM999,999,999,990.00') ||
                 CASE WHEN v_task_title <> '' THEN ' for "' || v_task_title || '"' ELSE '' END ||
                 '. Open Voucher & Cash Releases to process disbursement.',
               v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_req.id, 'petty_cash_request'
        FROM public.profiles acc
        WHERE acc.org_id = v_req.org_id
          AND acc.is_active = true
          AND acc.role::text = 'accounting_staff'
          AND acc.id IS DISTINCT FROM p_actor_id
          AND acc.id IS DISTINCT FROM v_req.requester_id
          AND acc.id IS DISTINCT FROM v_req.cash_recipient_id;

      ELSIF p_event = 'returned' THEN
        UPDATE public.petty_cash_requests
        SET status = 'department_changes_requested',
            department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Returned for revision'),
            updated_at = now()
        WHERE id = v_req.id;

        IF v_req.requester_id IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_req.requester_id, 'petty_cash_changes', 'Cash advance needs changes',
            format('%s returned your cash advance request for correction: %s', v_actor_name, COALESCE(NULLIF(v_clean_remarks, ''), 'Review remarks.')),
            v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
          );
        END IF;

      ELSIF p_event = 'rejected' THEN
        UPDATE public.petty_cash_requests
        SET status = 'rejected',
            approved_by = p_actor_id,
            department_decision_reason = COALESCE(NULLIF(v_clean_remarks, ''), 'Declined'),
            decided_at = now(),
            updated_at = now()
        WHERE id = v_req.id;

        IF v_req.requester_id IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_req.requester_id, 'petty_cash_decision', 'Petty cash declined',
            format('%s declined your cash advance request: %s', v_actor_name, COALESCE(NULLIF(v_clean_remarks, ''), 'No reason provided.')),
            v_req.task_id, v_task_title, v_req.org_id, p_actor_id, v_actor_name, v_clean_remarks, v_req.id, 'petty_cash_request'
          );
        END IF;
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

        IF v_oc.requester IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
          VALUES (
            v_oc.requester, 'petty_cash_decision', 'Office petty cash approved',
            format('%s approved your ₱%s Office Petty Cash request for "%s". Waiting for Accounting release.', v_actor_name, to_char(v_oc.amount, 'FM999,999,990.00'), v_oc.purpose),
            v_oc.office, p_actor_id, v_actor_name, v_oc.id, 'office_petty_cash'
          );
        END IF;

        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        SELECT acc.id,
               'petty_cash_release_ready',
               'Office petty cash approved — ready to release',
               format('%s approved ₱%s for "%s". Open Office Petty Cash to release cash.', v_actor_name, to_char(v_oc.amount, 'FM999,999,990.00'), v_oc.purpose),
               v_oc.office, p_actor_id, v_actor_name, v_oc.id, 'office_petty_cash'
        FROM public.profiles acc
        WHERE acc.org_id = v_oc.office
          AND acc.is_active = true
          AND acc.role::text = 'accounting_staff'
          AND acc.id IS DISTINCT FROM p_actor_id;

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

        IF v_oc.requester IS DISTINCT FROM p_actor_id THEN
          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            v_oc.requester, 'petty_cash_decision',
            CASE WHEN p_event = 'returned' THEN 'Office petty cash returned' ELSE 'Office petty cash declined' END,
            format('%s %s your ₱%s Office Petty Cash request for "%s"%s',
              v_actor_name,
              CASE WHEN p_event = 'returned' THEN 'returned' ELSE 'declined' END,
              to_char(v_oc.amount, 'FM999,999,990.00'),
              v_oc.purpose,
              CASE WHEN v_clean_remarks <> '' THEN ': ' || v_clean_remarks ELSE '.' END
            ),
            v_oc.office, p_actor_id, v_actor_name, NULLIF(v_clean_remarks, ''), v_oc.id, 'office_petty_cash'
          );
        END IF;
      END IF;
    END IF;
  END IF;

  PERFORM set_config('app.wf_syncing_domain', v_prev_sync, true);
END;
$function$;

-- 3. Rich single-source stage notifications in wf_enter_node_internal (populates deep links, avoids duplicate terminal alerts!)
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

      -- Populate rich deep-link metadata for the notification bell & Inbox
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

    PERFORM public.wf_execute_domain_transition(
      p_instance_id,
      CASE WHEN v_node.node_type = 'terminal_approved' THEN 'approved' ELSE 'rejected' END,
      auth.uid(),
      v_remarks
    );

    -- Only emit generic workflow_completed notification for custom_request flows (wired flows emit their own rich domain notification!)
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

-- 4. Eliminate duplicate requester notifications in wf_advance_token on Return / Reject for wired flows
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
  v_is_wired_domain boolean := false;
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

  v_is_wired_domain := v_inst.entity_type IN (
    'subtask_submission', 'task_submission', 'project_opening',
    'project_funding', 'project_closeout', 'petty_cash_request', 'office_petty_cash'
  );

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

      IF NOT v_is_wired_domain THEN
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

    IF NOT v_is_wired_domain THEN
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
  END IF;

  SELECT * INTO v_inst FROM public.workflow_instances WHERE id = v_inst.id;
  RETURN jsonb_build_object(
    'instance_id', v_inst.id,
    'status', v_inst.status,
    'action', p_action
  );
END;
$function$;

-- 5. Deduplicate & silence wrong-person legacy submission notifications across Flows 1, 2, 3, 5, 6, 7

-- Flow 1: eflow_m7.propose_work -> notify via live subtask_review_flow once (legacy fallback only for personal projects / no live flow)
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
  v_wf_inst_id uuid := NULL;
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

  IF p_node IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.personal_tasks WHERE id = p_root) THEN
    SELECT * INTO v_task FROM public.tasks WHERE id = p_root;
    SELECT * INTO v_subtask FROM public.subtasks WHERE id = p_node;
    IF v_task.id IS NOT NULL AND v_subtask.id IS NOT NULL THEN
      v_wf_inst_id := public.wf_sync_entity_instance_start(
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

  -- Legacy notification only when NOT handled by live subtask_review_flow (e.g. personal projects or task-level progress)
  IF v_wf_inst_id IS NULL THEN
    INSERT INTO public.notifications(user_id, type, title, message, task_id, actor_id, work_node_id, entity_type, project_id)
    SELECT chosen, 'approval_needed', 'Work awaiting Lead review', 'Open the work to review the submission.', p_root, actor, p_node,
      CASE WHEN EXISTS (SELECT 1 FROM public.personal_tasks WHERE id = p_root) THEN 'm7_personal_work_proposal' ELSE 'm7_work_proposal' END,
      (SELECT project_id FROM public.personal_tasks WHERE id = p_root);
  END IF;

  RETURN to_jsonb(existing);
END;
$function$;

-- Flow 2: public.submit_task_for_review -> single notification via task_review_flow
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
  v_wf_inst_id uuid := NULL;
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

  v_wf_inst_id := public.wf_sync_entity_instance_start(
    'task_review_flow',
    'task_submission',
    p_task_id::text,
    t.title,
    t.org_id,
    v_proj_uuid,
    caller,
    jsonb_build_object('task_id', p_task_id, 'submission_id', submission_id)
  );

  IF v_wf_inst_id IS NULL AND resolved_reviewer <> caller THEN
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

-- Flow 3: Silence hardcoded head_user_id notifications when project_opening_approval instance is live
CREATE OR REPLACE FUNCTION eflow_project.finish_setup(p_project uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  p public.projects;
  v_creator uuid;
  v_head_id uuid;
  v_actor_name text;
BEGIN
  SELECT * INTO p FROM public.projects WHERE id = p_project FOR UPDATE;
  IF p.id IS NULL OR auth.uid() IS NULL OR NOT public.can_configure_project(p.id, auth.uid()) THEN
    RAISE EXCEPTION 'Only the Office Head or project creator may finish setup' USING ERRCODE = '42501';
  END IF;

  UPDATE public.projects
  SET setup_completed_at = now(), updated_at = clock_timestamp()
  WHERE id = p.id
  RETURNING * INTO p;

  IF NOT eflow_project.can_draft_work(p.id) THEN
    RAISE EXCEPTION 'Provide title, description, scope, project lead, and submitted or certified funding (or select No funding required)' USING ERRCODE = '23514';
  END IF;

  v_creator := COALESCE(p.created_by, auth.uid());
  IF p.source_collaboration_draft_id IS NULL
     AND p.funding_not_required = true
     AND NOT public.phase2_is_office_head(v_creator, p.org_id)
     AND NOT public.phase2_is_office_head(auth.uid(), p.org_id)
     AND p.project_approval_status NOT IN ('approved', 'pending_head') THEN
    SELECT head_user_id INTO v_head_id FROM public.organizations WHERE id = p.org_id;
    SELECT COALESCE(full_name, 'Staff') INTO v_actor_name FROM public.profiles WHERE id = auth.uid();

    PERFORM pg_catalog.set_config('eflow.updating_project_approval', '1', true);
    UPDATE public.projects
    SET project_approval_status = 'pending_head',
        project_approval_requested_by = auth.uid(),
        project_approval_requested_at = now(),
        project_approval_feedback = NULL
    WHERE id = p.id;
    PERFORM pg_catalog.set_config('eflow.updating_project_approval', '', true);

    IF NOT public.wf_has_active_instance('project_opening', p.id::text)
       AND v_head_id IS NOT NULL AND v_head_id <> auth.uid() THEN
      INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name, entity_type)
      VALUES (
        v_head_id, 'project_approval_request', 'Project approval required',
        v_actor_name || ' submitted "' || p.title || '" (no funding required) for approval.',
        p.id, p.org_id, auth.uid(), v_actor_name, 'project_approval'
      );
    END IF;

    INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id, after_data)
    VALUES (
      auth.uid(), 'project', p.id::text, 'project.head_approval_requested', p.org_id,
      jsonb_build_object('fundingNotRequired', true)
    );
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_project.save_details(p_project uuid, p_details jsonb)
 RETURNS projects
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  p public.projects;
  v_old_lead uuid;
  v_old_start date;
  v_old_end date;
  v_old_scope text;
  v_old_no_funding boolean;
  leader uuid;
  v_org_head uuid;
  v_creator uuid;
  v_actor_name text;
BEGIN
  SELECT * INTO p FROM public.projects WHERE id = p_project FOR UPDATE;
  IF p.id IS NULL OR auth.uid() IS NULL OR NOT public.can_configure_project(p.id, auth.uid()) THEN
    RAISE EXCEPTION 'You need project management access on this project to save project setup' USING ERRCODE = '42501';
  END IF;
  IF p.updated_at IS DISTINCT FROM (p_details->>'version')::timestamptz THEN
    RAISE EXCEPTION 'Project changed elsewhere. Reopen setup and review current details before saving' USING ERRCODE = '40001';
  END IF;

  v_old_lead := p.project_lead_id;
  v_old_start := p.start_date;
  v_old_end := p.target_date;
  v_old_scope := p.scope;
  v_old_no_funding := p.funding_not_required;

  leader := NULLIF(p_details->>'lead', '')::uuid;
  IF leader IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = leader AND is_active AND org_id = p.org_id AND role::text NOT IN ('admin', 'viewer', 'super_admin')
  ) THEN
    RAISE EXCEPTION 'Choose an active project lead from the implementing office' USING ERRCODE = '23514';
  END IF;

  IF length(btrim(p_details->>'title')) NOT BETWEEN 1 AND 200
     OR length(COALESCE(p_details->>'description', '')) > 8000
     OR length(COALESCE(p_details->>'scope', '')) > 8000 THEN
    RAISE EXCEPTION 'Enter a project title up to 200 characters; description and scope may each contain up to 8,000 characters' USING ERRCODE = '23514';
  END IF;

  UPDATE public.projects
  SET title = btrim(p_details->>'title'),
      description = COALESCE(p_details->>'description', ''),
      scope = COALESCE(p_details->>'scope', ''),
      project_lead_id = leader,
      start_date = COALESCE(NULLIF(p_details->>'start', '')::date, start_date),
      target_date = COALESCE(NULLIF(p_details->>'end', '')::date, target_date),
      funding_not_required = COALESCE((p_details->>'noFunding')::boolean, false),
      updated_at = clock_timestamp()
  WHERE id = p.id
  RETURNING * INTO p;

  IF p.start_date IS NOT NULL AND p.target_date IS NOT NULL AND p.start_date > p.target_date THEN
    RAISE EXCEPTION 'Project target date must be on or after its start date' USING ERRCODE = '23514';
  END IF;

  IF p.activation_scheduled_at IS NOT NULL
     AND ROW(p.start_date, p.target_date, p.scope, p.funding_not_required)
         IS DISTINCT FROM ROW(v_old_start, v_old_end, v_old_scope, v_old_no_funding) THEN
    PERFORM pg_catalog.set_config('eflow.updating_activation_schedule', '1', true);
    UPDATE public.projects
    SET activation_scheduled_at = NULL,
        activation_scheduled_by = NULL
    WHERE id = p.id
    RETURNING * INTO p;
    PERFORM pg_catalog.set_config('eflow.updating_activation_schedule', '', true);
  END IF;

  SELECT head_user_id INTO v_org_head FROM public.organizations WHERE id = p.org_id;
  SELECT COALESCE(full_name, 'Staff') INTO v_actor_name FROM public.profiles WHERE id = auth.uid();

  v_creator := COALESCE(p.created_by, auth.uid());
  IF p.setup_completed_at IS NOT NULL
     AND p.source_collaboration_draft_id IS NULL
     AND p.funding_not_required = true
     AND NOT public.phase2_is_office_head(v_creator, p.org_id)
     AND NOT public.phase2_is_office_head(auth.uid(), p.org_id)
     AND p.project_approval_status = 'not_required' THEN
    PERFORM pg_catalog.set_config('eflow.updating_project_approval', '1', true);
    UPDATE public.projects
    SET project_approval_status = 'pending_head',
        project_approval_requested_by = auth.uid(),
        project_approval_requested_at = now(),
        project_approval_feedback = NULL
    WHERE id = p.id
    RETURNING * INTO p;
    PERFORM pg_catalog.set_config('eflow.updating_project_approval', '', true);

    IF NOT public.wf_has_active_instance('project_opening', p.id::text)
       AND v_org_head IS NOT NULL AND v_org_head <> auth.uid() THEN
      INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name, entity_type)
      VALUES (
        v_org_head, 'project_approval_request', 'Project approval required',
        v_actor_name || ' updated "' || p.title || '" (no funding required) and submitted it for approval.',
        p.id, p.org_id, auth.uid(), v_actor_name, 'project_approval'
      );
    END IF;
  END IF;

  IF p.project_lead_id IS NOT NULL THEN
    INSERT INTO public.project_office_members (project_office_id, user_id, selected_by)
      SELECT id, p.project_lead_id, auth.uid()
      FROM public.project_offices
      WHERE project_id = p.id AND office_id = p.org_id AND relationship_type = 'lead'
      ON CONFLICT DO NOTHING;
    INSERT INTO public.project_members (project_id, user_id, role)
      VALUES (p.id, p.project_lead_id, 'member')
      ON CONFLICT DO NOTHING;

    IF p.project_lead_id IS DISTINCT FROM v_old_lead THEN
      UPDATE public.tasks t
      SET reviewer_id = CASE
            WHEN t.assigned_to = p.project_lead_id THEN CASE WHEN v_org_head IS DISTINCT FROM t.assigned_to THEN v_org_head ELSE NULL END
            ELSE p.project_lead_id
          END,
          backup_reviewer_id = NULL,
          review_route_mode = 'explicit'
      WHERE t.linked_project_id = p.id
        AND t.deleted_at IS NULL
        AND t.status NOT IN ('completed', 'cancelled');

      IF p.project_lead_id <> auth.uid() THEN
        INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name)
        VALUES (
          p.project_lead_id, 'assignment', 'Appointed as Project Lead',
          v_actor_name || ' assigned you as Project Lead for "' || p.title || '".',
          p.id, p.org_id, auth.uid(), v_actor_name
        );
      END IF;
    END IF;
  END IF;

  RETURN p;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resubmit_project_for_head_approval(p_project uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  p public.projects;
  v_uid uuid := auth.uid();
  v_head_id uuid;
  v_actor_name text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p FROM public.projects WHERE id = p_project FOR UPDATE;
  IF p.id IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.can_configure_project(p.id, v_uid) OR eflow_project.lead(p.id, v_uid)) THEN
    RAISE EXCEPTION 'Project management access required to resubmit for approval' USING ERRCODE = '42501';
  END IF;
  IF p.status <> 'planning' OR p.project_approval_status <> 'rejected' THEN
    RAISE EXCEPTION 'Only declined planning projects can be resubmitted for approval' USING ERRCODE = '23514';
  END IF;

  SELECT head_user_id INTO v_head_id FROM public.organizations WHERE id = p.org_id;
  SELECT COALESCE(full_name, 'Staff') INTO v_actor_name FROM public.profiles WHERE id = v_uid;

  PERFORM pg_catalog.set_config('eflow.updating_project_approval', '1', true);
  UPDATE public.projects
  SET project_approval_status = 'pending_head',
      project_approval_requested_by = v_uid,
      project_approval_requested_at = now(),
      project_approval_feedback = NULL,
      updated_at = now()
  WHERE id = p.id;
  PERFORM pg_catalog.set_config('eflow.updating_project_approval', '', true);

  IF NOT public.wf_has_active_instance('project_opening', p.id::text)
     AND v_head_id IS NOT NULL AND v_head_id <> v_uid THEN
    INSERT INTO public.notifications (user_id, type, title, message, project_id, org_id, actor_id, actor_name, entity_type)
    VALUES (
      v_head_id, 'project_approval_request', 'Project resubmitted for approval',
      v_actor_name || ' resubmitted "' || p.title || '" for approval.',
      p.id, p.org_id, v_uid, v_actor_name, 'project_approval'
    );
  END IF;

  INSERT INTO public.audit_events (actor_id, entity_type, entity_id, action, org_id)
  VALUES (v_uid, 'project', p.id::text, 'project.head_approval_resubmitted', p.org_id);
END;
$function$;

-- Flow 5: public.request_project_completion_review -> single notification via project_closeout_seal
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
  v_wf_inst_id uuid := NULL;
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

  v_wf_inst_id := public.wf_sync_entity_instance_start(
    'project_closeout_seal',
    'project_closeout',
    p.id::text,
    'Project Closeout: ' || p.title,
    p.org_id,
    p.id,
    v_uid,
    jsonb_build_object('project_id', p.id)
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

-- Flow 6: Silence wrong-person legacy notifications in cash_request_v2, create_petty_cash_request, and notify_corrected_cash_request_reviewer
CREATE OR REPLACE FUNCTION eflow_budget.cash_request_v2(
  p_task uuid,
  p_subtask uuid,
  p_lines jsonb,
  p_purpose text,
  p_needed_by date,
  p_key uuid,
  p_existing uuid DEFAULT NULL::uuid
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  caller uuid := auth.uid();
  t public.tasks;
  a public.work_budget_allocations;
  b public.department_fiscal_budgets;
  c public.budget_commitments;
  cap public.work_budget_allocations;
  r public.petty_cash_requests;
  command eflow_budget.cash_commands;
  lines jsonb;
  line jsonb;
  payload jsonb;
  total numeric;
  source uuid;
  first_source uuid;
  created uuid;
  leader uuid;
  next_status text;
BEGIN
  PERFORM eflow_r7.lock_impact(p_task);
  IF caller IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = caller AND is_active AND role NOT IN ('admin', 'super_admin', 'viewer')) THEN
    RAISE EXCEPTION 'Active operational account required' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NULL OR NULLIF(btrim(p_purpose), '') IS NULL THEN
    RAISE EXCEPTION 'Enter a purchase purpose and request key' USING ERRCODE = '22023';
  END IF;

  lines := eflow_budget.canonical_cash_lines(p_lines);
  SELECT sum((value->>'amount')::numeric) INTO total FROM jsonb_array_elements(lines);
  IF NOT eflow_budget.valid_money(total) THEN
    RAISE EXCEPTION 'Invalid final request total' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO t FROM public.tasks WHERE id = p_task AND deleted_at IS NULL;
  leader := COALESCE(t.assigned_to, t.recommendation_lead_id);
  IF t.id IS NULL OR leader IS NULL THEN
    RAISE EXCEPTION 'Funded task and Task Leader required' USING ERRCODE = '22023';
  END IF;

  IF p_subtask IS NULL THEN
    IF caller <> leader THEN
      RAISE EXCEPTION 'Only the Task Leader can submit a task-level request' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.subtasks WHERE id = p_subtask AND task_id = p_task AND (caller = leader OR caller = ANY(COALESCE(assigned_to_ids, '{}'::uuid[])))) THEN
    RAISE EXCEPTION 'Only the Task Leader or an assigned contributor can request cash for this subtask' USING ERRCODE = '42501';
  END IF;

  payload := jsonb_build_object('task', p_task, 'subtask', p_subtask, 'lines', lines, 'purpose', btrim(p_purpose), 'neededBy', p_needed_by, 'existing', p_existing);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('eflow:cash-command:' || caller::text || ':' || p_key::text, 0));

  SELECT * INTO command FROM eflow_budget.cash_commands WHERE actor_id = caller AND idempotency_key = p_key;
  IF command.request_id IS NOT NULL THEN
    IF command.payload IS DISTINCT FROM payload THEN
      RAISE EXCEPTION 'Request key belongs to a different purchase' USING ERRCODE = '22023';
    END IF;
    RETURN command.request_id;
  END IF;

  IF p_existing IS NULL THEN
    SELECT * INTO r FROM public.petty_cash_requests WHERE requester_id = caller AND idempotency_key = p_key;
    IF r.id IS NOT NULL THEN
      IF r.task_id IS DISTINCT FROM p_task OR r.subtask_id IS DISTINCT FROM p_subtask OR r.requested_amount <> total OR r.purpose <> btrim(p_purpose) OR r.needed_by IS DISTINCT FROM p_needed_by
        OR (r.funding_lines_payload IS NOT NULL AND eflow_budget.canonical_cash_lines(r.funding_lines_payload->'lines') IS DISTINCT FROM lines)
        OR (r.funding_lines_payload IS NULL AND (jsonb_array_length(lines) <> 1 OR r.allocation_line_id IS DISTINCT FROM (lines->0->>'allocationLineId')::uuid)) THEN
        RAISE EXCEPTION 'Request key belongs to a different purchase' USING ERRCODE = '22023';
      END IF;
      RETURN r.id;
    END IF;
  END IF;

  IF p_needed_by < (now() AT TIME ZONE 'Asia/Manila')::date THEN
    RAISE EXCEPTION 'Needed-by date cannot be earlier than today' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO a FROM public.work_budget_allocations WHERE task_id = p_task AND subtask_id IS NULL AND status = 'approved' FOR UPDATE;
  IF a.id IS NULL THEN RAISE EXCEPTION 'Work has no approved funding' USING ERRCODE = '22023'; END IF;

  SELECT * INTO c FROM public.budget_commitments WHERE id = a.commitment_id AND status = 'active';
  SELECT * INTO b FROM public.department_fiscal_budgets WHERE id = c.fiscal_budget_id AND status = 'locked' FOR UPDATE;
  IF b.id IS NULL THEN RAISE EXCEPTION 'The annual department budget is no longer open' USING ERRCODE = '22023'; END IF;

  IF p_existing IS NOT NULL THEN
    SELECT * INTO r FROM public.petty_cash_requests WHERE id = p_existing FOR UPDATE;
    IF r.id IS NULL OR r.requester_id <> caller OR r.task_id IS DISTINCT FROM p_task OR r.subtask_id IS DISTINCT FROM p_subtask OR r.commitment_id IS DISTINCT FROM c.id THEN
      RAISE EXCEPTION 'Only the requester can correct this request' USING ERRCODE = '42501';
    END IF;
    IF r.status NOT IN ('leader_changes_requested', 'department_changes_requested') THEN
      RAISE EXCEPTION 'This request is not awaiting corrections' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF p_subtask IS NOT NULL THEN
    SELECT * INTO cap FROM public.work_budget_allocations WHERE task_id = p_task AND subtask_id = p_subtask AND status = 'approved' FOR UPDATE;
  END IF;

  FOR line IN SELECT value FROM jsonb_array_elements(lines) LOOP
    source := (line->>'allocationLineId')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.work_budget_allocation_lines WHERE id = source AND allocation_id = a.id) THEN
      RAISE EXCEPTION 'Source belongs to different work' USING ERRCODE = '42501';
    END IF;
    IF cap.id IS NOT NULL THEN
      IF source IS DISTINCT FROM cap.parent_allocation_line_id OR (line->>'amount')::numeric > public.subtask_cap_available(cap.id, p_existing) THEN
        RAISE EXCEPTION 'Request exceeds its protected subtask source cap' USING ERRCODE = '22023';
      END IF;
    ELSIF (line->>'amount')::numeric > public.task_budget_line_available(source, p_existing) THEN
      RAISE EXCEPTION 'Funding line has insufficient requestable balance' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  first_source := (lines->0->>'allocationLineId')::uuid;
  next_status := CASE WHEN caller = leader THEN 'pending_department_approval' ELSE 'pending_leader_review' END;
  IF EXISTS (SELECT 1 FROM public.projects WHERE id = t.linked_project_id AND project_lead_id IS NOT NULL) THEN
    leader := COALESCE(
      (SELECT a2.user_id FROM public.wf_resolve_published_first_assignees(
        'cash_advance_approval', 'petty_cash_request', gen_random_uuid()::text, b.org_id, t.linked_project_id, caller,
        jsonb_build_object('amount', total, 'task_id', t.id, 'subtask_id', p_subtask)
      ) a2 LIMIT 1),
      eflow_project.reviewer(t.id, caller)
    );
    IF leader IS NULL THEN
      RAISE EXCEPTION 'Appoint an independent reviewer before requesting cash' USING ERRCODE = '23514';
    END IF;
    next_status := 'pending_department_approval';
  END IF;

  IF p_existing IS NULL THEN
    INSERT INTO public.petty_cash_requests(
      fiscal_budget_id, commitment_id, allocation_id, allocation_line_id, org_id, task_id, subtask_id,
      requester_id, task_leader_id, cash_recipient_id, purpose, requested_amount, needed_by,
      status, reservation_expires_at, idempotency_key, funding_lines_payload
    )
    VALUES (
      b.id, c.id, COALESCE(cap.id, a.id), first_source, b.org_id, t.id, p_subtask,
      caller, leader, caller, btrim(p_purpose), total, p_needed_by,
      next_status, now() + interval '7 days', p_key, payload
    )
    RETURNING id INTO created;

    -- Only send legacy notification if live cash_advance_approval trigger did NOT start a workflow instance
    IF NOT public.wf_has_active_instance('petty_cash_request', created::text) THEN
      INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, financial_record_id, financial_record_type)
      SELECT recipient,
        CASE WHEN next_status = 'pending_leader_review' THEN 'petty_cash_leader_review' ELSE 'petty_cash_department_approval' END,
        CASE WHEN next_status = 'pending_leader_review' THEN 'Cash request needs your endorsement' ELSE 'Cash request needs fiscal authorization' END,
        COALESCE(profile.full_name, 'A contributor') || ' requested ₱' || to_char(total, 'FM999G999G999G990D00') || ' for ' || btrim(p_purpose) || ' in "' || t.title || '".',
        t.id, t.title, caller, COALESCE(profile.full_name, ''), created, 'petty_cash_request'
      FROM (
        SELECT leader AS recipient WHERE next_status = 'pending_leader_review' OR EXISTS (SELECT 1 FROM public.projects WHERE id = t.linked_project_id AND project_lead_id IS NOT NULL)
        UNION ALL
        SELECT public.organization_approver_ids(b.org_id) WHERE next_status = 'pending_department_approval' AND NOT EXISTS (SELECT 1 FROM public.projects WHERE id = t.linked_project_id AND project_lead_id IS NOT NULL)
      ) recipients
      LEFT JOIN public.profiles profile ON profile.id = caller
      WHERE recipient <> caller;
    END IF;
  ELSE
    created := r.id;
    UPDATE public.petty_cash_requests
    SET allocation_line_id = first_source,
        allocation_id = COALESCE(cap.id, a.id),
        requested_amount = total,
        funding_lines_payload = payload,
        purpose = btrim(p_purpose),
        needed_by = p_needed_by,
        status = next_status,
        approved_amount = NULL, approved_by = NULL, approval_reason = NULL, decided_at = NULL,
        leader_decided_by = NULL, leader_decision_reason = NULL, leader_decided_at = NULL,
        department_decision_reason = NULL,
        reservation_expires_at = now() + interval '7 days',
        updated_at = now()
    WHERE id = created;
  END IF;

  INSERT INTO eflow_budget.cash_commands(actor_id, idempotency_key, request_id, payload)
  VALUES (caller, p_key, created, payload);

  RETURN created;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_petty_cash_request(
  p_allocation_id uuid,
  p_amount numeric,
  p_purpose text,
  p_needed_by date,
  p_subtask_id uuid DEFAULT NULL::uuid
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  caller uuid := auth.uid();
  allocation public.work_budget_allocations;
  commitment public.budget_commitments;
  budget public.department_fiscal_budgets;
  task public.tasks;
  subtask public.subtasks;
  resolved_subtask_id uuid;
  request_id uuid;
  task_leader uuid;
  request_status text;
  allocation_used numeric := 0;
  child_caps_total numeric := 0;
  task_total_used numeric := 0;
  is_authorized boolean := false;
BEGIN
  PERFORM eflow_r7.lock_impact((SELECT task_id FROM public.work_budget_allocations WHERE id = p_allocation_id));
  IF caller IS NULL THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501'; END IF;
  IF p_amount <= 0 THEN RAISE EXCEPTION 'Requested amount must be greater than zero' USING ERRCODE = '22023'; END IF;
  IF NULLIF(btrim(p_purpose), '') IS NULL THEN RAISE EXCEPTION 'Explain what the petty cash will be used for' USING ERRCODE = '22023'; END IF;

  SELECT * INTO allocation FROM public.work_budget_allocations WHERE id = p_allocation_id AND status = 'approved';
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose an approved task or subtask budget allocation' USING ERRCODE = '22023'; END IF;

  SELECT * INTO commitment FROM public.budget_commitments WHERE id = allocation.commitment_id AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'The proposal budget is no longer active' USING ERRCODE = '22023'; END IF;

  SELECT * INTO budget FROM public.department_fiscal_budgets WHERE id = commitment.fiscal_budget_id AND status = 'locked';
  IF NOT FOUND THEN RAISE EXCEPTION 'The annual department budget is no longer open' USING ERRCODE = '22023'; END IF;

  SELECT * INTO task FROM public.tasks WHERE id = allocation.task_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'The funded task no longer exists' USING ERRCODE = 'P0002'; END IF;

  task_leader := COALESCE(task.recommendation_lead_id, task.assigned_to);
  IF task_leader IS NULL THEN RAISE EXCEPTION 'This task has no Team Leader for petty-cash routing' USING ERRCODE = '22023'; END IF;

  resolved_subtask_id := COALESCE(p_subtask_id, allocation.subtask_id);
  IF resolved_subtask_id IS NOT NULL THEN
    SELECT * INTO subtask FROM public.subtasks WHERE id = resolved_subtask_id AND task_id = task.id;
  END IF;

  IF caller = task_leader THEN
    is_authorized := true;
  ELSIF allocation.subtask_id IS NOT NULL OR resolved_subtask_id IS NOT NULL THEN
    IF subtask.id IS NOT NULL AND COALESCE(subtask.assigned_to_ids, '{}'::uuid[]) @> ARRAY[caller] THEN
      is_authorized := true;
    END IF;
  ELSIF COALESCE(task.team_member_ids, '{}'::uuid[]) @> ARRAY[caller] OR task.assigned_to = caller THEN
    is_authorized := true;
  END IF;

  IF NOT is_authorized THEN
    RAISE EXCEPTION 'Only the Task Leader or an assigned contributor can request against this allocation' USING ERRCODE = '42501';
  END IF;

  IF allocation.subtask_id IS NOT NULL THEN
    SELECT COALESCE(sum(CASE WHEN status = 'settled' THEN actual_spent ELSE COALESCE(approved_amount, requested_amount) END), 0) INTO allocation_used
    FROM public.petty_cash_requests
    WHERE allocation_id = allocation.id AND status NOT IN ('rejected', 'cancelled', 'leader_changes_requested', 'department_changes_requested');
    IF allocation_used + p_amount > allocation.amount THEN
      RAISE EXCEPTION 'This subtask budget cap does not have enough remaining funds (Max: %)', to_char(allocation.amount - allocation_used, 'FM999G999G990D00') USING ERRCODE = '22023';
    END IF;
  ELSE
    SELECT COALESCE(sum(CASE WHEN status = 'settled' THEN actual_spent ELSE COALESCE(approved_amount, requested_amount) END), 0) INTO task_total_used
    FROM public.petty_cash_requests
    WHERE allocation_id = allocation.id AND status NOT IN ('rejected', 'cancelled', 'leader_changes_requested', 'department_changes_requested');
    SELECT COALESCE(sum(amount), 0) INTO child_caps_total
    FROM public.work_budget_allocations WHERE task_id = task.id AND subtask_id IS NOT NULL AND status = 'approved';
    IF (task_total_used + child_caps_total + p_amount) > allocation.amount THEN
      RAISE EXCEPTION 'The shared task budget does not have enough remaining funds (Available: %)', to_char(GREATEST(0, allocation.amount - task_total_used - child_caps_total), 'FM999G999G990D00') USING ERRCODE = '22023';
    END IF;
  END IF;

  request_status := CASE WHEN caller = task_leader THEN 'pending_department_approval' ELSE 'pending_leader_review' END;

  INSERT INTO public.petty_cash_requests(
    fiscal_budget_id, commitment_id, allocation_id, org_id, task_id, subtask_id,
    requester_id, task_leader_id, cash_recipient_id, purpose, requested_amount, needed_by, status
  ) VALUES (
    budget.id, commitment.id, allocation.id, budget.org_id, allocation.task_id, resolved_subtask_id,
    caller, task_leader, caller, btrim(p_purpose), p_amount, p_needed_by, request_status
  ) RETURNING id INTO request_id;

  IF NOT public.wf_has_active_instance('petty_cash_request', request_id::text) THEN
    IF request_status = 'pending_leader_review' THEN
      INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, financial_record_id, financial_record_type)
      SELECT task_leader, 'petty_cash_leader_review', 'Petty cash needs your endorsement',
        COALESCE(profile.full_name, 'A team member') || ' requested ₱' || to_char(p_amount, 'FM999G999G990D00') || ' for "' || COALESCE(subtask.title, task.title) || '".',
        task.id, task.title, caller, COALESCE(profile.full_name, ''), request_id, 'petty_cash_request'
      FROM public.profiles profile WHERE profile.id = caller AND task_leader <> caller;
    ELSE
      INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, financial_record_id, financial_record_type)
      SELECT approver_id, 'petty_cash_department_approval', 'Petty cash awaiting department approval',
        COALESCE(profile.full_name, 'A Task Leader') || ' requested ₱' || to_char(p_amount, 'FM999G999G990D00') || ' for "' || COALESCE(subtask.title, task.title) || '".',
        task.id, task.title, caller, COALESCE(profile.full_name, ''), request_id, 'petty_cash_request'
      FROM public.organization_approver_ids(task.org_id) approver_id
      LEFT JOIN public.profiles profile ON profile.id = caller
      WHERE approver_id <> caller;
    END IF;
  END IF;

  RETURN request_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.notify_corrected_cash_request_reviewer()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  task_title_value text;
  actor_name_value text;
BEGIN
  IF OLD.status NOT IN ('leader_changes_requested', 'department_changes_requested')
     OR NEW.status NOT IN ('pending_leader_review', 'pending_department_approval') THEN
    RETURN NEW;
  END IF;

  -- Skip hardcoded legacy notification whenever cash_advance_approval is actively routing this request
  IF public.wf_has_active_instance('petty_cash_request', NEW.id::text)
     OR EXISTS (
       SELECT 1 FROM public.workflow_blueprints b
       JOIN public.workflow_versions v ON v.blueprint_id = b.id AND v.status = 'published'
       WHERE b.workflow_key = 'cash_advance_approval' AND b.is_active IS TRUE
     ) THEN
    RETURN NEW;
  END IF;

  SELECT task.title INTO task_title_value FROM public.tasks task WHERE task.id = NEW.task_id;
  SELECT profile.full_name INTO actor_name_value FROM public.profiles profile WHERE profile.id = NEW.requester_id;

  IF NEW.status = 'pending_leader_review' THEN
    INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, financial_record_id, financial_record_type)
    VALUES (
      NEW.task_leader_id, 'petty_cash_leader_review', 'Corrected cash request needs your endorsement',
      COALESCE(actor_name_value, 'A contributor') || ' corrected and resubmitted ₱' ||
        to_char(NEW.requested_amount, 'FM999G999G999G990D00') || ' for ' || NEW.purpose ||
        ' in "' || COALESCE(task_title_value, 'Funded task') || '".',
      NEW.task_id, COALESCE(task_title_value, ''), NEW.requester_id,
      COALESCE(actor_name_value, ''), NEW.id, 'petty_cash_request'
    );
  ELSE
    INSERT INTO public.notifications(user_id, type, title, message, task_id, task_title, actor_id, actor_name, financial_record_id, financial_record_type)
    SELECT approver_id, 'petty_cash_department_approval', 'Corrected cash request needs fiscal authorization',
      COALESCE(actor_name_value, 'A Task Leader') || ' corrected and resubmitted ₱' ||
        to_char(NEW.requested_amount, 'FM999G999G999G990D00') || ' for ' || NEW.purpose ||
        ' in "' || COALESCE(task_title_value, 'Funded task') || '".',
      NEW.task_id, COALESCE(task_title_value, ''), NEW.requester_id,
      COALESCE(actor_name_value, ''), NEW.id, 'petty_cash_request'
    FROM public.organization_approver_ids(NEW.org_id) approver_id
    WHERE approver_id <> NEW.requester_id;
  END IF;
  RETURN NEW;
END;
$function$;

-- Flow 7: eflow_office_cash.command -> honor published office_petty_cash_flow approvers & eliminate wrong-person Head notifications
CREATE OR REPLACE FUNCTION eflow_office_cash.command(p_office uuid, p_key uuid, p_action text, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  p public.profiles;
  f eflow_office_cash.funds;
  r eflow_office_cash.requests;
  old eflow_office_cash.commands;
  payload jsonb := jsonb_build_object('office', p_office, 'action', p_action, 'data', p_data);
  event_details jsonb := p_data;
  result jsonb;
  amt numeric;
  reserved numeric;
  outstanding numeric;
  total_spent numeric := 0;
  v_returned numeric := 0;
  v_assigned_total numeric := 0;
  v_refund_no text;
  v_refund_date date;
  v_return_ref text;
  v_head_fallback boolean := false;
  v_next_status text;
  v_wf_tok uuid := NULL;
  v_still_in_progress boolean := false;
  receipt jsonb;
  approved_rec record;
  matched_rcpt jsonb;
  reference text;
  day date;
  path text;
BEGIN
  p := eflow_office_cash.actor(p_office);
  IF p_key IS NULL OR p_data IS NULL THEN
    RAISE EXCEPTION 'Command key and details required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p.id::text || p_key::text, 0));
  SELECT * INTO old FROM eflow_office_cash.commands WHERE actor = p.id AND key = p_key;
  IF FOUND THEN
    IF old.payload <> payload THEN
      RAISE EXCEPTION 'Retry must use the same details' USING ERRCODE = '22023';
    END IF;
    RETURN old.result;
  END IF;

  PERFORM eflow_office_cash.ensure_fund(p_office);
  SELECT * INTO f FROM eflow_office_cash.funds WHERE office = p_office FOR UPDATE;

  reference := btrim(COALESCE(p_data->>'reference', ''));
  IF length(reference) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Enter a purpose, decision reason or transaction reference' USING ERRCODE = '22023';
  END IF;

  day := COALESCE(NULLIF(p_data->>'date', '')::date, (now() AT TIME ZONE 'Asia/Manila')::date);
  IF day > (now() AT TIME ZONE 'Asia/Manila')::date THEN
    RAISE EXCEPTION 'Transaction date cannot be in the future' USING ERRCODE = '22023';
  END IF;

  SELECT
    COALESCE(sum(amount) FILTER (WHERE status IN ('pending', 'approved')), 0),
    COALESCE(sum(amount) FILTER (WHERE status IN ('released', 'receipt_review', 'receipt_approved')), 0)
  INTO reserved, outstanding
  FROM eflow_office_cash.requests
  WHERE office = p_office;

  IF p_action = 'replenish' THEN
    IF p.role <> 'accounting_staff' THEN
      RAISE EXCEPTION 'Only the Accounting Officer can replenish petty cash' USING ERRCODE = '42501';
    END IF;
    amt := (p_data->>'amount')::numeric;
    IF amt IS NULL OR amt <= 0 OR amt <> round(amt, 2) OR amt > 30000 - f.cash - outstanding THEN
      RAISE EXCEPTION 'Replenishment exceeds the available imprest capacity (outstanding advances cannot be replenished)' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM eflow_office_cash.events e
      WHERE e.office = p_office AND e.action = 'replenish' AND e.reference = reference
    ) THEN
      RAISE EXCEPTION 'This replenishment reference has already been recorded' USING ERRCODE = '22023';
    END IF;
    UPDATE eflow_office_cash.funds SET cash = cash + amt WHERE office = p_office;

  ELSIF p_action = 'request' THEN
    amt := (p_data->>'amount')::numeric;
    IF amt IS NULL OR amt <= 0 OR amt <> round(amt, 2) OR amt > f.cash - reserved THEN
      RAISE EXCEPTION 'Insufficient office petty cash. Available: %', f.cash - reserved USING ERRCODE = '22023';
    END IF;

    -- Allow request if ANY independent approver is available via published office_petty_cash_flow OR an independent appointed Head exists
    IF NOT EXISTS (
      SELECT 1 FROM public.wf_resolve_published_first_assignees(
        'office_petty_cash_flow', 'office_petty_cash', p_key::text, p_office, NULL, p.id,
        jsonb_build_object('amount', amt, 'request_id', p_key, 'purpose', reference)
      )
    ) AND NOT EXISTS (
      SELECT 1 FROM public.profiles reviewer
      WHERE reviewer.org_id = p_office
        AND reviewer.is_active
        AND reviewer.id <> p.id
        AND public.phase2_is_office_head(reviewer.id, p_office)
    ) THEN
      RAISE EXCEPTION 'An independent approver is required to review your petty cash request' USING ERRCODE = '42501';
    END IF;

    INSERT INTO eflow_office_cash.requests(id, office, requester, purpose, amount)
    VALUES (p_key, p_office, p.id, reference, amt)
    RETURNING * INTO r;

    -- Only emit legacy Head notification when no live office_petty_cash_flow instance was started
    IF NOT public.wf_has_active_instance('office_petty_cash', r.id::text) THEN
      INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
      SELECT o.head_user_id,
             'petty_cash_department_approval',
             'Office petty cash request needs approval',
             format('%s requested ₱%s from Office Petty Cash for "%s".', COALESCE(p.full_name, 'Staff'), to_char(amt, 'FM999,999,990.00'), r.purpose),
             p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
      FROM public.organizations o
      JOIN public.profiles h ON h.id = o.head_user_id
      WHERE o.id = p_office AND o.is_active AND h.is_active AND h.id IS DISTINCT FROM p.id;
    END IF;

  ELSE
    SELECT * INTO r
    FROM eflow_office_cash.requests
    WHERE id = (p_data->>'request')::uuid AND office = p_office
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Petty cash request not found' USING ERRCODE = 'P0002';
    END IF;
    amt := r.amount;

    IF p_action IN ('approve', 'reject', 'endorse', 'return_receipts') THEN
      IF p_action IN ('approve', 'reject') THEN
        v_wf_tok := public.wf_current_entity_token('office_petty_cash', r.id::text, p.id);
        IF (v_wf_tok IS NULL AND NOT public.phase2_is_office_head(p.id, p_office)) OR p.id = r.requester THEN
          RAISE EXCEPTION 'Independent configured approver review required' USING ERRCODE = '42501';
        END IF;
      ELSIF NOT public.phase2_is_office_head(p.id, p_office) OR p.id = r.requester THEN
        RAISE EXCEPTION 'Independent appointed Head review required' USING ERRCODE = '42501';
      END IF;

      IF p_action IN ('approve', 'reject') AND r.status <> 'pending' THEN
        RAISE EXCEPTION 'Request is no longer pending' USING ERRCODE = '22023';
      END IF;
      IF p_action IN ('endorse', 'return_receipts') AND r.status <> 'receipt_review' THEN
        RAISE EXCEPTION 'Receipts are not awaiting review' USING ERRCODE = '22023';
      END IF;

      IF p_action = 'return_receipts' THEN
        UPDATE eflow_office_cash.requests
        SET status = 'released',
            cash_return_version = NULL,
            cash_return_received_by = NULL,
            cash_return_received_at = NULL,
            cash_return_receive_reference = NULL,
            cash_return_approved_by = NULL,
            cash_return_approved_at = NULL,
            cash_return_approval_note = NULL
        WHERE id = r.id;

        IF r.requester IS DISTINCT FROM p.id THEN
          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
          VALUES (
            r.requester, 'petty_cash_liquidation_changes', 'Office petty cash receipts need changes',
            format('%s returned receipts for "%s": %s', COALESCE(p.full_name, 'Office Head'), r.purpose, reference),
            p_office, p.id, COALESCE(p.full_name, ''), reference, r.id, 'office_petty_cash'
          );
        END IF;
      ELSE
        UPDATE eflow_office_cash.requests
        SET status = CASE p_action
          WHEN 'approve' THEN 'approved'
          WHEN 'reject' THEN 'rejected'
          ELSE 'receipt_approved'
        END
        WHERE id = r.id;

        -- Check if trg_wf_office_petty_cash_decision_sync held the request at 'pending' for a Stage 2 approver
        SELECT (status = 'pending') INTO v_still_in_progress
        FROM eflow_office_cash.requests WHERE id = r.id;

        IF p_action = 'approve' AND NOT COALESCE(v_still_in_progress, false) THEN
          IF r.requester IS DISTINCT FROM p.id THEN
            INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
            VALUES (
              r.requester, 'petty_cash_decision', 'Office petty cash approved',
              format('%s approved your ₱%s Office Petty Cash request for "%s". Waiting for Accounting release.', COALESCE(p.full_name, 'Approver'), to_char(r.amount, 'FM999,999,990.00'), r.purpose),
              p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
            );
          END IF;

          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
          SELECT acc.id,
                 'petty_cash_release_ready',
                 'Office petty cash approved — ready to release',
                 format('%s approved ₱%s for "%s". Open Office Petty Cash to release cash.', COALESCE(p.full_name, 'Approver'), to_char(r.amount, 'FM999,999,990.00'), r.purpose),
                 p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
          FROM public.profiles acc
          WHERE acc.org_id = p_office AND acc.is_active AND acc.role::text = 'accounting_staff' AND acc.id IS DISTINCT FROM p.id;

        ELSIF p_action = 'reject' THEN
          IF r.requester IS DISTINCT FROM p.id THEN
            INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, reason, financial_record_id, financial_record_type)
            VALUES (
              r.requester, 'petty_cash_decision', 'Office petty cash declined',
              format('%s declined your ₱%s Office Petty Cash request for "%s": %s', COALESCE(p.full_name, 'Approver'), to_char(r.amount, 'FM999,999,990.00'), r.purpose, reference),
              p_office, p.id, COALESCE(p.full_name, ''), reference, r.id, 'office_petty_cash'
            );
          END IF;

        ELSIF p_action = 'endorse' THEN
          INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
          SELECT acc.id,
                 'petty_cash_liquidation_accounting_review',
                 'Office petty cash receipts endorsed — ready to settle',
                 format('%s endorsed receipts for "%s"%s. Open Office Petty Cash to verify and settle.',
                   COALESCE(p.full_name, 'Office Head'),
                   r.purpose,
                   CASE WHEN COALESCE(r.returned_amount, 0) > 0
                     THEN format(' (includes ₱%s unused cash return)', to_char(r.returned_amount, 'FM999,999,990.00'))
                     ELSE ''
                   END
                 ),
                 p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
          FROM public.profiles acc
          WHERE acc.org_id = p_office AND acc.is_active AND acc.role::text = 'accounting_staff'
            AND acc.id IS DISTINCT FROM r.requester AND acc.id IS DISTINCT FROM p.id;
        END IF;
      END IF;

    ELSIF p_action = 'cancel' THEN
      IF p.id <> r.requester OR r.status NOT IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'Only the requester can cancel unreleased cash' USING ERRCODE = '42501';
      END IF;
      UPDATE eflow_office_cash.requests SET status = 'cancelled' WHERE id = r.id;

    ELSIF p_action = 'release' THEN
      IF p.role <> 'accounting_staff' THEN
        RAISE EXCEPTION 'Accounting Officer release required' USING ERRCODE = '42501';
      END IF;
      IF r.status <> 'approved' OR f.cash < r.amount THEN
        RAISE EXCEPTION 'Only approved, funded requests can be released' USING ERRCODE = '22023';
      END IF;
      UPDATE eflow_office_cash.funds SET cash = cash - r.amount WHERE office = p_office;
      UPDATE eflow_office_cash.requests
      SET status = 'released',
          released_at = now(),
          liquidation_due_at = now() + interval '15 days'
      WHERE id = r.id;

      IF r.requester IS DISTINCT FROM p.id THEN
        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        VALUES (
          r.requester, 'petty_cash_released', 'Office petty cash released',
          format('%s released ₱%s for "%s". Assign to work or return unused cash within 15 days.', COALESCE(p.full_name, 'Accounting'), to_char(r.amount, 'FM999,999,990.00'), r.purpose),
          p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
        );
      END IF;

    ELSIF p_action = 'receipts' THEN
      IF p.id <> r.requester OR r.status <> 'released' THEN
        RAISE EXCEPTION 'Only the recipient can submit receipts or return unused cash for released petty cash' USING ERRCODE = '42501';
      END IF;
      IF jsonb_typeof(p_data->'receipts') IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_data->'receipts') NOT BETWEEN 0 AND 30
      THEN
        RAISE EXCEPTION 'Add up to 30 receipts, or return the entire unspent advance' USING ERRCODE = '22023';
      END IF;

      SELECT COALESCE(SUM(a.amount), 0)::numeric(14,2)
      INTO v_assigned_total
      FROM public.work_cash_assignments a
      WHERE a.source_kind = 'office_petty_cash'
        AND a.office_cash_request_id = r.id
        AND a.status = 'active';

      IF jsonb_array_length(p_data->'receipts') > 0 AND v_assigned_total <= 0 THEN
        RAISE EXCEPTION 'This office petty cash was not assigned to any task or subtask. Return the unused cash instead.'
          USING ERRCODE = '42501';
      END IF;

      FOR approved_rec IN
        SELECT ar.*
        FROM public.work_cash_assignments a
        JOIN public.work_cash_assignment_receipts ar ON ar.assignment_id = a.id
        WHERE a.source_kind = 'office_petty_cash'
          AND a.office_cash_request_id = r.id
          AND a.status IN ('active', 'settled')
          AND a.receipt_review_status = 'approved'
          AND ar.deleted_at IS NULL
      LOOP
        SELECT value INTO matched_rcpt
        FROM jsonb_array_elements(p_data->'receipts')
        WHERE value->>'path' = approved_rec.file_path
        LIMIT 1;

        IF matched_rcpt IS NULL THEN
          RAISE EXCEPTION 'Approved receipt "%" (₱%) cannot be removed or replaced.',
            approved_rec.vendor, to_char(approved_rec.amount, 'FM999,999,990.00')
            USING ERRCODE = '42501';
        END IF;

        IF btrim(COALESCE(matched_rcpt->>'vendor', '')) IS DISTINCT FROM btrim(approved_rec.vendor)
           OR COALESCE(NULLIF(btrim(matched_rcpt->>'number'), ''), '') IS DISTINCT FROM COALESCE(NULLIF(btrim(approved_rec.receipt_number), ''), '')
           OR (matched_rcpt->>'date')::date IS DISTINCT FROM approved_rec.receipt_date
           OR round(COALESCE((matched_rcpt->>'amount')::numeric, -1), 2) IS DISTINCT FROM round(approved_rec.amount, 2)
        THEN
          RAISE EXCEPTION 'Approved receipt "%" (₱%) has already been verified by Accounting and cannot be modified.',
            approved_rec.vendor, to_char(approved_rec.amount, 'FM999,999,990.00')
            USING ERRCODE = '42501';
        END IF;
      END LOOP;

      FOR receipt IN SELECT * FROM jsonb_array_elements(p_data->'receipts') LOOP
        amt := (receipt->>'amount')::numeric;
        path := receipt->>'path';
        IF amt IS NULL OR amt <= 0 OR amt > 5000 OR amt <> round(amt, 2) THEN
          RAISE EXCEPTION 'Each receipt must be greater than zero and at most ₱5,000.00' USING ERRCODE = '22023';
        END IF;
        IF length(btrim(COALESCE(receipt->>'number', ''))) NOT BETWEEN 1 AND 100
          OR length(btrim(COALESCE(receipt->>'vendor', ''))) NOT BETWEEN 1 AND 200
          OR NULLIF(receipt->>'date', '')::date IS NULL
          OR (receipt->>'date')::date > day
        THEN
          RAISE EXCEPTION 'Enter receipt vendor, number and valid date' USING ERRCODE = '22023';
        END IF;
        IF length(btrim(COALESCE(receipt->>'description', ''))) > 300 THEN
          RAISE EXCEPTION 'Receipt description must be 300 characters or less' USING ERRCODE = '22023';
        END IF;
        IF path IS NULL
          OR split_part(path, '/', 1) <> r.id::text
          OR NOT EXISTS (
            SELECT 1 FROM storage.objects o
            WHERE o.bucket_id = 'office-petty-receipts'
              AND o.name = path
              AND (
                o.owner_id = p.id::text
                OR EXISTS (
                  SELECT 1
                  FROM public.work_cash_assignment_receipts ar
                  JOIN public.work_cash_assignments a ON a.id = ar.assignment_id
                  WHERE a.source_kind = 'office_petty_cash'
                    AND a.office_cash_request_id = r.id
                    AND ar.deleted_at IS NULL
                    AND ar.file_path = o.name
                    AND o.owner_id = ar.uploaded_by::text
                )
              )
          )
        THEN
          RAISE EXCEPTION 'Upload a receipt file for this request' USING ERRCODE = '22023';
        END IF;
        IF EXISTS (
          SELECT 1
          FROM eflow_office_cash.requests other
          CROSS JOIN LATERAL jsonb_array_elements(other.receipts) item
          WHERE other.office = p_office
            AND other.id <> r.id
            AND item->>'vendor' = receipt->>'vendor'
            AND item->>'number' = receipt->>'number'
            AND item->>'date' = receipt->>'date'
        ) THEN
          RAISE EXCEPTION 'This receipt is already recorded against another petty cash request' USING ERRCODE = '22023';
        END IF;
        total_spent := total_spent + amt;
      END LOOP;

      IF (SELECT count(DISTINCT value->>'path') FROM jsonb_array_elements(p_data->'receipts')) <> jsonb_array_length(p_data->'receipts')
        OR (SELECT count(DISTINCT (value->>'vendor', value->>'number', value->>'date')) FROM jsonb_array_elements(p_data->'receipts')) <> jsonb_array_length(p_data->'receipts')
      THEN
        RAISE EXCEPTION 'Duplicate receipt' USING ERRCODE = '22023';
      END IF;

      IF total_spent > r.amount THEN
        RAISE EXCEPTION 'Receipt total exceeds released petty cash' USING ERRCODE = '22023';
      END IF;

      IF total_spent > v_assigned_total THEN
        RAISE EXCEPTION 'Total receipts (₱%) cannot exceed the ₱% explicitly assigned to tasks/subtasks. Return the unassigned balance as unused cash.',
          to_char(total_spent, 'FM999,999,990.00'),
          to_char(v_assigned_total, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      END IF;

      v_returned := round(r.amount - total_spent, 2);
      IF v_returned > 0 THEN
        v_refund_no := NULLIF(btrim(COALESCE(p_data->>'refundReceiptNumber', '')), '');
        IF v_refund_no IS NOT NULL AND length(v_refund_no) > 100 THEN
          RAISE EXCEPTION 'Refund receipt number must be 100 characters or less' USING ERRCODE = '22023';
        END IF;
        v_refund_date := COALESCE(NULLIF(btrim(COALESCE(p_data->>'refundDate', '')), '')::date, day);
        IF v_refund_date > day THEN
          RAISE EXCEPTION 'Enter a valid cash return date on or before the transaction date' USING ERRCODE = '22023';
        END IF;
      ELSE
        v_refund_no := NULL;
        v_refund_date := NULL;
      END IF;

      v_next_status := CASE WHEN total_spent <= 0 THEN 'receipt_approved' ELSE 'receipt_review' END;

      UPDATE eflow_office_cash.requests
      SET receipts = p_data->'receipts',
          spent = total_spent,
          returned_amount = v_returned,
          refund_receipt_number = v_refund_no,
          refund_date = v_refund_date,
          liquidation_note = reference,
          receipt_version = COALESCE(receipt_version, 0) + 1,
          cash_return_version = NULL,
          cash_return_received_by = NULL,
          cash_return_received_at = NULL,
          cash_return_receive_reference = NULL,
          cash_return_approved_by = NULL,
          cash_return_approved_at = NULL,
          cash_return_approval_note = NULL,
          status = v_next_status
      WHERE id = r.id;

      IF total_spent <= 0 THEN
        INSERT INTO public.audit_events(
          actor_id, actor_name, entity_type, entity_id, action, reason, org_id, target_label, change_summary, after_data
        ) VALUES (
          p.id, COALESCE(p.full_name, 'Staff'), 'office_petty_cash', r.id::text,
          'office_petty_cash.unused_return_submitted', reference, p_office, r.purpose,
          format('Submitted full unused Office Petty Cash return of ₱%s for "%s"', to_char(v_returned, 'FM999,999,990.00'), r.purpose),
          jsonb_build_object('requestId', r.id, 'returnedAmount', v_returned, 'refundReceiptNumber', v_refund_no, 'refundDate', v_refund_date)
        );

        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        SELECT acc.id,
               'petty_cash_liquidation_accounting_review',
               'Unused office petty cash return ready to confirm',
               format('%s is returning ₱%s unused Office Petty Cash for "%s". Open Office Petty Cash to confirm receipt & settle.',
                 COALESCE(p.full_name, 'Staff'), to_char(v_returned, 'FM999,999,990.00'), r.purpose
               ),
               p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
        FROM public.profiles acc
        WHERE acc.org_id = p_office AND acc.is_active AND acc.role::text = 'accounting_staff' AND acc.id IS DISTINCT FROM p.id;
      ELSE
        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        SELECT o.head_user_id,
               'petty_cash_liquidation_department_review',
               'Office petty cash receipts ready for endorsement',
               format('%s submitted ₱%s in receipts for "%s"%s.',
                 COALESCE(p.full_name, 'Staff'),
                 to_char(total_spent, 'FM999,999,990.00'),
                 r.purpose,
                 CASE WHEN v_returned > 0 THEN format(' (returning ₱%s unused)', to_char(v_returned, 'FM999,999,990.00')) ELSE '' END
               ),
               p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
        FROM public.organizations o
        JOIN public.profiles h ON h.id = o.head_user_id
        WHERE o.id = p_office AND o.is_active AND h.is_active AND h.id IS DISTINCT FROM p.id;
      END IF;

      event_details := p_data || jsonb_build_object(
        'spent', total_spent, 'returnedAmount', v_returned, 'refundReceiptNumber', v_refund_no, 'refundDate', v_refund_date
      );
      amt := CASE WHEN total_spent <= 0 THEN v_returned ELSE total_spent END;

    ELSIF p_action = 'settle' THEN
      PERFORM 1 FROM public.organizations WHERE id = p_office FOR SHARE;
      PERFORM 1 FROM public.profiles WHERE org_id = p_office ORDER BY id FOR SHARE;

      IF r.status <> 'receipt_approved' THEN
        RAISE EXCEPTION 'Independent receipt endorsement or unused return submission is required before settlement' USING ERRCODE = '22023';
      END IF;
      IF NOT eflow_office_cash.is_independent_settler(r, p.id) THEN
        IF eflow_office_cash.head_can_fallback_settle(r, p.id) THEN
          v_head_fallback := true;
        ELSE
          RAISE EXCEPTION 'A separate Accounting Officer must settle this request' USING ERRCODE = '42501';
        END IF;
      END IF;

      IF COALESCE(r.returned_amount, 0) > 0 THEN
        v_return_ref := COALESCE(
          NULLIF(btrim(p_data->>'returnReference'), ''),
          NULLIF(btrim(r.cash_return_receive_reference), ''),
          NULLIF(btrim(reference), '')
        );
        IF v_return_ref IS NULL THEN
          RAISE EXCEPTION 'Enter the cash return receiving reference (OR / acknowledgment #) before settling.' USING ERRCODE = '22023';
        END IF;
        IF length(v_return_ref) > 1000 THEN
          RAISE EXCEPTION 'Cash return receiving reference must be 1,000 characters or less.' USING ERRCODE = '22023';
        END IF;

        UPDATE eflow_office_cash.requests
        SET cash_return_version = r.receipt_version,
            cash_return_received_by = COALESCE(cash_return_received_by, p.id),
            cash_return_received_at = COALESCE(cash_return_received_at, now()),
            cash_return_receive_reference = v_return_ref,
            cash_return_approved_by = COALESCE(cash_return_approved_by, p.id),
            cash_return_approved_at = COALESCE(cash_return_approved_at, now()),
            cash_return_approval_note = COALESCE(cash_return_approval_note, 'Verified during one-step Accounting settlement'),
            refund_receipt_number = COALESCE(NULLIF(btrim(refund_receipt_number), ''), v_return_ref)
        WHERE id = r.id
        RETURNING * INTO r;
      END IF;

      UPDATE eflow_office_cash.funds SET cash = cash + (r.amount - r.spent) WHERE office = p_office;
      UPDATE eflow_office_cash.requests SET status = 'settled' WHERE id = r.id;

      UPDATE public.work_cash_assignments
      SET receipt_review_status = 'approved',
          accounting_decided_by = COALESCE(accounting_decided_by, p.id),
          accounting_decided_at = COALESCE(accounting_decided_at, now()),
          updated_at = now()
      WHERE source_kind = 'office_petty_cash'
        AND office_cash_request_id = r.id
        AND status = 'active';

      INSERT INTO public.audit_events(
        actor_id, actor_name, entity_type, entity_id, action, reason, org_id, target_label, change_summary, after_data
      ) VALUES (
        p.id, COALESCE(p.full_name, 'Accounting Officer'), 'office_petty_cash', r.id::text,
        CASE WHEN COALESCE(r.returned_amount, 0) > 0 THEN 'office_petty_cash.return_verified_and_settled' ELSE 'office_petty_cash.settled' END,
        COALESCE(v_return_ref, reference), p_office, r.purpose,
        CASE
          WHEN COALESCE(r.returned_amount, 0) > 0 AND COALESCE(r.spent, 0) <= 0 THEN
            format('Confirmed physical return of ₱%s unused Office Petty Cash for "%s" (Ref: %s) and credited fund', to_char(r.returned_amount, 'FM999,999,990.00'), r.purpose, COALESCE(v_return_ref, reference))
          WHEN COALESCE(r.returned_amount, 0) > 0 THEN
            format('Verified ₱%s receipts and ₱%s returned Office Petty Cash for "%s" (Ref: %s)', to_char(r.spent, 'FM999,999,990.00'), to_char(r.returned_amount, 'FM999,999,990.00'), r.purpose, COALESCE(v_return_ref, reference))
          ELSE
            format('Verified and settled ₱%s Office Petty Cash receipts for "%s"', to_char(r.spent, 'FM999,999,990.00'), r.purpose)
        END,
        jsonb_build_object('requestId', r.id, 'spent', r.spent, 'returnedAmount', r.returned_amount, 'receivingReference', v_return_ref, 'headFallback', v_head_fallback)
      );

      IF r.requester IS DISTINCT FROM p.id THEN
        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        VALUES (
          r.requester, 'petty_cash_liquidation_decision',
          CASE WHEN COALESCE(r.spent, 0) <= 0 THEN 'Office petty cash return confirmed' ELSE 'Office petty cash settled' END,
          CASE
            WHEN COALESCE(r.spent, 0) <= 0 THEN
              format('%s confirmed receipt of ₱%s unused Office Petty Cash for "%s" (Ref: %s).', COALESCE(p.full_name, 'Accounting'), to_char(r.returned_amount, 'FM999,999,990.00'), r.purpose, COALESCE(v_return_ref, reference))
            WHEN COALESCE(r.returned_amount, 0) > 0 THEN
              format('%s verified ₱%s in receipts and ₱%s returned cash for "%s" (Ref: %s).', COALESCE(p.full_name, 'Accounting'), to_char(r.spent, 'FM999,999,990.00'), to_char(r.returned_amount, 'FM999,999,990.00'), r.purpose, COALESCE(v_return_ref, reference))
            ELSE
              format('%s verified and settled your Office Petty Cash receipts for "%s".', COALESCE(p.full_name, 'Accounting'), r.purpose)
          END,
          p_office, p.id, COALESCE(p.full_name, ''), r.id, 'office_petty_cash'
        );
      END IF;

      event_details := p_data || jsonb_build_object(
        'spent', r.spent, 'returnedAmount', r.returned_amount, 'refundReceiptNumber', r.refund_receipt_number,
        'receivingReference', v_return_ref, 'headFallback', v_head_fallback
      );
      amt := CASE WHEN COALESCE(r.spent, 0) <= 0 THEN r.returned_amount ELSE r.spent END;

    ELSE
      RAISE EXCEPTION 'Unknown petty cash action' USING ERRCODE = '22023';
    END IF;

    UPDATE eflow_office_cash.requests SET updated_at = clock_timestamp() WHERE id = r.id;
  END IF;

  INSERT INTO eflow_office_cash.events(office, request, actor, action, amount, reference, occurred_on, details)
  VALUES (p_office, r.id, p.id, p_action, amt, reference, day, event_details);

  result := jsonb_build_object('request', r.id, 'saved', true);
  INSERT INTO eflow_office_cash.commands VALUES (p.id, p_key, payload, result);
  RETURN result;
END;
$function$;
