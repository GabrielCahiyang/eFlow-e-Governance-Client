-- ============================================================================
-- Wave 1 / Migration 3: First-Class Dynamic Roles, Workflow-Token RLS &
-- Workflow-Aware Read RPCs (Zero Blind Approvals, Zero base_role Prisons)
-- ============================================================================

-- 1. First-class permission-driven finance/accounting helpers (no hardcoded base_role lockouts!)
CREATE OR REPLACE FUNCTION public.is_department_accounting_staff(target_org uuid, caller_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT target_org IS NOT NULL
    AND caller_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.profiles profile
      WHERE profile.id = caller_id
        AND profile.org_id = target_org
        AND profile.is_active IS TRUE
        AND profile.role NOT IN ('admin', 'super_admin', 'viewer')
        AND (
          profile.role = 'accounting_staff'
          OR public.has_permission(caller_id, 'accounting.release_cash')
          OR public.has_permission(caller_id, 'accounting.settle_liquidation')
          OR public.has_permission(caller_id, 'accounting.post_journal')
          OR public.has_permission(caller_id, 'navigation.accounting_overview')
        )
    );
$$;

CREATE OR REPLACE FUNCTION public.can_certify_project_funding(p_office uuid, p_actor uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT p_office IS NOT NULL
    AND p_actor IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.profiles p
      JOIN public.organizations o ON o.id = p.org_id
      WHERE p.id = p_actor
        AND p.is_active IS TRUE
        AND p.org_id = p_office
        AND o.is_active IS TRUE
        AND p.role NOT IN ('admin', 'super_admin', 'viewer')
        AND (
          public.has_permission(p_actor, 'accounting.release_cash')
          OR public.has_permission(p_actor, 'accounting.settle_liquidation')
          OR public.has_permission(p_actor, 'accounting.post_journal')
          OR public.has_permission(p_actor, 'navigation.accounting_overview')
          OR (p.role::text = 'accounting_staff' AND public.has_permission(p_actor, 'navigation.department_budgets'))
        )
    );
$$;

CREATE OR REPLACE FUNCTION eflow_office_cash.is_independent_settler(r eflow_office_cash.requests, actor uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT actor IS DISTINCT FROM r.requester
    AND actor IS DISTINCT FROM (
      SELECT e.actor FROM eflow_office_cash.events e
      WHERE e.request = r.id AND e.action = 'endorse'
      ORDER BY e.id DESC LIMIT 1
    )
    AND public.is_department_accounting_staff(r.office, actor)
    AND public.has_permission(actor, 'accounting.settle_liquidation');
$$;

-- 2. Extend petty_cash_requests RLS so workflow token holders & budget-permitted dynamic roles can inspect full details
ALTER POLICY petty_cash_requests_read ON public.petty_cash_requests
  USING (
    requester_id = (SELECT auth.uid())
    OR cash_recipient_id = (SELECT auth.uid())
    OR task_leader_id = (SELECT auth.uid())
    OR public.can_manage_department_accounting(org_id, (SELECT auth.uid()))
    OR public.wf_current_entity_token('petty_cash_request', id::text, (SELECT auth.uid())) IS NOT NULL
    OR (
      public.has_permission((SELECT auth.uid()), 'navigation.department_budgets')
      AND EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = (SELECT auth.uid())
          AND p.is_active IS TRUE
          AND p.org_id = petty_cash_requests.org_id
      )
    )
  );

-- 3. Extend public.can_see_project so ANY workflow token holder or finance certifier can inspect draft/published projects
CREATE OR REPLACE FUNCTION public.can_see_project(target_project uuid, caller_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_proj record;
  v_caller record;
  v_eligible boolean;
  v_open boolean;
  v_is_proj_member boolean;
  v_can_access_org boolean;
  v_phase6_access boolean;
  v_allowed boolean;
  v_joined_head boolean;
  v_has_wf_token boolean := false;
BEGIN
  IF target_project IS NULL OR caller_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT p.id, p.org_id, p.owner_id, p.created_by, p.project_lead_id, p.status,
         p.publication_state, p.source_collaboration_draft_id
    INTO v_proj
  FROM public.projects p
  WHERE p.id = target_project;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT pr.id, pr.role::text AS role, pr.is_active, pr.org_id,
         o.path::text AS org_path, o.is_active AS org_is_active,
         o.head_user_id AS org_head_user_id, u.email_confirmed_at
    INTO v_caller
  FROM public.profiles pr
  LEFT JOIN public.organizations o ON o.id = pr.org_id
  LEFT JOIN auth.users u ON u.id = pr.id
  WHERE pr.id = caller_id;
  IF NOT FOUND OR NOT v_caller.is_active OR v_caller.role IS NULL OR v_caller.role = 'admin' THEN
    RETURN false;
  END IF;

  -- Any active Approval Flow assignee for this project (opening, closeout, or funding) can inspect it!
  v_has_wf_token := (
    public.wf_current_entity_token('project_opening', v_proj.id::text, caller_id) IS NOT NULL
    OR public.wf_current_entity_token('project_closeout', v_proj.id::text, caller_id) IS NOT NULL
    OR EXISTS (
      SELECT 1
      FROM eflow_project.funding_requests fr
      WHERE fr.project_id = v_proj.id
        AND public.wf_current_entity_token('project_funding', fr.id::text, caller_id) IS NOT NULL
    )
  );

  IF v_has_wf_token THEN
    RETURN true;
  END IF;

  IF v_proj.publication_state = 'draft' THEN
    IF caller_id = auth.uid() AND v_proj.status = 'planning' AND (
      (v_caller.role = 'head' AND v_caller.org_id = v_proj.org_id
       AND COALESCE(v_caller.org_is_active, false) AND v_caller.org_head_user_id = caller_id)
      OR ((v_proj.project_lead_id = caller_id OR v_proj.created_by = caller_id) AND v_caller.org_id = v_proj.org_id
          AND v_caller.role NOT IN ('admin', 'super_admin', 'viewer'))
      OR (public.can_certify_project_funding(v_proj.org_id, caller_id)
          AND EXISTS (
            SELECT 1
            FROM eflow_project.funding_requests fr
            WHERE fr.project_id = v_proj.id
              AND fr.status IN ('pending', 'pending_accounting', 'authorized', 'approved')
          ))
    ) THEN
      RETURN true;
    END IF;
    RETURN false;
  END IF;

  IF v_proj.publication_state IS DISTINCT FROM 'published' THEN
    RETURN false;
  END IF;

  v_eligible := (v_caller.role IN ('head', 'member', 'accounting_staff') AND v_caller.email_confirmed_at IS NOT NULL);
  v_open := (v_proj.status NOT IN ('completed', 'archived') AND v_proj.source_collaboration_draft_id IS NULL);

  IF v_eligible AND EXISTS (
    SELECT 1 FROM public.project_access_grants g
    WHERE g.project_id = v_proj.id
      AND g.recipient = caller_id
      AND g.revoked_at IS NULL
      AND g.redeemed_at IS NOT NULL
      AND (g.access_end IS NULL OR g.access_end > now())
      AND ((g.engagement = 'Permanent' AND NOT g.until_close) OR v_open)
      AND NOT EXISTS (
        SELECT 1 FROM eflow_r9.removed r
        WHERE r.project_id = v_proj.id
          AND r.user_id = caller_id
          AND r.scope = COALESCE(g.office_id, '00000000-0000-0000-0000-000000000000'::uuid)
      )
  ) THEN
    RETURN true;
  END IF;

  v_allowed := NOT EXISTS (
    SELECT 1 FROM eflow_r9.removed r
    WHERE r.project_id = v_proj.id
      AND r.user_id = caller_id
      AND (r.scope = COALESCE(v_caller.org_id, '00000000-0000-0000-0000-000000000000'::uuid) OR v_caller.org_id IS NULL)
  ) AND NOT EXISTS (
    SELECT 1 FROM public.project_office_members m
    JOIN public.project_offices o ON o.id = m.project_office_id
    WHERE o.project_id = v_proj.id
      AND m.user_id = caller_id
      AND (v_caller.org_id IS NULL OR o.office_id = v_caller.org_id)
      AND (m.access_ended_at IS NOT NULL
        OR m.access_end <= now()
        OR ((m.engagement <> 'Permanent' OR m.until_close) AND NOT v_open))
  );

  v_joined_head := (
    v_caller.role = 'head'
    AND COALESCE(v_caller.org_is_active, false)
    AND v_caller.org_head_user_id = caller_id
    AND EXISTS (
      SELECT 1 FROM public.project_offices o
      WHERE o.project_id = v_proj.id
        AND o.office_id = v_caller.org_id
        AND o.invitation_status = 'joined'
        AND o.relationship_type IN ('lead', 'collaborating')
    )
  );

  IF NOT (v_allowed OR v_joined_head) THEN
    RETURN false;
  END IF;

  IF v_eligible AND EXISTS (
    SELECT 1 FROM public.project_guest_members m
    JOIN public.project_offices o ON o.project_id = m.project_id AND o.office_id = m.office_id
    WHERE m.project_id = v_proj.id
      AND m.user_id = caller_id
      AND m.ended_at IS NULL
      AND (m.access_end IS NULL OR m.access_end > now())
      AND (m.engagement = 'Permanent' OR v_proj.status NOT IN ('completed', 'archived'))
      AND o.invitation_status = 'joined'
      AND o.relationship_type IN ('lead', 'collaborating')
  ) THEN
    RETURN true;
  END IF;

  v_is_proj_member := EXISTS (
    SELECT 1 FROM public.project_members pm
    WHERE pm.project_id = v_proj.id AND pm.user_id = caller_id
  );

  v_can_access_org := (v_proj.org_id IS NOT NULL AND (
    (v_caller.role = 'head' AND v_caller.org_path IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.organizations to2
      WHERE to2.id = v_proj.org_id
        AND (to2.path::text = v_caller.org_path OR to2.path::text LIKE v_caller.org_path || '.%')
    ))
    OR EXISTS (
      SELECT 1 FROM public.user_org_scope_grants gr
      JOIN public.organizations go ON go.id = gr.org_id
      JOIN public.organizations to2 ON to2.id = v_proj.org_id
      WHERE gr.user_id = caller_id
        AND (gr.expires_at IS NULL OR gr.expires_at > now())
        AND (to2.path::text = go.path::text OR to2.path::text LIKE go.path::text || '.%')
        AND gr.access_level IN ('read', 'review', 'manage')
    )
  ));

  v_phase6_access := EXISTS (
    SELECT 1 FROM public.project_offices o
    WHERE o.project_id = v_proj.id
      AND o.invitation_status <> 'revoked'
      AND (
        (o.contact_user_id = caller_id AND o.invitation_status IN ('awaiting_head', 'joined'))
        OR (v_caller.role = 'head' AND v_caller.org_id = o.office_id
            AND COALESCE(v_caller.org_is_active, false) AND v_caller.org_head_user_id = caller_id)
        OR (o.invitation_status = 'joined' AND v_caller.org_id = o.office_id
            AND EXISTS (SELECT 1 FROM public.project_office_members m WHERE m.project_office_id = o.id AND m.user_id = caller_id))
      )
  );

  IF EXISTS (SELECT 1 FROM public.project_guest_members gm WHERE gm.project_id = v_proj.id AND gm.user_id = caller_id)
     AND NOT (v_proj.owner_id = caller_id OR v_is_proj_member OR v_can_access_org OR v_phase6_access) THEN
    RETURN false;
  END IF;

  IF v_proj.source_collaboration_draft_id IS NOT NULL THEN
    IF public.can_see_collaboration_project(v_proj.id, caller_id)
       OR public.is_collaboration_participant(v_proj.source_collaboration_draft_id, caller_id) THEN
      RETURN true;
    END IF;
  ELSIF v_proj.owner_id = caller_id
     OR v_proj.created_by = caller_id
     OR v_is_proj_member
     OR v_can_access_org
     OR EXISTS (
       SELECT 1 FROM public.tasks tk
       WHERE tk.linked_project_id = v_proj.id
         AND tk.deleted_at IS NULL
         AND (tk.assigned_to = caller_id
           OR tk.recommendation_lead_id = caller_id
           OR (tk.team_member_ids IS NOT NULL AND caller_id = ANY(tk.team_member_ids)))
     ) THEN
    RETURN true;
  END IF;

  IF v_phase6_access THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.project_office_identities i
    WHERE i.project_id = v_proj.id
      AND i.contact_user_id = caller_id
      AND i.contact_status = 'accepted'
      AND (i.project_office_id IS NULL
        OR EXISTS (SELECT 1 FROM public.project_offices o WHERE o.id = i.project_office_id AND o.invitation_status <> 'revoked'))
  );
END;
$$;

-- 4. Upgrade eflow_budget.get_sections (dynamic permissions + synced monetary policy metadata)
CREATE OR REPLACE FUNCTION eflow_budget.get_sections(p_org_id uuid, p_fiscal_year integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  result jsonb;
  rows jsonb;
  b public.department_fiscal_budgets;
  v_sync_by_name text;
BEGIN
  result := eflow_budget.pre_financial_get_sections(p_org_id, p_fiscal_year);
  SELECT * INTO b FROM public.department_fiscal_budgets WHERE org_id = p_org_id AND fiscal_year = p_fiscal_year;
  IF b.last_workflow_threshold_sync_by IS NOT NULL THEN
    SELECT full_name INTO v_sync_by_name FROM public.profiles WHERE id = b.last_workflow_threshold_sync_by;
  END IF;

  SELECT COALESCE(jsonb_agg(
    section || jsonb_build_object(
      'releaseSchedule', s.release_schedule,
      'journalAccountCode', s.journal_account_code,
      'reservations', eflow_budget.account_reservations(s.id),
      'protectedAmount', (SELECT COALESCE(sum((r->>'amount')::numeric), 0) FROM jsonb_array_elements(eflow_budget.account_reservations(s.id)) r)
    ) ORDER BY sections.position
  ), '[]'::jsonb)
    INTO rows
  FROM jsonb_array_elements(result->'sections') WITH ORDINALITY sections(section, position)
  LEFT JOIN public.office_budget_sections s ON s.id = (section->>'id')::uuid;

  RETURN result || jsonb_build_object(
    'sections', rows,
    'readjustmentBlockedByProjects', eflow_budget.office_has_projects(p_org_id),
    'releaseScheduleAvailable', true,
    'canConfirmReleases', (
      public.is_department_accounting_staff(p_org_id, auth.uid())
      AND public.has_permission(auth.uid(), 'accounting.release_cash')
    ),
    'itemizedCashAvailable', true,
    'canAdjust', public.is_department_budget_head(p_org_id, auth.uid()),
    'budgetStatus', COALESCE(b.status, 'draft'),
    'pettyCashLimit', COALESCE(b.petty_cash_limit, 30000.00),
    'perReceiptLimit', COALESCE(b.per_receipt_limit, 5000.00),
    'allowReceiptLimitOverride', COALESCE(b.allow_receipt_limit_override, false),
    'liquidationDueDays', COALESCE(b.liquidation_due_days, 15),
    'approvalFlowThresholds', CASE
      WHEN b.id IS NULL OR (b.status = 'draft' AND COALESCE(b.approval_flow_thresholds, '{}'::jsonb) = '{}'::jsonb)
        THEN public.wf_published_monetary_thresholds_map()
      ELSE COALESCE(b.approval_flow_thresholds, '{}'::jsonb)
    END,
    'lastWorkflowThresholdSyncAt', b.last_workflow_threshold_sync_at,
    'lastWorkflowThresholdSyncByName', v_sync_by_name,
    'lastWorkflowThresholdSyncSummary', b.last_workflow_threshold_sync_summary,
    'versions', eflow_budget.budget_versions(b.id)
  );
END;
$$;

-- 5. Upgrade eflow_office_cash.snapshot (dynamic Office Budget policy + live workflow tokens + dynamic roles)
CREATE OR REPLACE FUNCTION eflow_office_cash.snapshot(p_office uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  p public.profiles;
  v_policy record;
  balance numeric;
  reserved numeric;
  outstanding numeric;
  manager boolean;
  can_release boolean;
BEGIN
  p := eflow_office_cash.actor(p_office);
  SELECT * INTO v_policy FROM eflow_office_cash.office_policy(p_office);

  can_release := (
    public.is_department_accounting_staff(p_office, p.id)
    AND public.has_permission(p.id, 'accounting.release_cash')
  );
  manager := (
    public.is_department_accounting_staff(p_office, p.id)
    OR public.phase2_is_office_head(p.id, p_office)
    OR public.has_permission(p.id, 'navigation.department_budgets')
  );

  PERFORM eflow_office_cash.ensure_fund(p_office);
  SELECT cash INTO balance FROM eflow_office_cash.funds WHERE office = p_office;
  SELECT
    COALESCE(sum(amount) FILTER (WHERE status IN ('pending', 'approved')), 0),
    COALESCE(sum(amount) FILTER (WHERE status IN ('released', 'receipt_review', 'receipt_approved')), 0)
  INTO reserved, outstanding
  FROM eflow_office_cash.requests
  WHERE office = p_office;

  RETURN jsonb_build_object(
    'ceiling', v_policy.petty_cash_limit,
    'receiptLimit', v_policy.per_receipt_limit,
    'allowReceiptOverride', v_policy.allow_receipt_limit_override,
    'liquidationDueDays', v_policy.liquidation_due_days,
    'budgetStatus', v_policy.status,
    'fiscalYear', v_policy.fiscal_year,
    'canReplenish', can_release,
    'canReleaseAny', can_release,
    'cash', COALESCE(balance, 0),
    'reserved', reserved,
    'available', COALESCE(balance, 0) - reserved,
    'outstanding', outstanding,
    'replenishable', GREATEST(0, v_policy.petty_cash_limit - COALESCE(balance, 0) - outstanding),
    'requests', COALESCE((
      SELECT jsonb_agg(
        to_jsonb(r) || jsonb_build_object(
          'requesterName', pr.full_name,
          'cashReturnReceivedByName', rec.full_name,
          'cashReturnApprovedByName', app.full_name,
          'workflowTokenId', wf.my_token_id,
          'workflowStageLabel', wf.stage_label,
          'workflowRoleLabel', wf.role_label,
          'workflowDueAt', wf.due_at,
          'canApproveWorkflow', (
            r.status = 'pending'
            AND r.requester IS DISTINCT FROM p.id
            AND (
              wf.my_token_id IS NOT NULL
              OR (NOT COALESCE(wf.has_active, false) AND public.phase2_is_office_head(p.id, p_office))
            )
          ),
          'canRelease', (r.status = 'approved' AND can_release),
          'assignedAmount', COALESCE((
            SELECT SUM(a.amount)::numeric(14,2)
            FROM public.work_cash_assignments a
            WHERE a.source_kind = 'office_petty_cash'
              AND a.office_cash_request_id = r.id
              AND a.status = 'active'
          ), 0::numeric(14,2)),
          'assignmentReceipts', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', ar.id, 'assignmentId', a.id, 'taskTitle', t.title, 'subtaskTitle', s.title,
              'vendor', ar.vendor, 'number', COALESCE(ar.receipt_number, ''), 'date', ar.receipt_date::text,
              'amount', ar.amount, 'path', ar.file_path, 'description', ar.description,
              'uploadedByName', COALESCE(up.full_name, ''), 'receiptReviewStatus', a.receipt_review_status,
              'locked', (a.receipt_review_status = 'approved' OR a.status = 'settled'),
              'accountingDecidedByName', COALESCE(dec_p.full_name, '')
            ) ORDER BY ar.created_at ASC)
            FROM public.work_cash_assignments a
            JOIN public.work_cash_assignment_receipts ar ON ar.assignment_id = a.id
            JOIN public.tasks t ON t.id = a.task_id
            LEFT JOIN public.subtasks s ON s.id = a.subtask_id
            LEFT JOIN public.profiles up ON up.id = ar.uploaded_by
            LEFT JOIN public.profiles dec_p ON dec_p.id = a.accounting_decided_by
            WHERE a.source_kind = 'office_petty_cash'
              AND a.office_cash_request_id = r.id
              AND a.status IN ('active', 'settled')
              AND ar.deleted_at IS NULL
          ), '[]'::jsonb),
          'returnClearanceRequired',
            r.status IN ('receipt_review', 'receipt_approved', 'settled')
            AND COALESCE(r.returned_amount, 0) > 0,
          'returnReceived',
            COALESCE(r.returned_amount, 0) > 0
            AND r.cash_return_version IS NOT DISTINCT FROM r.receipt_version
            AND r.cash_return_received_at IS NOT NULL,
          'returnApproved', eflow_office_cash.cash_return_cleared(r),
          'returnHeadFallback',
            r.status IN ('receipt_review', 'receipt_approved')
            AND COALESCE(r.returned_amount, 0) > 0
            AND NOT eflow_office_cash.has_independent_return_receiver(r),
          'canAcknowledgeReturn', false,
          'canApproveReturn', false,
          'canSettle',
            r.status = 'receipt_approved'
            AND eflow_office_cash.is_independent_settler(r, p.id),
          'headCanSettle', eflow_office_cash.head_can_fallback_settle(r, p.id),
          'settlementBlocked',
            r.status = 'receipt_approved'
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles candidate
              WHERE candidate.org_id = r.office
                AND eflow_office_cash.is_independent_settler(r, candidate.id)
            ),
          'headNotified', EXISTS (
            SELECT 1
            FROM eflow_office_cash.settlement_alerts a
            JOIN public.organizations o ON o.id = r.office AND o.head_user_id = a.head_id
            WHERE a.request_id = r.id
          )
        )
        ORDER BY r.created_at DESC
      )
      FROM eflow_office_cash.requests r
      JOIN public.profiles pr ON pr.id = r.requester
      LEFT JOIN public.profiles rec ON rec.id = r.cash_return_received_by
      LEFT JOIN public.profiles app ON app.id = r.cash_return_approved_by
      LEFT JOIN LATERAL (
        SELECT
          public.wf_current_entity_token('office_petty_cash', r.id::text, p.id) AS my_token_id,
          public.wf_has_active_instance('office_petty_cash', r.id::text) AS has_active,
          (
            SELECT n.label
            FROM public.workflow_instances wi
            JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
            JOIN public.workflow_nodes n ON n.id = wt.node_id
            WHERE wi.entity_type = 'office_petty_cash' AND wi.entity_id = r.id::text AND wi.status = 'in_progress'
            ORDER BY wt.entered_at DESC LIMIT 1
          ) AS stage_label,
          (
            SELECT public.wf_role_label(n.target_role_key)
            FROM public.workflow_instances wi
            JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
            JOIN public.workflow_nodes n ON n.id = wt.node_id
            WHERE wi.entity_type = 'office_petty_cash' AND wi.entity_id = r.id::text AND wi.status = 'in_progress'
            ORDER BY wt.entered_at DESC LIMIT 1
          ) AS role_label,
          (
            SELECT wt.due_at
            FROM public.workflow_instances wi
            JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
            WHERE wi.entity_type = 'office_petty_cash' AND wi.entity_id = r.id::text AND wi.status = 'in_progress'
            ORDER BY wt.entered_at DESC LIMIT 1
          ) AS due_at
      ) wf ON true
      WHERE r.office = p_office
        AND (manager OR r.requester = p.id OR wf.my_token_id IS NOT NULL)
    ), '[]'),
    'events', COALESCE((
      SELECT jsonb_agg(
        to_jsonb(e) || jsonb_build_object('actorName', pr.full_name)
        ORDER BY e.id DESC
      )
      FROM eflow_office_cash.events e
      JOIN public.profiles pr ON pr.id = e.actor
      WHERE e.office = p_office
        AND manager
    ), '[]')
  );
END;
$$;

-- 6. Upgrade list_pending_project_funding_certifications (workflow-token & dynamic-role aware!)
CREATE OR REPLACE FUNCTION public.list_pending_project_funding_certifications(p_org_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_org uuid;
  v_is_certifier boolean;
  v_is_head boolean;
BEGIN
  IF v_uid IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(p_org_id, pr.org_id) INTO v_org
  FROM public.profiles pr
  WHERE pr.id = v_uid AND pr.is_active = true;

  IF v_org IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  v_is_certifier := public.can_certify_project_funding(v_org, v_uid);
  v_is_head := public.phase2_is_office_head(v_uid, v_org);

  RETURN COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'id', fr.id,
        'projectId', p.id,
        'projectTitle', p.title,
        'projectScope', p.scope,
        'projectStatus', p.status,
        'publicationState', p.publication_state,
        'orgId', p.org_id,
        'requestedBy', fr.actor_id,
        'requestedByName', COALESCE(req_p.full_name, 'Staff'),
        'headApprovedBy', fr.head_approved_by,
        'headApprovedByName', COALESCE(head_p.full_name, ''),
        'headApprovedAt', fr.head_approved_at,
        'reason', fr.reason,
        'status', fr.status,
        'createdAt', fr.created_at,
        'workflowTokenId', wf.my_token_id,
        'workflowStageLabel', wf.stage_label,
        'workflowRoleLabel', wf.role_label,
        'workflowDueAt', wf.due_at,
        'canActWorkflow', (wf.my_token_id IS NOT NULL),
        'totalAmount', COALESCE((
          SELECT sum((l->>'amount')::numeric) FROM jsonb_array_elements(fr.lines) l
        ), 0),
        'lines', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'partitionId', (l->>'partitionId')::uuid,
              'sourceName', COALESCE(s.name, 'Budget source'),
              'fiscalYear', b.fiscal_year,
              'amount', (l->>'amount')::numeric,
              'available', CASE WHEN s.id IS NOT NULL THEN s.amount - s.held_amount - eflow_budget.partition_committed(s.id) ELSE 0 END
            )
          )
          FROM jsonb_array_elements(fr.lines) l
          LEFT JOIN public.office_budget_sections s ON s.id = NULLIF(l->>'partitionId', '')::uuid
          LEFT JOIN public.department_fiscal_budgets b ON b.id = s.fiscal_budget_id
        ), '[]'::jsonb),
        'canEndorse', (
          CASE
            WHEN COALESCE(wf.has_active, false) THEN (wf.my_token_id IS NOT NULL AND fr.status = 'pending')
            ELSE (v_is_head AND fr.status = 'pending')
          END
        ),
        'canCertify', (
          CASE
            WHEN COALESCE(wf.has_active, false) THEN (
              wf.my_token_id IS NOT NULL
              AND v_uid IS DISTINCT FROM fr.actor_id
              AND v_uid IS DISTINCT FROM p.created_by
              AND v_uid IS DISTINCT FROM p.project_lead_id
            )
            ELSE (
              v_is_certifier
              AND fr.status = 'pending_accounting'
              AND v_uid IS DISTINCT FROM fr.actor_id
              AND v_uid IS DISTINCT FROM fr.head_approved_by
              AND v_uid IS DISTINCT FROM p.created_by
              AND v_uid IS DISTINCT FROM p.project_lead_id
            )
          END
        )
      )
      ORDER BY (wf.my_token_id IS NOT NULL) DESC, CASE WHEN fr.status = 'pending' THEN 0 ELSE 1 END, fr.created_at DESC
    )
    FROM eflow_project.funding_requests fr
    JOIN public.projects p ON p.id = fr.project_id
    LEFT JOIN public.profiles req_p ON req_p.id = fr.actor_id
    LEFT JOIN public.profiles head_p ON head_p.id = fr.head_approved_by
    LEFT JOIN LATERAL (
      SELECT
        public.wf_current_entity_token('project_funding', fr.id::text, v_uid) AS my_token_id,
        public.wf_has_active_instance('project_funding', fr.id::text) AS has_active,
        (
          SELECT n.label
          FROM public.workflow_instances wi
          JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
          JOIN public.workflow_nodes n ON n.id = wt.node_id
          WHERE wi.entity_type = 'project_funding' AND wi.entity_id = fr.id::text AND wi.status = 'in_progress'
          ORDER BY wt.entered_at DESC LIMIT 1
        ) AS stage_label,
        (
          SELECT public.wf_role_label(n.target_role_key)
          FROM public.workflow_instances wi
          JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
          JOIN public.workflow_nodes n ON n.id = wt.node_id
          WHERE wi.entity_type = 'project_funding' AND wi.entity_id = fr.id::text AND wi.status = 'in_progress'
          ORDER BY wt.entered_at DESC LIMIT 1
        ) AS role_label,
        (
          SELECT wt.due_at
          FROM public.workflow_instances wi
          JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
          WHERE wi.entity_type = 'project_funding' AND wi.entity_id = fr.id::text AND wi.status = 'in_progress'
          ORDER BY wt.entered_at DESC LIMIT 1
        ) AS due_at
    ) wf ON true
    WHERE p.org_id = v_org
      AND p.status NOT IN ('completed', 'archived')
      AND fr.status IN ('pending', 'pending_accounting')
      AND (
        wf.my_token_id IS NOT NULL
        OR (v_is_certifier AND fr.status = 'pending_accounting')
        OR (v_is_head AND fr.status = 'pending')
      )
  ), '[]'::jsonb);
END;
$$;

-- 7. Upgrade eflow_project.snapshot (workflow-token & dynamic-role aware!)
CREATE OR REPLACE FUNCTION eflow_project.snapshot(p_project uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  p public.projects;
  v_uid uuid := auth.uid();
  v_is_head boolean := false;
  v_is_lead boolean := false;
  v_can_configure boolean := false;
  v_can_certify boolean := false;
  v_eligible boolean := false;
  v_has_eligible_accounting boolean := false;
  v_closeout jsonb;
  funds jsonb;
  sources jsonb;
  requests jsonb;
  total numeric;
  allocated numeric;
  released numeric;
  spent numeric;
  returned numeric;
  outstanding numeric;
BEGIN
  SELECT * INTO p FROM public.projects WHERE id = p_project;
  IF p.id IS NULL OR v_uid IS NULL OR NOT public.can_see_project(p.id, v_uid) THEN
    RAISE EXCEPTION 'Current project access required' USING ERRCODE = '42501';
  END IF;

  v_is_head := public.phase2_is_office_head(v_uid, p.org_id);
  v_is_lead := eflow_project.lead(p.id, v_uid);
  v_can_configure := public.can_configure_project(p.id, v_uid);
  v_can_certify := public.can_certify_project_funding(p.org_id, v_uid);
  v_eligible := eflow_r3.eligible(v_uid);

  SELECT EXISTS (
    SELECT 1 FROM public.profiles acc
    WHERE acc.org_id = p.org_id
      AND acc.is_active = true
      AND public.can_certify_project_funding(p.org_id, acc.id)
      AND acc.id <> v_uid
      AND acc.id IS DISTINCT FROM p.created_by
      AND acc.id IS DISTINCT FROM p.project_lead_id
  ) INTO v_has_eligible_accounting;

  v_closeout := CASE
    WHEN p.status IN ('completed', 'archived') AND p.financial_closeout_snapshot IS NOT NULL THEN p.financial_closeout_snapshot
    ELSE eflow_project.financial_closeout_summary(p.id)
  END;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', cs->>'sourceId',
    'project_id', p.id,
    'partition_id', cs->>'partitionId',
    'fiscal_year', (cs->>'fiscalYear')::integer,
    'quarter', CASE WHEN cs->>'quarter' IS NULL THEN NULL ELSE (cs->>'quarter')::integer END,
    'name', cs->>'name',
    'amount', (cs->>'currentCertified')::numeric,
    'available', (cs->>'unreturnedBalance')::numeric,
    'budget_before_activation', (cs->>'budgetBeforeActivation')::numeric,
    'supplemental_added', (cs->>'supplementalAdded')::numeric,
    'total_certified', (cs->>'totalCertified')::numeric,
    'actual_spent', (cs->>'actualSpent')::numeric,
    'returned_to_office', (cs->>'returnedToOfficeBudget')::numeric,
    'last_returned_at', cs->>'lastReturnedAt',
    'last_returned_by_name', cs->>'lastReturnedByName'
  )), '[]'::jsonb)
  INTO funds
  FROM jsonb_array_elements(COALESCE(v_closeout->'sources', '[]'::jsonb)) cs;

  SELECT COALESCE(SUM((x->>'amount')::numeric), 0),
         COALESCE(SUM((x->>'amount')::numeric - (x->>'available')::numeric), 0)
  INTO total, allocated
  FROM jsonb_array_elements(funds) x;

  SELECT COALESCE(SUM(r.released_amount), 0),
         COALESCE(SUM(r.actual_spent) FILTER (WHERE r.status = 'settled'), 0),
         COALESCE(SUM(r.returned_amount) FILTER (WHERE r.status = 'settled'), 0),
         COALESCE(SUM(r.released_amount) FILTER (WHERE r.status NOT IN ('settled', 'rejected', 'cancelled')), 0)
  INTO released, spent, returned, outstanding
  FROM public.petty_cash_requests r
  JOIN public.tasks t ON t.id = r.task_id
  WHERE t.linked_project_id = p.id;

  IF v_is_head OR v_is_lead OR v_can_configure OR v_can_certify THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', s.id, 'name', s.name, 'year', b.fiscal_year, 'fiscalBudgetId', b.id,
      'fiscalAvailable', GREATEST(0, b.approved_amount - eflow_budget.section_total(b.id, true)
        - COALESCE((SELECT SUM(bc.amount) FROM public.budget_commitments bc WHERE bc.fiscal_budget_id = b.id AND bc.status = 'active'), 0)
        - eflow_project.pending_fiscal_reserved(b.id, NULL)),
      'available', LEAST(
        GREATEST(0, s.amount - s.held_amount - eflow_budget.partition_committed(s.id) - eflow_project.pending_partition_reserved(s.id, NULL)),
        GREATEST(0, b.approved_amount - eflow_budget.section_total(b.id, true)
          - COALESCE((SELECT SUM(bc.amount) FROM public.budget_commitments bc WHERE bc.fiscal_budget_id = b.id AND bc.status = 'active'), 0)
          - eflow_project.pending_fiscal_reserved(b.id, NULL))
      )
    ) ORDER BY b.fiscal_year, lower(s.name), s.name), '[]')
      INTO sources
    FROM public.office_budget_sections s
    JOIN public.department_fiscal_budgets b ON b.id = s.fiscal_budget_id
    WHERE b.org_id = p.org_id AND b.status = 'locked' AND NOT s.retired
      AND NOT EXISTS (SELECT 1 FROM public.office_budget_sections child WHERE child.parent_id = s.id AND NOT child.retired);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', r.id, 'purpose', r.purpose, 'amount', r.requested_amount, 'status', r.status,
      'requester', pr.full_name,
      'workflowTokenId', wf.my_token_id,
      'workflowStageLabel', wf.stage_label,
      'workflowRoleLabel', wf.role_label,
      'canReview', (
        CASE
          WHEN COALESCE(wf.has_active, false) THEN (wf.my_token_id IS NOT NULL)
          ELSE (r.status = 'pending_department_approval' AND eflow_project.reviewer(t.id, r.requester_id) = v_uid)
        END
      )
    ) ORDER BY r.created_at DESC), '[]')
      INTO requests
    FROM public.petty_cash_requests r
    JOIN public.tasks t ON t.id = r.task_id
    LEFT JOIN public.profiles pr ON pr.id = r.requester_id
    LEFT JOIN LATERAL (
      SELECT
        public.wf_current_entity_token('petty_cash_request', r.id::text, v_uid) AS my_token_id,
        public.wf_has_active_instance('petty_cash_request', r.id::text) AS has_active,
        (
          SELECT n.label FROM public.workflow_instances wi
          JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
          JOIN public.workflow_nodes n ON n.id = wt.node_id
          WHERE wi.entity_type = 'petty_cash_request' AND wi.entity_id = r.id::text AND wi.status = 'in_progress'
          ORDER BY wt.entered_at DESC LIMIT 1
        ) AS stage_label,
        (
          SELECT public.wf_role_label(n.target_role_key) FROM public.workflow_instances wi
          JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
          JOIN public.workflow_nodes n ON n.id = wt.node_id
          WHERE wi.entity_type = 'petty_cash_request' AND wi.entity_id = r.id::text AND wi.status = 'in_progress'
          ORDER BY wt.entered_at DESC LIMIT 1
        ) AS role_label
    ) wf ON true
    WHERE t.linked_project_id = p.id;
  END IF;

  RETURN jsonb_build_object(
    'project', to_jsonb(p),
    'ready', eflow_project.ready(p.id),
    'canDraftWork', eflow_project.can_draft_work(p.id),
    'hasEligibleAccountingStaff', v_has_eligible_accounting,
    'canConfigure', v_can_configure,
    'canAuthorize', v_is_head,
    'canCertify', v_can_certify,
    'canAllocateTask', v_is_lead AND v_eligible,
    'canAllocate', v_is_lead OR v_is_head OR v_can_configure,
    'funds', funds,
    'sources', COALESCE(sources, '[]'),
    'requests', COALESCE(requests, '[]'),
    'total', total,
    'allocated', allocated,
    'unallocated', ROUND(total - allocated, 2),
    'released', released,
    'spent', spent,
    'returned', returned,
    'outstanding', outstanding,
    'closeoutSummary', v_closeout,
    'canExtendTaskFunding', true,
    'taskFunding', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'sourceId', l.project_funding_id,
        'fiscalYear', (SELECT f.fiscal_year FROM eflow_project.funding f WHERE f.id = l.project_funding_id),
        'id', l.id, 'taskId', t.id, 'task', t.title, 'source', s.name, 'amount', l.amount,
        'available', public.task_budget_line_available(l.id, NULL)
      ))
      FROM public.work_budget_allocation_lines l
      JOIN public.work_budget_allocations a ON a.id = l.allocation_id
      JOIN public.tasks t ON t.id = a.task_id
      JOIN public.office_budget_sections s ON s.id = l.budget_partition_id
      WHERE t.linked_project_id = p.id AND a.subtask_id IS NULL AND a.status = 'approved'
        AND l.project_funding_id IS NOT NULL AND l.amount > 0
        AND public.can_see_task(t.id, v_uid)
    ), '[]'),
    'liquidations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', liq.id, 'purpose', r.purpose, 'spent', liq.declared_spent,
        'canReview', r.status = 'pending_leader_liquidation_review'
                     AND liq.status = 'pending_leader_review'
                     AND eflow_project.reviewer(t.id, r.cash_recipient_id) = v_uid
      ))
      FROM public.petty_cash_liquidations liq
      JOIN public.petty_cash_requests r ON r.id = liq.request_id
      JOIN public.tasks t ON t.id = r.task_id
      WHERE t.linked_project_id = p.id AND (v_is_lead OR v_is_head)
    ), '[]'),
    'fundingRequests', COALESCE((
      SELECT jsonb_agg(
        to_jsonb(fr) || jsonb_build_object(
          'actorName', COALESCE(req_p.full_name, 'Staff'),
          'headApprovedByName', COALESCE(head_p.full_name, ''),
          'totalAmount', COALESCE((SELECT SUM((l->>'amount')::numeric) FROM jsonb_array_elements(fr.lines) l), 0),
          'workflowTokenId', wf.my_token_id,
          'workflowStageLabel', wf.stage_label,
          'workflowRoleLabel', wf.role_label,
          'canActWorkflow', (wf.my_token_id IS NOT NULL),
          'canEndorse', (
            CASE
              WHEN COALESCE(wf.has_active, false) THEN (wf.my_token_id IS NOT NULL AND fr.status = 'pending')
              ELSE (v_is_head AND fr.status = 'pending')
            END
          ),
          'canCancel', (fr.status IN ('pending', 'pending_accounting') AND (fr.actor_id = v_uid OR v_is_head)),
          'canCertify', (
            CASE
              WHEN COALESCE(wf.has_active, false) THEN (
                wf.my_token_id IS NOT NULL
                AND v_uid IS DISTINCT FROM fr.actor_id
                AND v_uid IS DISTINCT FROM p.created_by
                AND v_uid IS DISTINCT FROM p.project_lead_id
              )
              ELSE (
                v_can_certify
                AND fr.status = 'pending_accounting'
                AND v_uid IS DISTINCT FROM fr.actor_id
                AND v_uid IS DISTINCT FROM fr.head_approved_by
                AND v_uid IS DISTINCT FROM p.created_by
                AND v_uid IS DISTINCT FROM p.project_lead_id
              )
            END
          )
        )
        ORDER BY fr.created_at DESC
      )
      FROM eflow_project.funding_requests fr
      LEFT JOIN public.profiles req_p ON req_p.id = fr.actor_id
      LEFT JOIN public.profiles head_p ON head_p.id = fr.head_approved_by
      LEFT JOIN LATERAL (
        SELECT
          public.wf_current_entity_token('project_funding', fr.id::text, v_uid) AS my_token_id,
          public.wf_has_active_instance('project_funding', fr.id::text) AS has_active,
          (
            SELECT n.label FROM public.workflow_instances wi
            JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
            JOIN public.workflow_nodes n ON n.id = wt.node_id
            WHERE wi.entity_type = 'project_funding' AND wi.entity_id = fr.id::text AND wi.status = 'in_progress'
            ORDER BY wt.entered_at DESC LIMIT 1
          ) AS stage_label,
          (
            SELECT public.wf_role_label(n.target_role_key) FROM public.workflow_instances wi
            JOIN public.workflow_active_tokens wt ON wt.instance_id = wi.id AND wt.token_status = 'pending'
            JOIN public.workflow_nodes n ON n.id = wt.node_id
            WHERE wi.entity_type = 'project_funding' AND wi.entity_id = fr.id::text AND wi.status = 'in_progress'
            ORDER BY wt.entered_at DESC LIMIT 1
          ) AS role_label
      ) wf ON true
      WHERE fr.project_id = p.id
        AND fr.status IN ('pending', 'pending_accounting')
        AND (fr.actor_id = v_uid OR v_is_head OR v_can_configure OR v_can_certify OR wf.my_token_id IS NOT NULL)
    ), '[]')
  );
END;
$$;

-- 8. Upgrade wf_list_my_pending_approvals with all_in_scope quorum counts
CREATE OR REPLACE FUNCTION public.wf_list_my_pending_approvals()
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_rows jsonb;
BEGIN
  IF v_actor IS NULL OR public.is_admin(v_actor) THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(jsonb_agg(item ORDER BY item->>'entered_at' DESC), '[]'::jsonb)
    INTO v_rows
  FROM (
    SELECT jsonb_build_object(
      'token_id', t.id,
      'instance_id', i.id,
      'blueprint_id', b.id,
      'workflow_key', b.workflow_key,
      'workflow_name', b.name,
      'version_id', i.version_id,
      'version_number', v.version_number,
      'entity_type', i.entity_type,
      'entity_id', i.entity_id,
      'entity_title', i.entity_title,
      'origin_office_id', i.origin_office_id,
      'office_name', o.name,
      'requester_id', i.requester_id,
      'requester_name', req.full_name,
      'node_id', n.id,
      'node_label', n.label,
      'target_role_key', n.target_role_key,
      'target_role_label', public.wf_role_label(n.target_role_key),
      'approval_policy', n.approval_policy,
      'approvals_recorded', CASE
        WHEN n.approval_policy = 'all_in_scope' THEN (
          SELECT count(DISTINCT l.actor_user_id)::int
          FROM public.workflow_action_logs l
          WHERE l.token_id = t.id AND l.action = 'approve' AND l.actor_user_id IS NOT NULL
        )
        ELSE 0
      END,
      'approvals_required', CASE
        WHEN n.approval_policy = 'all_in_scope'
             AND COALESCE(n.target_role_key, '') NOT IN ('project_lead', 'task_lead', 'subtask_lead', 'nearest_lead') THEN (
          SELECT GREATEST(1, count(DISTINCT a.user_id))::int
          FROM public.wf_resolve_instance_node_assignees(i.id, n.id) a
        )
        ELSE 1
      END,
      'context_snapshot', i.context_snapshot,
      'entered_at', t.entered_at,
      'due_at', t.due_at,
      'can_return', EXISTS (
        SELECT 1 FROM public.workflow_edges e
        WHERE e.source_node_id = n.id AND e.edge_type = 'return_for_revision'
      ),
      'can_reject', EXISTS (
        SELECT 1 FROM public.workflow_edges e
        WHERE e.source_node_id = n.id AND e.edge_type = 'reject'
      )
    ) AS item
    FROM public.workflow_active_tokens t
    JOIN public.workflow_instances i ON i.id = t.instance_id
    JOIN public.workflow_nodes n ON n.id = t.node_id
    JOIN public.workflow_blueprints b ON b.id = i.blueprint_id
    JOIN public.workflow_versions v ON v.id = i.version_id
    LEFT JOIN public.organizations o ON o.id = i.origin_office_id
    LEFT JOIN public.profiles req ON req.id = i.requester_id
    WHERE t.token_status = 'pending'
      AND i.status = 'in_progress'
      AND public.can_act_on_workflow_token(v_actor, t.id)
  ) sub;

  RETURN v_rows;
END;
$$;

-- 9. New batch reader RPC for operational UIs (BudgetApprovalQueue, CashRequestTimeline, Accounting, ForReview)
CREATE OR REPLACE FUNCTION public.wf_active_entity_states(
  p_entity_type text,
  p_entity_ids text[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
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
      ) AS payload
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
$$;

-- (Explicit REVOKE FROM PUBLIC/anon lives in 20261202023000_relax_petty_cash_cap_constraints_and_revoke_internal_privs.sql;
--  wf_active_entity_states checks auth.uid() IS NOT NULL directly.)
GRANT EXECUTE ON FUNCTION public.wf_active_entity_states(text, text[]) TO authenticated;
