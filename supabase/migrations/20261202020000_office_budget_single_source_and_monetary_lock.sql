-- ============================================================================
-- Wave 1 / Migration 1: Office Budget Single Source of Truth +
-- Rule 6 Monetary Lock & Bi-Directional Threshold Sync
-- ============================================================================
-- 1. Adds synced approval_flow_thresholds & sync audit metadata columns to
--    public.department_fiscal_budgets.
-- 2. Relaxes hardcoded 30,000 DB CHECK constraints on eflow_office_cash and
--    wires eflow_office_cash.* + record_assignment_receipt +
--    submit_petty_cash_liquidation directly to department_fiscal_budgets
--    (petty_cash_limit = revolving pot cap, per_receipt_limit,
--    allow_receipt_limit_override, liquidation_due_days).
-- 3. Implements Rule 6 monetary lock & recursion-safe bi-directional sync:
--    - public.wf_extract_monetary_signature(version_id)
--    - public.wf_extract_version_thresholds(version_id)
--    - public.wf_budget_monetary_lock_status()
--    - public.wf_sync_thresholds_to_unlocked_budgets(version_id, actor)
--    - public.wf_sync_thresholds_from_budget(budget_id, actor)
-- 4. Hardens eflow_budget.save_sections & public.lock_department_fiscal_budget
--    so locked budgets freeze monetary limits (zero silent drops) while
--    unlocked draft budgets sync thresholds bi-directionally with Approval Flows.
-- ============================================================================

-- 1. Schema extensions on public.department_fiscal_budgets
ALTER TABLE public.department_fiscal_budgets
  ADD COLUMN IF NOT EXISTS approval_flow_thresholds jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_workflow_threshold_sync_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_workflow_threshold_sync_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_workflow_threshold_sync_summary text;

CREATE INDEX IF NOT EXISTS idx_dfb_last_workflow_threshold_sync_by
  ON public.department_fiscal_budgets (last_workflow_threshold_sync_by)
  WHERE last_workflow_threshold_sync_by IS NOT NULL;

-- 2. Note: Hardcoded <= 30,000 CHECK constraints (funds_cash_check,
--    requests_amount_check) are relaxed in dedicated migration
--    20261202023000_relax_petty_cash_cap_constraints_and_revoke_internal_privs.sql.

-- 3. Dynamic Office Budget Policy resolver (Single Source of Truth)
CREATE OR REPLACE FUNCTION eflow_office_cash.office_policy(p_office uuid)
RETURNS TABLE(
  fiscal_budget_id uuid,
  fiscal_year integer,
  status text,
  petty_cash_limit numeric,
  per_receipt_limit numeric,
  allow_receipt_limit_override boolean,
  liquidation_due_days integer
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_fy integer := EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Manila'))::integer;
  v_b public.department_fiscal_budgets;
BEGIN
  SELECT b.*
    INTO v_b
  FROM public.department_fiscal_budgets b
  WHERE b.org_id = p_office
    AND b.status IN ('locked', 'draft')
  ORDER BY
    (b.fiscal_year = v_fy) DESC,
    (b.status = 'locked') DESC,
    b.fiscal_year DESC,
    b.updated_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN QUERY
    SELECT
      v_b.id,
      v_b.fiscal_year,
      v_b.status,
      CASE WHEN COALESCE(v_b.petty_cash_limit, 0) > 0 THEN v_b.petty_cash_limit ELSE 30000.00::numeric END,
      CASE WHEN COALESCE(v_b.per_receipt_limit, 0) > 0 THEN v_b.per_receipt_limit ELSE 5000.00::numeric END,
      COALESCE(v_b.allow_receipt_limit_override, false),
      GREATEST(1, LEAST(90, COALESCE(v_b.liquidation_due_days, 15)))::integer;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    NULL::uuid,
    v_fy,
    'none'::text,
    30000.00::numeric,
    5000.00::numeric,
    false,
    15::integer;
END;
$$;

-- 4. Rule 6 Monetary Signature & Threshold Extraction Helpers
CREATE OR REPLACE FUNCTION public.wf_extract_monetary_signature(p_version_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'nodeKey', n.node_key,
        'field', COALESCE(NULLIF(btrim(n.config_json->>'field'), ''), 'amount'),
        'op', COALESCE(NULLIF(btrim(n.config_json->>'op'), ''), 'gte'),
        'value', CASE
          WHEN COALESCE(n.config_json->>'value', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN round((n.config_json->>'value')::numeric, 2)
          ELSE NULL
        END,
        'conditionalEdges', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'field', COALESCE(NULLIF(btrim(e.condition_json->>'field'), ''), 'amount'),
              'op', COALESCE(NULLIF(btrim(e.condition_json->>'op'), ''), 'gte'),
              'value', CASE
                WHEN COALESCE(e.condition_json->>'value', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
                  THEN round((e.condition_json->>'value')::numeric, 2)
                ELSE NULL
              END
            )
            ORDER BY
              COALESCE(e.condition_json->>'field', ''),
              COALESCE(e.condition_json->>'op', ''),
              CASE
                WHEN COALESCE(e.condition_json->>'value', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
                  THEN round((e.condition_json->>'value')::numeric, 2)
                ELSE -1
              END
          )
          FROM public.workflow_edges e
          WHERE e.version_id = p_version_id
            AND e.source_node_id = n.id
            AND e.edge_type = 'conditional'
        ), '[]'::jsonb)
      )
      ORDER BY
        n.node_key,
        COALESCE(n.config_json->>'op', ''),
        CASE
          WHEN COALESCE(n.config_json->>'value', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN round((n.config_json->>'value')::numeric, 2)
          ELSE -1
        END
    ),
    '[]'::jsonb
  )
  FROM public.workflow_nodes n
  WHERE n.version_id = p_version_id
    AND n.node_type = 'condition_gateway'
    AND (auth.uid() IS NOT NULL OR current_setting('app.wf_internal_call', true) = '1');
$$;

CREATE OR REPLACE FUNCTION public.wf_extract_version_thresholds(p_version_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'nodeKey', n.node_key,
        'label', n.label,
        'field', COALESCE(NULLIF(btrim(n.config_json->>'field'), ''), 'amount'),
        'op', COALESCE(NULLIF(btrim(n.config_json->>'op'), ''), 'gte'),
        'value', CASE
          WHEN COALESCE(n.config_json->>'value', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN round((n.config_json->>'value')::numeric, 2)
          ELSE NULL
        END
      )
      ORDER BY n.position_y ASC, n.position_x ASC, n.node_key ASC
    ),
    '[]'::jsonb
  )
  FROM public.workflow_nodes n
  WHERE n.version_id = p_version_id
    AND n.node_type = 'condition_gateway'
    AND (auth.uid() IS NOT NULL OR current_setting('app.wf_internal_call', true) = '1');
$$;

CREATE OR REPLACE FUNCTION public.wf_published_monetary_thresholds_map()
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT COALESCE(
    jsonb_object_agg(
      b.workflow_key,
      public.wf_extract_version_thresholds(v.id)
    ),
    '{}'::jsonb
  )
  FROM public.workflow_blueprints b
  JOIN public.workflow_versions v ON v.blueprint_id = b.id AND v.status = 'published'
  WHERE b.is_active IS TRUE
    AND b.entity_type IN ('petty_cash_request', 'office_petty_cash', 'project_funding')
    AND (auth.uid() IS NOT NULL OR current_setting('app.wf_internal_call', true) = '1');
$$;

CREATE OR REPLACE FUNCTION public.wf_budget_monetary_lock_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_fy integer := EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Manila'))::integer;
  v_locked_budgets jsonb := '[]'::jsonb;
  v_unlocked_budgets jsonb := '[]'::jsonb;
  v_petty_cap numeric := 30000.00;
  v_receipt_cap numeric := 5000.00;
  v_allow_override boolean := false;
  v_due_days integer := 15;
BEGIN
  IF v_actor IS NULL AND current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Sign in required.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'budgetId', b.id,
      'orgId', b.org_id,
      'orgName', o.name,
      'fiscalYear', b.fiscal_year,
      'status', b.status,
      'lockedAt', b.locked_at,
      'pettyCashLimit', b.petty_cash_limit,
      'perReceiptLimit', b.per_receipt_limit,
      'allowReceiptLimitOverride', b.allow_receipt_limit_override,
      'liquidationDueDays', b.liquidation_due_days,
      'approvalFlowThresholds', b.approval_flow_thresholds
    ) ORDER BY o.name
  ), '[]'::jsonb)
    INTO v_locked_budgets
  FROM public.department_fiscal_budgets b
  JOIN public.organizations o ON o.id = b.org_id AND o.is_active IS TRUE
  WHERE b.fiscal_year = v_fy
    AND b.status = 'locked';

  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'budgetId', b.id,
      'orgId', b.org_id,
      'orgName', o.name,
      'fiscalYear', b.fiscal_year,
      'status', b.status,
      'pettyCashLimit', b.petty_cash_limit,
      'perReceiptLimit', b.per_receipt_limit,
      'allowReceiptLimitOverride', b.allow_receipt_limit_override,
      'liquidationDueDays', b.liquidation_due_days,
      'approvalFlowThresholds', b.approval_flow_thresholds,
      'lastWorkflowThresholdSyncAt', b.last_workflow_threshold_sync_at,
      'lastWorkflowThresholdSyncSummary', b.last_workflow_threshold_sync_summary
    ) ORDER BY o.name
  ), '[]'::jsonb)
    INTO v_unlocked_budgets
  FROM public.department_fiscal_budgets b
  JOIN public.organizations o ON o.id = b.org_id AND o.is_active IS TRUE
  WHERE b.fiscal_year = v_fy
    AND b.status = 'draft';

  SELECT
    COALESCE(MIN(CASE WHEN b.petty_cash_limit > 0 THEN b.petty_cash_limit END), 30000.00),
    COALESCE(MIN(CASE WHEN b.per_receipt_limit > 0 THEN b.per_receipt_limit END), 5000.00),
    COALESCE(BOOL_OR(b.allow_receipt_limit_override), false),
    COALESCE(MIN(b.liquidation_due_days), 15)
    INTO v_petty_cap, v_receipt_cap, v_allow_override, v_due_days
  FROM public.department_fiscal_budgets b
  JOIN public.organizations o ON o.id = b.org_id AND o.is_active IS TRUE
  WHERE b.fiscal_year = v_fy
    AND b.status IN ('locked', 'draft');

  RETURN jsonb_build_object(
    'locked', (jsonb_array_length(v_locked_budgets) > 0),
    'fiscalYear', v_fy,
    'lockedBudgets', v_locked_budgets,
    'unlockedBudgets', v_unlocked_budgets,
    'officePettyCashCap', v_petty_cap,
    'perReceiptLimit', v_receipt_cap,
    'allowReceiptLimitOverride', v_allow_override,
    'liquidationDueDays', v_due_days,
    'publishedThresholds', public.wf_published_monetary_thresholds_map()
  );
END;
$$;

-- 5. Bi-Directional Sync: Approval Flows -> Unlocked Office Budgets
CREATE OR REPLACE FUNCTION public.wf_sync_thresholds_to_unlocked_budgets(
  p_version_id uuid,
  p_actor uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_prev_sync text;
  v_bp public.workflow_blueprints;
  v_ver public.workflow_versions;
  v_fy integer := EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Manila'))::integer;
  v_thresholds jsonb;
  v_summary text;
  v_actor_name text;
  v_budget record;
  v_next_map jsonb;
BEGIN
  IF current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Internal workflow sync function cannot be called directly.' USING ERRCODE = '42501';
  END IF;

  IF current_setting('app.eflow_budget_wf_sync', true) = '1' THEN
    RETURN;
  END IF;

  SELECT v.* INTO v_ver FROM public.workflow_versions v WHERE v.id = p_version_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT b.* INTO v_bp FROM public.workflow_blueprints b WHERE b.id = v_ver.blueprint_id;
  IF NOT FOUND OR v_bp.entity_type NOT IN ('petty_cash_request', 'office_petty_cash', 'project_funding') THEN
    RETURN;
  END IF;

  v_thresholds := public.wf_extract_version_thresholds(p_version_id);

  IF jsonb_array_length(v_thresholds) = 0 THEN
    v_summary := format('%s: no amount threshold splits (direct routing).', v_bp.name);
  ELSE
    SELECT format(
      '%s thresholds updated: %s',
      v_bp.name,
      string_agg(
        format(
          '%s ₱%s',
          CASE COALESCE(item->>'op', 'gte')
            WHEN 'gt' THEN '>'
            WHEN 'gte' THEN '≥'
            WHEN 'lt' THEN '<'
            WHEN 'lte' THEN '≤'
            ELSE COALESCE(item->>'op', '≥')
          END,
          to_char((item->>'value')::numeric, 'FM999,999,999,990.00')
        ),
        ', '
      )
    )
      INTO v_summary
    FROM jsonb_array_elements(v_thresholds) item
    WHERE COALESCE(item->>'value', '') ~ '^-?[0-9]+(\.[0-9]+)?$';
    v_summary := COALESCE(v_summary, format('%s thresholds synced.', v_bp.name));
  END IF;

  SELECT COALESCE(full_name, 'Admin') INTO v_actor_name
  FROM public.profiles WHERE id = p_actor;

  v_prev_sync := COALESCE(current_setting('app.eflow_budget_wf_sync', true), '');
  PERFORM set_config('app.eflow_budget_wf_sync', '1', true);

  FOR v_budget IN
    SELECT b.*
    FROM public.department_fiscal_budgets b
    JOIN public.organizations o ON o.id = b.org_id AND o.is_active IS TRUE
    WHERE b.fiscal_year = v_fy
      AND b.status = 'draft'
    FOR UPDATE OF b
  LOOP
    v_next_map := jsonb_set(
      COALESCE(v_budget.approval_flow_thresholds, '{}'::jsonb),
      ARRAY[v_bp.workflow_key],
      v_thresholds,
      true
    );

    UPDATE public.department_fiscal_budgets
    SET approval_flow_thresholds = v_next_map,
        last_workflow_threshold_sync_at = now(),
        last_workflow_threshold_sync_by = p_actor,
        last_workflow_threshold_sync_summary = v_summary,
        updated_at = now()
    WHERE id = v_budget.id;

    INSERT INTO public.audit_events (
      actor_id, actor_name, entity_type, entity_id, action,
      target_label, change_summary, before_data, after_data, org_id
    )
    VALUES (
      p_actor,
      COALESCE(v_actor_name, 'Admin'),
      'department_budget',
      v_budget.id::text,
      'workflow.synced_office_budget_thresholds',
      format('FY %s Office Budget', v_budget.fiscal_year),
      v_summary,
      jsonb_build_object('approvalFlowThresholds', v_budget.approval_flow_thresholds),
      jsonb_build_object('approvalFlowThresholds', v_next_map, 'workflowKey', v_bp.workflow_key, 'versionId', p_version_id),
      v_budget.org_id
    );
  END LOOP;

  PERFORM set_config('app.eflow_budget_wf_sync', v_prev_sync, true);
END;
$$;

-- 6. Bi-Directional Sync: Unlocked Office Budget -> Approval Flows
CREATE OR REPLACE FUNCTION public.wf_sync_thresholds_from_budget(
  p_budget_id uuid,
  p_actor uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_prev_sync text;
  v_budget public.department_fiscal_budgets;
  v_wf_key text;
  v_items jsonb;
  v_item jsonb;
  v_bp public.workflow_blueprints;
  v_ver record;
  v_node public.workflow_nodes;
  v_node_key text;
  v_op text;
  v_val numeric;
  v_fmt text;
  v_cond jsonb;
  v_node_label text;
  v_match_label text;
  v_default_label text;
  v_actor_name text;
  v_updated_count integer := 0;
BEGIN
  IF current_setting('app.wf_internal_call', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Internal workflow sync function cannot be called directly.' USING ERRCODE = '42501';
  END IF;

  IF current_setting('app.eflow_budget_wf_sync', true) = '1' THEN
    RETURN;
  END IF;

  SELECT * INTO v_budget FROM public.department_fiscal_budgets WHERE id = p_budget_id;
  IF NOT FOUND OR v_budget.status <> 'draft' THEN
    RETURN;
  END IF;

  IF v_budget.approval_flow_thresholds IS NULL OR jsonb_typeof(v_budget.approval_flow_thresholds) <> 'object' THEN
    RETURN;
  END IF;

  SELECT COALESCE(full_name, 'Office Head') INTO v_actor_name
  FROM public.profiles WHERE id = p_actor;

  v_prev_sync := COALESCE(current_setting('app.eflow_budget_wf_sync', true), '');
  PERFORM set_config('app.eflow_budget_wf_sync', '1', true);

  FOR v_wf_key, v_items IN
    SELECT key, value
    FROM jsonb_each(v_budget.approval_flow_thresholds)
    WHERE key IN ('cash_advance_approval', 'office_petty_cash_flow', 'project_funding_approval')
      AND jsonb_typeof(value) = 'array'
  LOOP
    SELECT * INTO v_bp FROM public.workflow_blueprints WHERE workflow_key = v_wf_key AND is_active IS TRUE;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(v_items) LOOP
      v_node_key := NULLIF(btrim(COALESCE(v_item->>'nodeKey', '')), '');
      v_op := COALESCE(NULLIF(btrim(v_item->>'op'), ''), 'gte');
      IF v_op NOT IN ('gt', 'gte', 'lt', 'lte') THEN
        RAISE EXCEPTION 'Unsupported threshold operator "%".', v_op USING ERRCODE = '22023';
      END IF;
      IF COALESCE(v_item->>'value', '') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION 'Enter a valid positive peso amount for % threshold.', v_bp.name USING ERRCODE = '22023';
      END IF;
      v_val := round((v_item->>'value')::numeric, 2);
      IF v_val <= 0 THEN
        RAISE EXCEPTION 'Approval threshold for % must be greater than ₱0.00.', v_bp.name USING ERRCODE = '22023';
      END IF;
      IF v_wf_key = 'office_petty_cash_flow' AND v_budget.petty_cash_limit > 0 AND v_val > v_budget.petty_cash_limit THEN
        RAISE EXCEPTION 'Office Petty Cash approval threshold (₱%) cannot exceed the Office Petty Cash Revolving Fund Cap (₱%).',
          to_char(v_val, 'FM999,999,990.00'),
          to_char(v_budget.petty_cash_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      END IF;

      v_fmt := CASE
        WHEN v_val = trunc(v_val) THEN to_char(v_val, 'FM999,999,999,990')
        ELSE to_char(v_val, 'FM999,999,999,990.00')
      END;
      v_cond := jsonb_build_object('field', 'amount', 'op', v_op, 'value', v_val);

      v_node_label := CASE v_op
        WHEN 'gte' THEN format('Amount ₱%s or more?', v_fmt)
        WHEN 'gt' THEN format('Amount over ₱%s?', v_fmt)
        WHEN 'lte' THEN format('Amount ₱%s or less?', v_fmt)
        ELSE format('Amount under ₱%s?', v_fmt)
      END;
      v_match_label := CASE v_op
        WHEN 'gte' THEN format('₱%s or more', v_fmt)
        WHEN 'gt' THEN format('Over ₱%s', v_fmt)
        WHEN 'lte' THEN format('₱%s or less', v_fmt)
        ELSE format('Under ₱%s', v_fmt)
      END;
      v_default_label := CASE v_op
        WHEN 'gte' THEN format('Under ₱%s', v_fmt)
        WHEN 'gt' THEN format('₱%s or less', v_fmt)
        WHEN 'lte' THEN format('Over ₱%s', v_fmt)
        ELSE format('₱%s or more', v_fmt)
      END;

      FOR v_ver IN
        SELECT v.id, v.version_number, v.status
        FROM public.workflow_versions v
        WHERE v.blueprint_id = v_bp.id
          AND v.status IN ('published', 'draft')
      LOOP
        SELECT * INTO v_node
        FROM public.workflow_nodes n
        WHERE n.version_id = v_ver.id
          AND n.node_type = 'condition_gateway'
          AND (v_node_key IS NULL OR n.node_key = v_node_key)
        ORDER BY n.position_y ASC, n.position_x ASC
        LIMIT 1;

        IF FOUND THEN
          UPDATE public.workflow_nodes
          SET config_json = v_cond,
              label = CASE
                WHEN label ~* '^Amount\s' OR label ~ '₱' THEN v_node_label
                ELSE label
              END
          WHERE id = v_node.id;

          UPDATE public.workflow_edges
          SET condition_json = v_cond,
              label = CASE
                WHEN label ~ '₱' OR btrim(label) = '' THEN v_match_label
                ELSE label
              END
          WHERE version_id = v_ver.id
            AND source_node_id = v_node.id
            AND edge_type = 'conditional';

          UPDATE public.workflow_edges
          SET label = CASE
                WHEN label ~ '₱' OR btrim(label) = '' THEN v_default_label
                ELSE label
              END
          WHERE version_id = v_ver.id
            AND source_node_id = v_node.id
            AND edge_type = 'default';

          v_updated_count := v_updated_count + 1;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  IF v_updated_count > 0 THEN
    INSERT INTO public.audit_events (
      actor_id, actor_name, entity_type, entity_id, action,
      target_label, change_summary, after_data, org_id
    )
    VALUES (
      p_actor,
      COALESCE(v_actor_name, 'Office Head'),
      'workflow_version',
      v_budget.id::text,
      'office_budget.synced_workflow_thresholds',
      format('FY %s Office Budget → Approval Flows', v_budget.fiscal_year),
      format('Synced %s approval flow threshold rule(s) from unlocked FY %s Office Budget.', v_updated_count, v_budget.fiscal_year),
      jsonb_build_object('budgetId', v_budget.id, 'approvalFlowThresholds', v_budget.approval_flow_thresholds),
      v_budget.org_id
    );
  END IF;

  PERFORM set_config('app.eflow_budget_wf_sync', v_prev_sync, true);
END;
$$;

-- 7. Wire eflow_office_cash.ensure_fund to dynamic Office Budget petty_cash_limit
CREATE OR REPLACE FUNCTION eflow_office_cash.ensure_fund(p_office uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  p public.profiles;
  created uuid;
  v_policy record;
BEGIN
  p := eflow_office_cash.actor(p_office);
  SELECT * INTO v_policy FROM eflow_office_cash.office_policy(p_office);

  INSERT INTO eflow_office_cash.funds(office, cash)
  VALUES (p_office, v_policy.petty_cash_limit)
  ON CONFLICT DO NOTHING
  RETURNING office INTO created;

  IF created IS NOT NULL THEN
    INSERT INTO eflow_office_cash.events(office, actor, action, amount, reference, occurred_on, details)
    VALUES (
      p_office,
      p.id,
      'initialize',
      v_policy.petty_cash_limit,
      'Automatic office starting fund (from Office Budget)',
      (now() AT TIME ZONE 'Asia/Manila')::date,
      jsonb_build_object('automatic', true, 'pettyCashLimit', v_policy.petty_cash_limit)
    );
  END IF;
END;
$$;

-- 8. Wire eflow_office_cash.command to dynamic Office Budget policy + first-class role permissions
CREATE OR REPLACE FUNCTION eflow_office_cash.command(p_office uuid, p_key uuid, p_action text, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  p public.profiles;
  f eflow_office_cash.funds;
  r eflow_office_cash.requests;
  old eflow_office_cash.commands;
  v_policy record;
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
  v_override_reason text;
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

  SELECT * INTO v_policy FROM eflow_office_cash.office_policy(p_office);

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
    IF NOT (public.is_department_accounting_staff(p_office, p.id) AND public.has_permission(p.id, 'accounting.release_cash')) THEN
      RAISE EXCEPTION 'Only an authorized Accounting Officer can replenish petty cash' USING ERRCODE = '42501';
    END IF;
    amt := (p_data->>'amount')::numeric;
    IF amt IS NULL OR amt <= 0 OR amt <> round(amt, 2) OR amt > GREATEST(0, v_policy.petty_cash_limit - f.cash - outstanding) THEN
      RAISE EXCEPTION 'Replenishment exceeds the available revolving petty cash capacity of ₱% (outstanding advances cannot be replenished)',
        to_char(v_policy.petty_cash_limit, 'FM999,999,990.00')
        USING ERRCODE = '22023';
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
    IF amt IS NULL OR amt <= 0 OR amt <> round(amt, 2) THEN
      RAISE EXCEPTION 'Enter a positive petty cash amount in pesos and centavos' USING ERRCODE = '22023';
    END IF;
    IF amt > v_policy.petty_cash_limit THEN
      RAISE EXCEPTION 'Request exceeds the Office Budget petty cash fund cap of ₱%',
        to_char(v_policy.petty_cash_limit, 'FM999,999,990.00')
        USING ERRCODE = '22023';
    END IF;
    IF amt > f.cash - reserved THEN
      RAISE EXCEPTION 'Insufficient office petty cash. Available: ₱%',
        to_char(GREATEST(0, f.cash - reserved), 'FM999,999,990.00')
        USING ERRCODE = '22023';
    END IF;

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
        IF (v_wf_tok IS NULL AND (public.wf_has_active_instance('office_petty_cash', r.id::text) OR NOT public.phase2_is_office_head(p.id, p_office)))
           OR p.id = r.requester THEN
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
          WHERE acc.org_id = p_office
            AND acc.is_active
            AND public.is_department_accounting_staff(p_office, acc.id)
            AND public.has_permission(acc.id, 'accounting.release_cash')
            AND acc.id IS DISTINCT FROM p.id;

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
          WHERE acc.org_id = p_office
            AND acc.is_active
            AND public.is_department_accounting_staff(p_office, acc.id)
            AND public.has_permission(acc.id, 'accounting.settle_liquidation')
            AND acc.id IS DISTINCT FROM r.requester
            AND acc.id IS DISTINCT FROM p.id;
        END IF;
      END IF;

    ELSIF p_action = 'cancel' THEN
      IF p.id <> r.requester OR r.status NOT IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'Only the requester can cancel unreleased cash' USING ERRCODE = '42501';
      END IF;
      UPDATE eflow_office_cash.requests SET status = 'cancelled' WHERE id = r.id;

    ELSIF p_action = 'release' THEN
      IF NOT (public.is_department_accounting_staff(p_office, p.id) AND public.has_permission(p.id, 'accounting.release_cash')) THEN
        RAISE EXCEPTION 'Authorized Accounting Officer release required' USING ERRCODE = '42501';
      END IF;
      IF r.status <> 'approved' OR f.cash < r.amount THEN
        RAISE EXCEPTION 'Only approved, funded requests can be released' USING ERRCODE = '22023';
      END IF;
      UPDATE eflow_office_cash.funds SET cash = cash - r.amount WHERE office = p_office;
      UPDATE eflow_office_cash.requests
      SET status = 'released',
          released_at = now(),
          liquidation_due_at = now() + make_interval(days => v_policy.liquidation_due_days)
      WHERE id = r.id;

      IF r.requester IS DISTINCT FROM p.id THEN
        INSERT INTO public.notifications(user_id, type, title, message, org_id, actor_id, actor_name, financial_record_id, financial_record_type)
        VALUES (
          r.requester, 'petty_cash_released', 'Office petty cash released',
          format('%s released ₱%s for "%s". Assign to work or return unused cash within %s days.',
            COALESCE(p.full_name, 'Accounting'),
            to_char(r.amount, 'FM999,999,990.00'),
            r.purpose,
            v_policy.liquidation_due_days
          ),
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
        v_override_reason := NULLIF(btrim(COALESCE(receipt->>'overrideReason', '')), '');
        IF amt IS NULL OR amt <= 0 OR amt <> round(amt, 2) THEN
          RAISE EXCEPTION 'Each receipt must be greater than ₱0.00 in pesos and centavos' USING ERRCODE = '22023';
        END IF;
        IF amt > v_policy.per_receipt_limit THEN
          IF NOT v_policy.allow_receipt_limit_override THEN
            RAISE EXCEPTION 'Each receipt must be ₱% or less (per Office Budget single-receipt limit)',
              to_char(v_policy.per_receipt_limit, 'FM999,999,990.00')
              USING ERRCODE = '22023';
          ELSIF v_override_reason IS NULL OR char_length(v_override_reason) > 300 THEN
            RAISE EXCEPTION 'Receipts above the ₱% Office Budget limit require a written override reason (1–300 characters)',
              to_char(v_policy.per_receipt_limit, 'FM999,999,990.00')
              USING ERRCODE = '22023';
          END IF;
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
        WHERE acc.org_id = p_office
          AND acc.is_active
          AND public.is_department_accounting_staff(p_office, acc.id)
          AND public.has_permission(acc.id, 'accounting.settle_liquidation')
          AND acc.id IS DISTINCT FROM p.id;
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
$$;

-- 9. Wire public.record_assignment_receipt to dynamic Office Budget per_receipt_limit
CREATE OR REPLACE FUNCTION public.record_assignment_receipt(
  p_assignment_id uuid,
  p_vendor text,
  p_receipt_number text DEFAULT NULL,
  p_receipt_date date DEFAULT NULL,
  p_description text DEFAULT '',
  p_amount numeric DEFAULT NULL,
  p_items jsonb DEFAULT '[]'::jsonb,
  p_file_name text DEFAULT NULL,
  p_file_path text DEFAULT NULL,
  p_mime_type text DEFAULT 'application/octet-stream',
  p_file_size bigint DEFAULT 0,
  p_key uuid DEFAULT gen_random_uuid()
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := eflow_r3.actor();
  caller_name text;
  a public.work_cash_assignments;
  task_row public.tasks;
  subtask_row public.subtasks;
  pcr public.petty_cash_requests;
  ocr eflow_office_cash.requests;
  v_policy record;
  v_budget public.department_fiscal_budgets;
  prev_cmd eflow_budget.cash_assignment_commands;
  payload jsonb;
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_existing numeric(14,2) := 0;
  v_receipt_id uuid;
  v_vendor text := btrim(COALESCE(p_vendor, ''));
  v_receipt_no text := NULLIF(btrim(COALESCE(p_receipt_number, '')), '');
  v_desc text := btrim(COALESCE(p_description, ''));
  v_file_name text := btrim(COALESCE(p_file_name, ''));
  v_file_path text := btrim(COALESCE(p_file_path, ''));
  v_has_lines boolean := false;
  v_item jsonb;
  v_item_total numeric := 0;
  v_item_amt numeric;
  v_item_qty numeric;
  v_item_line_id uuid;
BEGIN
  IF p_assignment_id IS NULL OR p_key IS NULL THEN
    RAISE EXCEPTION 'Assignment and idempotency key are required.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_vendor) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Enter the vendor or payee name.' USING ERRCODE = '22023';
  END IF;
  IF p_receipt_date IS NULL OR p_receipt_date > v_today THEN
    RAISE EXCEPTION 'Enter a valid receipt date on or before today (Philippine time).' USING ERRCODE = '22023';
  END IF;
  IF NOT eflow_budget.valid_money(p_amount, false) THEN
    RAISE EXCEPTION 'Enter a receipt amount greater than ₱0.00 with up to two decimal places.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_desc) > 300 THEN
    RAISE EXCEPTION 'Description must be 300 characters or less.' USING ERRCODE = '22023';
  END IF;
  IF v_file_name = '' OR v_file_path = '' THEN
    RAISE EXCEPTION 'Attach a receipt image or PDF file.' USING ERRCODE = '22023';
  END IF;

  payload := jsonb_build_object(
    'op', 'receipt',
    'assignmentId', p_assignment_id,
    'vendor', v_vendor,
    'receiptNumber', v_receipt_no,
    'receiptDate', p_receipt_date,
    'description', v_desc,
    'amount', p_amount,
    'items', COALESCE(p_items, '[]'::jsonb),
    'filePath', v_file_path
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('work-cash-rcpt:' || caller || ':' || p_key, 0));
  SELECT * INTO prev_cmd FROM eflow_budget.cash_assignment_commands WHERE actor_id = caller AND command_id = p_key;
  IF FOUND THEN
    IF prev_cmd.payload <> payload THEN
      RAISE EXCEPTION 'This receipt key was already used with different details.' USING ERRCODE = '22023';
    END IF;
    RETURN prev_cmd.result_id;
  END IF;

  SELECT * INTO a FROM public.work_cash_assignments WHERE id = p_assignment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cash assignment not found.' USING ERRCODE = 'P0002';
  END IF;

  PERFORM eflow_r7.lock_impact(a.task_id);
  SELECT * INTO a FROM public.work_cash_assignments WHERE id = p_assignment_id FOR UPDATE;
  IF NOT public.can_log_assignment_receipt(a.id, caller) THEN
    RAISE EXCEPTION 'You cannot record receipts on this cash assignment right now.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO task_row FROM public.tasks WHERE id = a.task_id;
  IF a.subtask_id IS NOT NULL THEN
    SELECT * INTO subtask_row FROM public.subtasks WHERE id = a.subtask_id;
  END IF;

  SELECT COALESCE(SUM(amount), 0)::numeric(14,2) INTO v_existing
  FROM public.work_cash_assignment_receipts
  WHERE assignment_id = a.id AND deleted_at IS NULL;

  IF v_existing + p_amount > a.amount THEN
    RAISE EXCEPTION 'Receipt exceeds the remaining assigned cash (₱% left of ₱%).',
      to_char(GREATEST(0, a.amount - v_existing), 'FM999,999,990.00'),
      to_char(a.amount, 'FM999,999,990.00')
      USING ERRCODE = '22023';
  END IF;

  IF a.source_kind = 'office_petty_cash' THEN
    SELECT * INTO ocr FROM eflow_office_cash.requests WHERE id = a.office_cash_request_id FOR UPDATE;
    SELECT * INTO v_policy FROM eflow_office_cash.office_policy(a.org_id);
    IF p_amount > v_policy.per_receipt_limit THEN
      IF NOT v_policy.allow_receipt_limit_override THEN
        RAISE EXCEPTION 'Office petty cash receipts must be ₱% or less per receipt (per Office Budget policy).',
          to_char(v_policy.per_receipt_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      ELSIF v_desc = '' THEN
        RAISE EXCEPTION 'Receipts above the ₱% Office Budget limit require a written explanation in the description.',
          to_char(v_policy.per_receipt_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      END IF;
    END IF;
    IF v_receipt_no IS NULL THEN
      RAISE EXCEPTION 'Enter the receipt / OR number for office petty cash.' USING ERRCODE = '22023';
    END IF;
    IF left(v_file_path, length(ocr.id::text || '/assignments/' || a.id::text || '/')) <> ocr.id::text || '/assignments/' || a.id::text || '/'
      OR NOT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'office-petty-receipts'
          AND o.name = v_file_path
          AND o.owner_id = caller::text
      )
    THEN
      RAISE EXCEPTION 'Upload a valid receipt file for this office petty cash assignment.' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM public.work_cash_assignment_receipts ar
      JOIN public.work_cash_assignments other_a ON other_a.id = ar.assignment_id
      WHERE other_a.source_kind = 'office_petty_cash'
        AND other_a.org_id = a.org_id
        AND ar.deleted_at IS NULL
        AND ar.vendor = v_vendor
        AND ar.receipt_number = v_receipt_no
        AND ar.receipt_date = p_receipt_date
    ) OR EXISTS (
      SELECT 1
      FROM eflow_office_cash.requests other_r
      CROSS JOIN LATERAL jsonb_array_elements(other_r.receipts) item
      WHERE other_r.office = a.org_id
        AND other_r.id <> ocr.id
        AND item->>'vendor' = v_vendor
        AND item->>'number' = v_receipt_no
        AND item->>'date' = p_receipt_date::text
    ) THEN
      RAISE EXCEPTION 'This receipt is already recorded against office petty cash.' USING ERRCODE = '22023';
    END IF;
  ELSE
    SELECT * INTO pcr FROM public.petty_cash_requests WHERE id = a.petty_cash_request_id FOR UPDATE;
    SELECT * INTO v_budget FROM public.department_fiscal_budgets WHERE id = pcr.fiscal_budget_id;
    IF v_budget.id IS NOT NULL AND COALESCE(v_budget.per_receipt_limit, 0) > 0 AND p_amount > v_budget.per_receipt_limit THEN
      IF NOT COALESCE(v_budget.allow_receipt_limit_override, false) THEN
        RAISE EXCEPTION 'Receipt exceeds the Office Budget single-receipt limit of ₱%.',
          to_char(v_budget.per_receipt_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      ELSIF v_desc = '' THEN
        RAISE EXCEPTION 'Receipts above the ₱% Office Budget limit require a written explanation.',
          to_char(v_budget.per_receipt_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      END IF;
    END IF;
    IF left(v_file_path, length(pcr.org_id::text || '/' || pcr.id::text || '/assignments/' || a.id::text || '/'))
       <> pcr.org_id::text || '/' || pcr.id::text || '/assignments/' || a.id::text || '/'
      OR NOT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'budget-receipts'
          AND o.name = v_file_path
          AND o.owner_id = caller::text
      )
    THEN
      RAISE EXCEPTION 'Upload a valid receipt file for this cash assignment.' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (SELECT 1 FROM public.petty_cash_request_lines WHERE request_id = pcr.id) INTO v_has_lines;
    IF v_has_lines AND p_items IS NOT NULL AND jsonb_typeof(p_items) = 'array' AND jsonb_array_length(p_items) > 0 THEN
      FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
        v_item_amt := (v_item->>'amount')::numeric;
        v_item_qty := (v_item->>'quantity')::numeric;
        v_item_line_id := (v_item->>'allocationLineId')::uuid;
        IF NOT eflow_budget.valid_money(v_item_amt, false)
          OR v_item_qty IS NULL OR v_item_qty <= 0 OR v_item_qty <> round(v_item_qty, 3)
          OR NULLIF(btrim(v_item->>'unit'), '') IS NULL
          OR NULLIF(btrim(v_item->>'particular'), '') IS NULL
          OR NULLIF(btrim(v_item->>'purpose'), '') IS NULL
          OR (a.allocation_line_id IS NOT NULL AND v_item_line_id IS DISTINCT FROM a.allocation_line_id)
          OR NOT EXISTS (
            SELECT 1 FROM public.petty_cash_request_lines
            WHERE request_id = pcr.id AND allocation_line_id = v_item_line_id
          )
        THEN
          RAISE EXCEPTION 'Each receipt item must match this assignment''s funding source and include valid quantity, unit, particulars, purpose, and amount.' USING ERRCODE = '22023';
        END IF;
        v_item_total := v_item_total + v_item_amt;
      END LOOP;
      IF v_item_total IS DISTINCT FROM p_amount THEN
        RAISE EXCEPTION 'Purchased item amounts must equal the receipt total.' USING ERRCODE = '22023';
      END IF;
    ELSIF v_desc = '' THEN
      RAISE EXCEPTION 'Describe what was purchased on this receipt.' USING ERRCODE = '22023';
    END IF;
  END IF;

  INSERT INTO public.work_cash_assignment_receipts(
    assignment_id, vendor, receipt_number, receipt_date, description,
    amount, items, file_name, file_path, mime_type, file_size, uploaded_by
  ) VALUES (
    a.id, v_vendor, v_receipt_no, p_receipt_date, v_desc,
    p_amount, COALESCE(p_items, '[]'::jsonb), v_file_name, v_file_path,
    COALESCE(NULLIF(btrim(p_mime_type), ''), 'application/octet-stream'),
    GREATEST(0, COALESCE(p_file_size, 0)),
    caller
  )
  RETURNING id INTO v_receipt_id;

  SELECT COALESCE(full_name, '') INTO caller_name FROM public.profiles WHERE id = caller;

  INSERT INTO public.audit_events(
    actor_id, actor_name, entity_type, entity_id, action,
    after_data, org_id, target_label, change_summary
  ) VALUES (
    caller, caller_name, 'work_cash_assignment_receipt', v_receipt_id::text, 'record_assignment_receipt',
    jsonb_build_object('assignment_id', a.id, 'vendor', v_vendor, 'amount', p_amount, 'receipt_date', p_receipt_date),
    a.org_id,
    COALESCE(subtask_row.title, task_row.title),
    format('Recorded ₱%s receipt (%s) on %s', to_char(p_amount, 'FM999,999,990.00'), v_vendor, COALESCE(subtask_row.title, task_row.title))
  );

  IF a.assigned_by IS DISTINCT FROM caller THEN
    INSERT INTO public.notifications(
      user_id, type, title, message, task_id, task_title, actor_id, actor_name, org_id, work_node_id
    ) VALUES (
      a.assigned_by,
      'petty_cash_liquidation_leader_review',
      'Subtask receipt recorded',
      format('%s logged a ₱%s receipt (%s) under "%s". It will roll up into your liquidation.',
        COALESCE(NULLIF(caller_name, ''), 'Team member'),
        to_char(p_amount, 'FM999,999,990.00'),
        v_vendor,
        COALESCE(subtask_row.title, task_row.title)
      ),
      a.task_id, task_row.title, caller, caller_name, a.org_id, a.subtask_id
    );
  END IF;

  INSERT INTO eflow_budget.cash_assignment_commands(actor_id, command_id, payload, result_id)
  VALUES (caller, p_key, payload, v_receipt_id);

  RETURN v_receipt_id;
END;
$$;

-- 10. Wire public.submit_petty_cash_liquidation to ACTUALLY enforce budget.per_receipt_limit & allow_receipt_limit_override
CREATE OR REPLACE FUNCTION public.submit_petty_cash_liquidation(
  p_request_id uuid,
  p_declared_spent numeric,
  p_note text,
  p_receipts jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  request public.petty_cash_requests;
  budget public.department_fiscal_budgets;
  item jsonb;
  v_item_amt numeric;
  v_override_reason text;
  receipt_total numeric := 0;
  liquidation_id uuid;
  next_version int;
  v_returned numeric := 0;
  v_actor_name text;
  v_task_title text;
  v_project_id uuid;
  v_is_late boolean := false;
BEGIN
  PERFORM eflow_r7.lock_impact((SELECT task_id FROM public.petty_cash_requests WHERE id = p_request_id));
  SELECT * INTO request FROM public.petty_cash_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Petty-cash request not found' USING ERRCODE = 'P0002';
  END IF;
  IF request.requester_id <> caller AND request.cash_recipient_id <> caller THEN
    RAISE EXCEPTION 'Only the cash recipient can submit this liquidation' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE((public.receipt_submission_clearance(request.id)->>'canSubmit')::boolean, false) THEN
    RAISE EXCEPTION 'The work must be submitted or accepted before financial receipts can be submitted' USING ERRCODE = '42501';
  END IF;
  IF request.status NOT IN ('released', 'changes_requested', 'overdue_liquidation') THEN
    RAISE EXCEPTION 'All scheduled cash must be released before liquidation' USING ERRCODE = '22023';
  END IF;
  IF p_declared_spent < 0 OR p_declared_spent > request.released_amount THEN
    RAISE EXCEPTION 'Actual spending cannot exceed the amount released' USING ERRCODE = '22023';
  END IF;
  IF NULLIF(btrim(p_note), '') IS NULL THEN
    RAISE EXCEPTION 'Add a liquidation note' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(COALESCE(p_receipts, '[]'::jsonb)) <> 'array' OR jsonb_array_length(COALESCE(p_receipts, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'Attach at least one receipt' USING ERRCODE = '22023';
  END IF;

  PERFORM eflow_budget.assert_approved_assignment_receipts_unchanged(request.id, p_receipts, false);

  SELECT * INTO budget FROM public.department_fiscal_budgets WHERE id = request.fiscal_budget_id;
  FOR item IN SELECT value FROM jsonb_array_elements(p_receipts) LOOP
    IF NULLIF(btrim(item ->> 'vendor'), '') IS NULL OR NULLIF(btrim(item ->> 'description'), '') IS NULL
       OR NULLIF(btrim(item ->> 'filePath'), '') IS NULL OR NULLIF(item ->> 'receiptDate', '') IS NULL THEN
      RAISE EXCEPTION 'Every receipt needs vendor, date, description, amount, and attachment' USING ERRCODE = '22023';
    END IF;
    v_item_amt := COALESCE((item ->> 'amount')::numeric, 0);
    v_override_reason := NULLIF(btrim(COALESCE(item ->> 'overrideReason', '')), '');
    IF budget.id IS NOT NULL AND COALESCE(budget.per_receipt_limit, 0) > 0 AND v_item_amt > budget.per_receipt_limit THEN
      IF NOT COALESCE(budget.allow_receipt_limit_override, false) THEN
        RAISE EXCEPTION 'Receipt for "%" (₱%) exceeds the Office Budget single-receipt limit of ₱%.',
          btrim(item ->> 'vendor'),
          to_char(v_item_amt, 'FM999,999,990.00'),
          to_char(budget.per_receipt_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      ELSIF v_override_reason IS NULL OR char_length(v_override_reason) > 300 THEN
        RAISE EXCEPTION 'Receipt for "%" (₱%) exceeds the ₱% single-receipt limit. Enter a written override reason (1–300 characters).',
          btrim(item ->> 'vendor'),
          to_char(v_item_amt, 'FM999,999,990.00'),
          to_char(budget.per_receipt_limit, 'FM999,999,990.00')
          USING ERRCODE = '22023';
      END IF;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM storage.objects o
      WHERE o.bucket_id = 'budget-receipts'
        AND o.name = item ->> 'filePath'
        AND o.name LIKE request.org_id::text || '/' || request.id::text || '/%'
        AND split_part(o.name, '/', 3) <> 'requests'
        AND (
          o.owner_id = caller::text
          OR EXISTS (
            SELECT 1
            FROM public.work_cash_assignment_receipts ar
            JOIN public.work_cash_assignments a ON a.id = ar.assignment_id
            WHERE a.source_kind = 'task_cash_release'
              AND a.petty_cash_request_id = request.id
              AND ar.deleted_at IS NULL
              AND ar.file_path = o.name
              AND o.owner_id = ar.uploaded_by::text
          )
        )
    ) THEN
      RAISE EXCEPTION 'Attach an uploaded financial receipt owned by this cash recipient' USING ERRCODE = '42501';
    END IF;
    receipt_total := receipt_total + v_item_amt;
  END LOOP;
  IF abs(receipt_total - p_declared_spent) > 0.009 THEN
    RAISE EXCEPTION 'Receipt amounts must equal the declared amount spent' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(max(version), 0) + 1 INTO next_version
  FROM public.petty_cash_liquidations
  WHERE request_id = request.id;

  v_returned := round(request.released_amount - p_declared_spent, 2);
  v_is_late := request.liquidation_due_at IS NOT NULL AND now() > request.liquidation_due_at;

  INSERT INTO public.petty_cash_liquidations(
    request_id, version, declared_spent, returned_amount, note, status, submitted_by
  ) VALUES (
    request.id, next_version, p_declared_spent, v_returned, btrim(p_note), 'pending_department_settlement', caller
  )
  RETURNING id INTO liquidation_id;

  FOR item IN SELECT value FROM jsonb_array_elements(p_receipts) LOOP
    INSERT INTO public.petty_cash_receipts(
      liquidation_id, vendor, receipt_number, receipt_date, description, amount,
      file_name, file_path, mime_type, file_size, override_reason, created_by
    ) VALUES (
      liquidation_id, btrim(item ->> 'vendor'), NULLIF(btrim(item ->> 'receiptNumber'), ''),
      (item ->> 'receiptDate')::date, btrim(item ->> 'description'), (item ->> 'amount')::numeric,
      item ->> 'fileName', item ->> 'filePath', COALESCE(NULLIF(item ->> 'mimeType', ''), 'application/octet-stream'),
      COALESCE((item ->> 'fileSize')::bigint, 0), NULLIF(btrim(item ->> 'overrideReason'), ''), caller
    );
  END LOOP;

  UPDATE public.petty_cash_requests
  SET status = 'pending_department_settlement',
      updated_at = now()
  WHERE id = request.id;

  SELECT COALESCE(full_name, 'Staff') INTO v_actor_name FROM public.profiles WHERE id = caller;
  SELECT t.title, t.linked_project_id INTO v_task_title, v_project_id
  FROM public.tasks t
  WHERE t.id = request.task_id;

  INSERT INTO public.notifications(
    user_id, type, title, message, task_id, task_title, project_id, org_id,
    actor_id, actor_name, work_node_id, financial_record_id, financial_record_type
  )
  SELECT acc.id,
         'petty_cash_liquidation_department_review',
         'Expense liquidation ready for settlement',
         format('%s submitted ₱%s in receipts%s for "%s". Open Settlements to verify and settle.',
           v_actor_name,
           to_char(p_declared_spent, 'FM999,999,990.00'),
           CASE WHEN v_returned > 0
             THEN format(' and ₱%s unused cash return', to_char(v_returned, 'FM999,999,990.00'))
             ELSE ''
           END,
           COALESCE(v_task_title, request.purpose, 'Funded work')
         ),
         request.task_id, v_task_title, v_project_id, request.org_id,
         caller, v_actor_name, request.subtask_id, liquidation_id, 'petty_cash_liquidation'
  FROM public.profiles acc
  WHERE acc.org_id = request.org_id
    AND acc.is_active = true
    AND public.is_department_accounting_staff(request.org_id, acc.id)
    AND public.has_permission(acc.id, 'accounting.settle_liquidation')
    AND acc.id IS DISTINCT FROM caller
    AND acc.id IS DISTINCT FROM request.requester_id
    AND acc.id IS DISTINCT FROM request.cash_recipient_id
    AND acc.id IS DISTINCT FROM request.task_leader_id;

  IF v_is_late THEN
    INSERT INTO public.notifications(
      user_id, type, title, message, task_id, task_title, project_id, org_id,
      actor_id, actor_name, work_node_id, financial_record_id, financial_record_type
    )
    SELECT approver_id,
           'petty_cash_liquidation_department_review',
           'Late expense liquidation needs Head authorization',
           format('%s submitted a late liquidation (₱%s spent%s) for "%s". Authorize before Accounting settles.',
             v_actor_name,
             to_char(p_declared_spent, 'FM999,999,990.00'),
             CASE WHEN v_returned > 0
               THEN format(', ₱%s return', to_char(v_returned, 'FM999,999,990.00'))
               ELSE ''
             END,
             COALESCE(v_task_title, request.purpose, 'Funded work')
           ),
           request.task_id, v_task_title, v_project_id, request.org_id,
           caller, v_actor_name, request.subtask_id, liquidation_id, 'petty_cash_liquidation'
    FROM public.organization_approver_ids(request.org_id) approver_id
    WHERE approver_id IS DISTINCT FROM caller;
  END IF;

  RETURN liquidation_id;
END;
$$;

-- 11. Expose synced monetary thresholds & sync audit metadata in eflow_budget.legacy_summary
CREATE OR REPLACE FUNCTION eflow_budget.legacy_summary(p_org_id uuid, p_fiscal_year integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  budget public.department_fiscal_budgets;
  committed numeric := 0;
  spent numeric := 0;
  purged_committed numeric := 0;
  purged_spent numeric := 0;
  petty_reserved numeric := 0;
  released_today numeric := 0;
  scheduled_today numeric := 0;
  v_sync_by_name text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.can_view_department_budget(p_org_id, auth.uid()) THEN
    RAISE EXCEPTION 'Budget access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO budget
  FROM public.department_fiscal_budgets
  WHERE org_id = p_org_id AND fiscal_year = p_fiscal_year;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF budget.last_workflow_threshold_sync_by IS NOT NULL THEN
    SELECT full_name INTO v_sync_by_name FROM public.profiles WHERE id = budget.last_workflow_threshold_sync_by;
  END IF;

  SELECT COALESCE(sum(committed_amount), 0), COALESCE(sum(spent_amount), 0)
  INTO purged_committed, purged_spent
  FROM public.fiscal_budget_purged_totals
  WHERE fiscal_budget_id = budget.id AND scope = 'budget';

  SELECT COALESCE(sum(amount), 0) + purged_committed
  INTO committed
  FROM public.budget_commitments
  WHERE fiscal_budget_id = budget.id AND status = 'active';

  SELECT COALESCE(sum(actual_spent), 0) + purged_spent
  INTO spent
  FROM public.petty_cash_requests
  WHERE fiscal_budget_id = budget.id AND status = 'settled';

  SELECT COALESCE(sum(CASE WHEN status = 'settled' THEN 0 ELSE GREATEST(COALESCE(approved_amount, 0) - COALESCE(actual_spent, 0) - COALESCE(returned_amount, 0), 0) END), 0)
  INTO petty_reserved
  FROM public.petty_cash_requests
  WHERE fiscal_budget_id = budget.id
    AND status IN ('approved','scheduled_for_release','partially_released','released','liquidation_submitted','pending_leader_liquidation_review','pending_department_settlement','changes_requested','overdue_liquidation');

  SELECT COALESCE(sum(amount), 0) INTO released_today
  FROM public.petty_cash_releases
  WHERE org_id = p_org_id AND COALESCE(released_at::date, scheduled_date) = (now() AT TIME ZONE 'Asia/Manila')::date AND status = 'released';

  SELECT COALESCE(sum(amount), 0) INTO scheduled_today
  FROM public.petty_cash_releases
  WHERE org_id = p_org_id AND scheduled_date = (now() AT TIME ZONE 'Asia/Manila')::date AND status = 'scheduled';

  RETURN jsonb_build_object(
    'id', budget.id,
    'orgId', budget.org_id,
    'fiscalYear', budget.fiscal_year,
    'status', budget.status,
    'approvedAmount', budget.approved_amount,
    'committedAmount', committed,
    'spentAmount', spent,
    'availableAmount', GREATEST(0, budget.approved_amount - committed),
    'commitmentRemaining', GREATEST(0, committed - spent),
    'dailyPettyCashReleaseLimit', budget.daily_petty_cash_release_limit,
    'perReceiptLimit', budget.per_receipt_limit,
    'liquidationDueDays', budget.liquidation_due_days,
    'allowReceiptLimitOverride', budget.allow_receipt_limit_override,
    'releasedToday', released_today,
    'scheduledToday', scheduled_today,
    'dailyReleaseRemaining', GREATEST(0, budget.daily_petty_cash_release_limit - released_today - scheduled_today),
    'pettyCashLimit', budget.petty_cash_limit,
    'pettyCashRequestLimit', budget.per_receipt_limit,
    'pettyCashReserved', petty_reserved,
    'pettyCashSpent', spent,
    'pettyCashAvailable', GREATEST(0, budget.petty_cash_limit - released_today - scheduled_today),
    'underutilizationThreshold', budget.underutilization_threshold,
    'notes', budget.notes,
    'approvalFlowThresholds', CASE
      WHEN budget.status = 'draft' AND COALESCE(budget.approval_flow_thresholds, '{}'::jsonb) = '{}'::jsonb
        THEN public.wf_published_monetary_thresholds_map()
      ELSE COALESCE(budget.approval_flow_thresholds, '{}'::jsonb)
    END,
    'lastWorkflowThresholdSyncAt', budget.last_workflow_threshold_sync_at,
    'lastWorkflowThresholdSyncBy', budget.last_workflow_threshold_sync_by,
    'lastWorkflowThresholdSyncByName', v_sync_by_name,
    'lastWorkflowThresholdSyncSummary', budget.last_workflow_threshold_sync_summary,
    'lockedAt', budget.locked_at,
    'updatedAt', budget.updated_at
  );
END;
$$;

-- 12. Harden eflow_budget.save_sections (Rule 6 locked immutability + unlocked bi-directional sync)
CREATE OR REPLACE FUNCTION eflow_budget.save_sections(
  p_org_id uuid,
  p_fiscal_year integer,
  p_sections jsonb,
  p_expected_version integer,
  p_reason text,
  p_settings jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  b public.department_fiscal_budgets;
  row jsonb;
  parent jsonb;
  parent_key text;
  seen text[];
  total numeric := 0;
  before_rows jsonb;
  existing_account public.office_budget_sections;
  proposed jsonb;
  sources jsonb;
  minimum_amount numeric;
  entry jsonb;
  prior_entry jsonb;
  prior_schedule jsonb;
  schedule jsonb;
  old_account public.office_budget_sections;
  due date;
  held numeric;
  normalized jsonb := '[]'::jsonb;
  lines jsonb := '[]'::jsonb;
  adjustment_id uuid;
  row_amount numeric;
  row_hold numeric;
  v_petty_cap numeric;
  v_receipt_cap numeric;
  v_due_days integer;
  v_allow_override boolean;
  v_incoming_thresholds jsonb;
  v_sync_thresholds boolean := false;
BEGIN
  IF caller IS NULL OR NOT public.is_department_budget_head(p_org_id, caller) THEN
    RAISE EXCEPTION 'Only the office Head can prepare or readjust this budget' USING ERRCODE = '42501';
  END IF;
  IF p_fiscal_year IS NULL OR p_fiscal_year NOT BETWEEN 2000 AND 2200 OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'Invalid fiscal year or section version' USING ERRCODE = '22023';
  END IF;
  IF p_sections IS NULL OR jsonb_typeof(p_sections) <> 'array' OR jsonb_array_length(p_sections) > 250 THEN
    RAISE EXCEPTION 'Use a valid list of at most 250 budget sections' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(p_sections)) <> (SELECT count(DISTINCT value->>'id') FROM jsonb_array_elements(p_sections)) THEN
    RAISE EXCEPTION 'Account IDs must be unique' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_org_id::text || ':' || p_fiscal_year::text, 0));
  SELECT * INTO b FROM public.department_fiscal_budgets WHERE org_id = p_org_id AND fiscal_year = p_fiscal_year FOR UPDATE;
  IF b.id IS NOT NULL AND b.sections_version <> p_expected_version THEN
    RAISE EXCEPTION 'The budget changed. Refresh and review the latest sections before saving' USING ERRCODE = '40001';
  END IF;
  IF b.id IS NULL AND p_expected_version <> 0 THEN
    RAISE EXCEPTION 'Refresh the budget before saving' USING ERRCODE = '40001';
  END IF;
  IF b.status = 'closed' THEN
    RAISE EXCEPTION 'This fiscal year is closed' USING ERRCODE = '22023';
  END IF;
  IF b.status = 'locked' THEN
    PERFORM eflow_budget.assert_readjustment_allowed(p_org_id);
  END IF;
  IF b.status = 'locked' AND NULLIF(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'A reason and authority reference are required for a locked budget adjustment' USING ERRCODE = '22023';
  END IF;
  IF p_settings->>'threshold' IS NULL OR (p_settings->>'threshold')::numeric NOT BETWEEN 0 AND 100 OR (p_settings->>'threshold')::numeric <> round((p_settings->>'threshold')::numeric, 2) THEN
    RAISE EXCEPTION 'Enter a Q4 target from 0 to 100 percent.' USING ERRCODE = '22023';
  END IF;

  v_petty_cap := COALESCE(
    NULLIF(p_settings->>'pettyCashLimit', '')::numeric,
    NULLIF(p_settings->>'dailyReleaseLimit', '')::numeric,
    b.petty_cash_limit,
    30000.00
  );
  v_receipt_cap := COALESCE(NULLIF(p_settings->>'perReceiptLimit', '')::numeric, b.per_receipt_limit, 5000.00);
  v_due_days := COALESCE(NULLIF(p_settings->>'liquidationDueDays', '')::integer, b.liquidation_due_days, 15);
  v_allow_override := COALESCE((p_settings->>'allowReceiptOverride')::boolean, b.allow_receipt_limit_override, false);

  -- Rule 6: Locked Office Budget strictly forbids changing monetary limits or approval thresholds (no silent drop!)
  IF b.status = 'locked' THEN
    IF round(v_petty_cap, 2) IS DISTINCT FROM round(COALESCE(b.petty_cash_limit, 30000.00), 2)
       OR round(v_receipt_cap, 2) IS DISTINCT FROM round(COALESCE(b.per_receipt_limit, 5000.00), 2)
       OR v_due_days IS DISTINCT FROM COALESCE(b.liquidation_due_days, 15)
       OR v_allow_override IS DISTINCT FROM COALESCE(b.allow_receipt_limit_override, false)
       OR (p_settings ? 'approvalFlowThresholds'
           AND (p_settings->'approvalFlowThresholds') IS DISTINCT FROM COALESCE(b.approval_flow_thresholds, '{}'::jsonb)) THEN
      RAISE EXCEPTION 'Financial limits and approval thresholds cannot be changed while the FY % Office Budget is locked.', p_fiscal_year
        USING ERRCODE = '42501';
    END IF;
  END IF;

  FOR row IN SELECT value FROM jsonb_array_elements(p_sections) LOOP
    IF COALESCE((row->>'retired')::boolean, false) THEN CONTINUE; END IF;
    schedule := COALESCE(row->'releaseSchedule', '[]'::jsonb);
    IF jsonb_typeof(schedule) <> 'array' OR jsonb_array_length(schedule) > 100 THEN RAISE EXCEPTION 'Use up to 100 scheduled releases per account.' USING ERRCODE = '22023'; END IF;
    IF (SELECT count(*) FROM jsonb_array_elements(schedule)) <> (SELECT count(DISTINCT x->>'id') FROM jsonb_array_elements(schedule) x) THEN RAISE EXCEPTION 'Each scheduled release needs a unique ID.' USING ERRCODE = '22023'; END IF;
    SELECT * INTO old_account FROM public.office_budget_sections WHERE id = (row->>'id')::uuid AND fiscal_budget_id = b.id;
    prior_schedule := COALESCE(old_account.release_schedule, '[]'::jsonb);
    held := 0;
    FOR entry IN SELECT value FROM jsonb_array_elements(schedule) LOOP
      PERFORM (entry->>'id')::uuid;
      IF NULLIF(entry->>'id', '') IS NULL OR COALESCE(entry->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION 'Choose a date for every scheduled release.' USING ERRCODE = '22023'; END IF;
      due := (entry->>'date')::date;
      IF extract(year FROM due) <> p_fiscal_year THEN RAISE EXCEPTION 'Release dates must be within fiscal year %.', p_fiscal_year USING ERRCODE = '22023'; END IF;
      IF (entry->>'amount') IS NULL OR (entry->>'amount')::numeric <= 0 OR (entry->>'amount')::numeric > 90000000000 OR (entry->>'amount')::numeric <> round((entry->>'amount')::numeric, 2) THEN RAISE EXCEPTION 'Enter a positive release amount in pesos and cents.' USING ERRCODE = '22023'; END IF;
      IF entry->>'status' NOT IN ('pending', 'confirmed') OR entry->>'status' IS NULL THEN RAISE EXCEPTION 'Invalid release status.' USING ERRCODE = '22023'; END IF;
      SELECT value INTO prior_entry FROM jsonb_array_elements(prior_schedule) WHERE value->>'id' = entry->>'id';
      IF entry->>'status' = 'confirmed' OR prior_entry->>'status' = 'confirmed' THEN
        IF prior_entry IS NULL OR prior_entry <> entry THEN RAISE EXCEPTION 'Only Accounting can confirm a release. Confirmed releases cannot be edited.' USING ERRCODE = '42501'; END IF;
      ELSE
        IF entry ?| ARRAY['confirmedAt', 'confirmedBy', 'confirmedByName'] THEN RAISE EXCEPTION 'Only Accounting can record release confirmation.' USING ERRCODE = '42501'; END IF;
        held := held + (entry->>'amount')::numeric;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(prior_schedule) e WHERE e->>'status' = 'confirmed' AND NOT schedule @> jsonb_build_array(e)) THEN RAISE EXCEPTION 'Confirmed releases must remain in the history.' USING ERRCODE = '22023'; END IF;
    IF (SELECT COALESCE(sum((e->>'amount')::numeric), 0) FROM jsonb_array_elements(schedule) e) > (row->>'amount')::numeric THEN RAISE EXCEPTION 'Scheduled releases exceed the budget for "%".', row->>'name' USING ERRCODE = '23514'; END IF;
    IF b.status = 'locked' AND held < COALESCE(old_account.held_amount, 0) THEN RAISE EXCEPTION 'Scheduled money becomes available on its release date. You can change release dates without reducing the pending total.' USING ERRCODE = '42501'; END IF;
    row := jsonb_set(jsonb_set(row, '{heldAmount}', to_jsonb(held)), '{releaseSchedule}', schedule);
    normalized := normalized || jsonb_build_array(row);
  END LOOP;
  IF b.status = 'locked' AND EXISTS (SELECT 1 FROM public.office_budget_sections a WHERE a.fiscal_budget_id = b.id AND NOT a.retired AND (a.held_amount > 0 OR jsonb_array_length(a.release_schedule) > 0) AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(normalized) x WHERE x->>'id' = a.id::text)) THEN RAISE EXCEPTION 'Keep accounts with pending or confirmed releases in the budget.' USING ERRCODE = '22023'; END IF;
  p_sections := normalized;

  FOR row IN SELECT value FROM jsonb_array_elements(p_sections) LOOP
    IF COALESCE((row->>'retired')::boolean, false) THEN CONTINUE; END IF;
    IF NULLIF(row->>'id', '') IS NULL OR NULLIF(btrim(row->>'name'), '') IS NULL OR length(btrim(row->>'name')) > 200 THEN
      RAISE EXCEPTION 'Give every account a valid ID and name' USING ERRCODE = '22023';
    END IF;
    PERFORM (row->>'id')::uuid;
    IF EXISTS (SELECT 1 FROM public.office_budget_sections s WHERE s.id = (row->>'id')::uuid AND s.fiscal_budget_id IS DISTINCT FROM b.id) THEN
      RAISE EXCEPTION 'Section belongs to another budget' USING ERRCODE = '42501';
    END IF;
    row_amount := (row->>'amount')::numeric;
    row_hold := (row->>'heldAmount')::numeric;
    IF row_amount IS NULL OR row_hold IS NULL OR row_amount < 0 OR row_hold < 0 OR row_hold > row_amount
      OR row_amount <> round(row_amount, 2) OR row_hold <> round(row_hold, 2) OR row_amount > 90000000000 THEN
      RAISE EXCEPTION 'Use valid non-negative amounts in cents; held money cannot exceed the amount' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_sections) c WHERE c->>'parentId' = row->>'id' AND NOT COALESCE((c->>'retired')::boolean, false)) THEN
      IF row_amount <> 0 OR row_hold <> 0 THEN RAISE EXCEPTION 'Detailed sections get their subtotal from their children' USING ERRCODE = '22023'; END IF;
    ELSE
      IF b.status = 'locked' AND row_amount <= 0 THEN
        RAISE EXCEPTION 'Enter an amount greater than zero for "%".', btrim(row->>'name') USING ERRCODE = '22023';
      END IF;
      total := total + row_amount;
      lines := lines || jsonb_build_array(jsonb_build_object(
        'expenseClass', btrim(row->>'name'), 'category', btrim(row->>'name'),
        'particular', btrim(row->>'name'), 'quantity', 1, 'unit', 'authority',
        'unitCost', row_amount, 'amount', row_amount,
        'fundSource', 'Office appropriation', 'position', COALESCE((row->>'position')::integer, 0)
      ));
    END IF;
    seen := ARRAY[row->>'id'];
    parent_key := NULLIF(row->>'parentId', '');
    WHILE parent_key IS NOT NULL LOOP
      IF parent_key = ANY(seen) OR cardinality(seen) >= 6 THEN RAISE EXCEPTION 'Sections must form a tree of at most six levels' USING ERRCODE = '22023'; END IF;
      SELECT value INTO parent FROM jsonb_array_elements(p_sections) WHERE value->>'id' = parent_key AND NOT COALESCE((value->>'retired')::boolean, false);
      IF parent IS NULL THEN RAISE EXCEPTION 'Choose an existing active parent account' USING ERRCODE = '22023'; END IF;
      seen := array_append(seen, parent_key);
      parent_key := NULLIF(parent->>'parentId', '');
    END LOOP;
  END LOOP;

  IF b.id IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s.position, s.id), '[]'::jsonb) INTO before_rows
    FROM public.office_budget_sections s WHERE s.fiscal_budget_id = b.id;
  ELSE
    before_rows := '[]'::jsonb;
  END IF;

  IF b.status = 'locked' THEN
    FOR existing_account IN SELECT * FROM public.office_budget_sections WHERE fiscal_budget_id = b.id AND NOT retired LOOP
      sources := eflow_budget.account_reservations(existing_account.id);
      SELECT COALESCE(sum((x->>'amount')::numeric), 0) INTO minimum_amount FROM jsonb_array_elements(sources) x;
      IF minimum_amount > 0 THEN
        SELECT value INTO proposed FROM jsonb_array_elements(p_sections) WHERE value->>'id' = existing_account.id::text AND NOT COALESCE((value->>'retired')::boolean, false);
        IF proposed IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_sections) x WHERE x->>'parentId' = existing_account.id::text AND NOT COALESCE((x->>'retired')::boolean, false)) THEN
          row_amount := 0; row_hold := 0;
        ELSE
          row_amount := (proposed->>'amount')::numeric; row_hold := (proposed->>'heldAmount')::numeric;
        END IF;
        IF row_amount - row_hold < minimum_amount THEN
          RAISE EXCEPTION 'Cannot reduce "%" to PHP %. The minimum allowed is PHP %.',
            existing_account.name,
            to_char(row_amount, 'FM999G999G999G990D00'),
            to_char(minimum_amount + row_hold, 'FM999G999G999G990D00')
            USING ERRCODE = '23514',
              DETAIL = jsonb_build_object('kind', 'budget_account_protected', 'account', existing_account.name, 'entered', row_amount, 'minimum', minimum_amount + row_hold, 'sources', sources)::text;
        END IF;
      END IF;
    END LOOP;
    IF eflow_budget.normalized_accounts(before_rows) = eflow_budget.normalized_accounts(p_sections)
       AND b.underutilization_threshold = (p_settings->>'threshold')::numeric THEN
      RAISE EXCEPTION 'No account changes to save.' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF b.id IS NULL OR b.status = 'draft' THEN
    IF jsonb_array_length(lines) = 0 THEN
      lines := jsonb_build_array(jsonb_build_object('expenseClass', 'Draft', 'category', 'Unallocated', 'particular', 'Empty draft', 'amount', 0, 'quantity', 1, 'unitCost', 0, 'fundSource', 'Office appropriation'));
    END IF;
    b.id := public.save_department_fiscal_budget_v2(
      p_org_id, p_fiscal_year,
      v_petty_cap, v_receipt_cap,
      v_due_days, v_allow_override,
      (p_settings->>'threshold')::numeric, p_settings->>'notes', lines
    );
    UPDATE public.office_budget_sections SET retired = true, updated_at = now() WHERE fiscal_budget_id = b.id;

    -- Save & bi-directionally sync Approval Flow thresholds when unlocked (draft)
    IF p_settings ? 'approvalFlowThresholds' AND jsonb_typeof(p_settings->'approvalFlowThresholds') = 'object' THEN
      v_incoming_thresholds := p_settings->'approvalFlowThresholds';
      UPDATE public.department_fiscal_budgets
      SET approval_flow_thresholds = v_incoming_thresholds,
          updated_at = now()
      WHERE id = b.id;
      v_sync_thresholds := true;
    END IF;
  ELSE
    UPDATE public.office_budget_sections SET retired = true, updated_at = now() WHERE fiscal_budget_id = b.id;
  END IF;

  FOR row IN SELECT value FROM jsonb_array_elements(p_sections) LOOP
    IF COALESCE((row->>'retired')::boolean, false) THEN CONTINUE; END IF;
    INSERT INTO public.office_budget_sections(id, fiscal_budget_id, parent_id, name, account_code, amount, held_amount, release_schedule, position, created_by)
    VALUES ((row->>'id')::uuid, b.id, NULLIF(row->>'parentId', '')::uuid, btrim(row->>'name'), NULLIF(btrim(row->>'accountCode'), ''),
      (row->>'amount')::numeric, (row->>'heldAmount')::numeric, row->'releaseSchedule', COALESCE((row->>'position')::integer, 0), caller)
    ON CONFLICT (id) DO UPDATE SET
      parent_id = excluded.parent_id, name = excluded.name, account_code = excluded.account_code,
      amount = excluded.amount, held_amount = excluded.held_amount, release_schedule = excluded.release_schedule,
      position = excluded.position, retired = false, updated_at = now();
  END LOOP;

  IF b.status = 'locked' AND total <> b.approved_amount THEN
    adjustment_id := public.adjust_department_fiscal_budget(b.id, total, p_reason, NULL);
  END IF;

  UPDATE public.department_fiscal_budgets
  SET sections_version = sections_version + 1,
      underutilization_threshold = (p_settings->>'threshold')::numeric,
      updated_at = now()
  WHERE id = b.id;

  IF v_sync_thresholds THEN
    PERFORM set_config('app.wf_internal_call', '1', true);
    PERFORM public.wf_sync_thresholds_from_budget(b.id, caller);
    PERFORM set_config('app.wf_internal_call', '', true);
  END IF;

  IF b.status = 'locked' THEN
    INSERT INTO public.budget_ledger_entries(fiscal_budget_id, org_id, entry_type, amount, description, actor_id, reason, metadata, created_at)
    VALUES (
      b.id, p_org_id, 'budget_adjusted', 0, 'Budget sections / holds adjusted: ' || btrim(p_reason), caller, btrim(p_reason),
      jsonb_build_object(
        'beforeSections', before_rows, 'afterSections', p_sections,
        'beforeQ4Target', b.underutilization_threshold, 'afterQ4Target', (p_settings->>'threshold')::numeric,
        'before', b.approved_amount, 'after', total, 'adjustmentId', adjustment_id,
        'actorName', (SELECT full_name FROM public.profiles WHERE id = caller)
      ),
      clock_timestamp()
    );
  END IF;

  INSERT INTO public.audit_events(actor_id, actor_name, entity_type, entity_id, action, before_data, after_data, reason, org_id)
  SELECT caller, COALESCE(full_name, 'Head'), 'department_budget', b.id::text, 'department_budget.sections_saved',
    jsonb_build_object('sections', before_rows), jsonb_build_object('sections', p_sections, 'total', total), NULLIF(btrim(p_reason), ''), p_org_id
  FROM public.profiles WHERE id = caller;

  RETURN b.id;
END;
$$;

-- 13. Snapshot published monetary workflow thresholds onto department_fiscal_budgets on Lock
CREATE OR REPLACE FUNCTION public.lock_department_fiscal_budget(p_budget_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  caller uuid := auth.uid();
  budget public.department_fiscal_budgets;
  v_frozen_thresholds jsonb;
BEGIN
  SELECT * INTO budget FROM public.department_fiscal_budgets WHERE id = p_budget_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Annual budget not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT public.is_department_budget_head(budget.org_id, caller) THEN RAISE EXCEPTION 'Only the Department Head can lock this budget' USING ERRCODE = '42501'; END IF;
  IF budget.status <> 'draft' THEN RAISE EXCEPTION 'This annual budget is already locked' USING ERRCODE = '22023'; END IF;
  IF budget.approved_amount <= 0 THEN RAISE EXCEPTION 'The annual budget total must be greater than zero' USING ERRCODE = '22023'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.office_budget_sections s
    WHERE s.fiscal_budget_id = budget.id AND NOT s.retired AND s.amount <= 0
      AND NOT EXISTS (
        SELECT 1 FROM public.office_budget_sections child
        WHERE child.fiscal_budget_id = budget.id AND child.parent_id = s.id AND NOT child.retired
      )
  ) OR (
    NOT EXISTS (SELECT 1 FROM public.office_budget_sections s WHERE s.fiscal_budget_id = budget.id AND NOT s.retired)
    AND EXISTS (SELECT 1 FROM public.department_budget_lines line WHERE line.fiscal_budget_id = budget.id AND line.approved_amount <= 0)
  ) THEN
    RAISE EXCEPTION 'Every budget amount must be greater than zero. Fill in or remove zero-amount rows before locking.' USING ERRCODE = '22023';
  END IF;

  v_frozen_thresholds := public.wf_published_monetary_thresholds_map();

  UPDATE public.department_fiscal_budgets
  SET status = 'locked',
      approval_flow_thresholds = v_frozen_thresholds,
      locked_by = caller,
      locked_at = now(),
      updated_at = now()
  WHERE id = p_budget_id;

  INSERT INTO public.budget_ledger_entries(fiscal_budget_id, org_id, entry_type, amount, description, actor_id)
  VALUES (budget.id, budget.org_id, 'budget_locked', budget.approved_amount, 'Annual department budget locked (money thresholds frozen)', caller);

  INSERT INTO public.audit_events(actor_id, actor_name, entity_type, entity_id, action, after_data, org_id)
  SELECT caller, COALESCE(full_name, 'Department Head'), 'department_budget', budget.id::text,
    'department_budget.locked',
    jsonb_build_object(
      'fiscalYear', budget.fiscal_year,
      'amount', budget.approved_amount,
      'pettyCashLimit', budget.petty_cash_limit,
      'perReceiptLimit', budget.per_receipt_limit,
      'approvalFlowThresholds', v_frozen_thresholds
    ),
    budget.org_id
  FROM public.profiles WHERE id = caller;
END;
$$;

-- Grant execute to authenticated on read-only monetary lock helpers
-- (Explicit REVOKE FROM PUBLIC/anon statements live in 20261202023000_relax_petty_cash_cap_constraints_and_revoke_internal_privs.sql;
--  all functions above also enforce auth.uid() / app.wf_internal_call guards directly in PL/pgSQL.)
GRANT EXECUTE ON FUNCTION public.wf_budget_monetary_lock_status() TO authenticated;
GRANT EXECUTE ON FUNCTION public.wf_extract_monetary_signature(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.wf_extract_version_thresholds(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.wf_published_monetary_thresholds_map() TO authenticated;
