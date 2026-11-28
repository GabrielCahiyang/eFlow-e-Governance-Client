-- Comprehensive 100-Point Multi-Factor Workload Algorithm + Calendar Day Overload Fix
-- 1. Fixes ERROR 42883: function eflow_schedule.calendar_day(date) does not exist
--    by adding immutable date and timestamptz overloads.
-- 2. Upgrades workload_threshold_settings to a 100-point capacity scale:
--    - Active Project Lead: 40.0 pts (+ project scale modifier for large active projects)
--    - Planning / On-Hold Project Lead: 20.0 pts
--    - Project Team Member (non-lead): 3.0 pts (+2.0 pts if granted can_edit)
--    - Task Lead: 5.0 pts (× priority × status factor)
--    - Task Member / Contributor: 2.0 pts (× priority × status factor)
--    - Subtask Lead: 3.0 pts (1.5 pts if already parent Task Lead; × priority × status factor)
--    - Subtask Member / Contributor: 1.0 pt (× priority × status factor)
--    - Pending Review: 3.0 pts
--    - Deadline Risk (Asia/Manila PHT): Overdue +6.0 pts (7+ days overdue +9.0 pts), Due Soon +3.0 pts
--    - Context-Switching Penalty: +3.0 pts per concurrent open project beyond 2
--    - Thresholds: Balanced < 70.0 pts, Heavy 70.0–99.9 pts, Overloaded >= 100.0 pts (100% capacity)

-- ─── 1. Calendar Day Overloads (Fixes 42883 on subtasks.due_date::date) ───────

CREATE OR REPLACE FUNCTION eflow_schedule.calendar_day(value date)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
  SELECT value;
$function$;

CREATE OR REPLACE FUNCTION eflow_schedule.calendar_day(value timestamptz)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN value IS NULL THEN NULL
    ELSE (value AT TIME ZONE 'Asia/Manila')::date
  END;
$function$;

-- ─── 2. Multi-Factor Modifiers (Single Source of Truth) ───────────────────────

CREATE OR REPLACE FUNCTION eflow_project.workload_priority_multiplier(p_priority text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
  SELECT CASE lower(btrim(COALESCE(p_priority, '')))
    WHEN 'urgent' THEN 1.4::numeric
    WHEN 'critical' THEN 1.4::numeric
    WHEN 'high' THEN 1.2::numeric
    WHEN 'low' THEN 0.8::numeric
    ELSE 1.0::numeric
  END;
$function$;

CREATE OR REPLACE FUNCTION eflow_project.workload_status_factor(p_status text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
  SELECT CASE lower(btrim(COALESCE(p_status, '')))
    WHEN 'for_review' THEN 0.5::numeric
    WHEN 'changes_requested' THEN 1.15::numeric
    ELSE 1.0::numeric
  END;
$function$;

-- ─── 3. Widen Settings Columns & Defaults to 100-Point Scale ──────────────────

ALTER TABLE public.workload_threshold_settings
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_heavy_points_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_active_project_lead_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_planning_project_lead_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_task_lead_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_task_contributor_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_subtask_lead_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_subtask_contributor_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_pending_review_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_overdue_penalty_check,
  DROP CONSTRAINT IF EXISTS workload_threshold_settings_weight_due_soon_penalty_check;

ALTER TABLE public.workload_threshold_settings
  ALTER COLUMN heavy_points TYPE numeric(6,1),
  ALTER COLUMN heavy_points SET DEFAULT 70.0,
  ALTER COLUMN overload_points TYPE numeric(6,1),
  ALTER COLUMN overload_points SET DEFAULT 100.0,
  ALTER COLUMN max_active_project_leads SET DEFAULT 3,
  ALTER COLUMN max_active_task_leads SET DEFAULT 10,
  ALTER COLUMN max_overdue_items SET DEFAULT 3,
  ALTER COLUMN weight_active_project_lead TYPE numeric(5,1),
  ALTER COLUMN weight_active_project_lead SET DEFAULT 40.0,
  ALTER COLUMN weight_planning_project_lead TYPE numeric(5,1),
  ALTER COLUMN weight_planning_project_lead SET DEFAULT 20.0,
  ALTER COLUMN weight_task_lead TYPE numeric(5,1),
  ALTER COLUMN weight_task_lead SET DEFAULT 5.0,
  ALTER COLUMN weight_task_contributor TYPE numeric(5,1),
  ALTER COLUMN weight_task_contributor SET DEFAULT 2.0,
  ALTER COLUMN weight_subtask_lead TYPE numeric(5,1),
  ALTER COLUMN weight_subtask_lead SET DEFAULT 3.0,
  ALTER COLUMN weight_subtask_contributor TYPE numeric(5,1),
  ALTER COLUMN weight_subtask_contributor SET DEFAULT 1.0,
  ALTER COLUMN weight_pending_review TYPE numeric(5,1),
  ALTER COLUMN weight_pending_review SET DEFAULT 3.0,
  ALTER COLUMN weight_overdue_penalty TYPE numeric(5,1),
  ALTER COLUMN weight_overdue_penalty SET DEFAULT 6.0,
  ALTER COLUMN weight_due_soon_penalty TYPE numeric(5,1),
  ALTER COLUMN weight_due_soon_penalty SET DEFAULT 3.0;

ALTER TABLE public.workload_threshold_settings
  ADD COLUMN IF NOT EXISTS weight_project_member numeric(5,1) NOT NULL DEFAULT 3.0;

ALTER TABLE public.workload_threshold_settings
  ADD CONSTRAINT workload_threshold_settings_heavy_points_check
    CHECK (heavy_points >= 1.0 AND heavy_points <= 500.0),
  ADD CONSTRAINT workload_threshold_settings_check
    CHECK (overload_points > heavy_points AND overload_points <= 1000.0),
  ADD CONSTRAINT workload_threshold_settings_weight_active_project_lead_check
    CHECK (weight_active_project_lead >= 0.5 AND weight_active_project_lead <= 100.0),
  ADD CONSTRAINT workload_threshold_settings_weight_planning_project_lead_check
    CHECK (weight_planning_project_lead >= 0.0 AND weight_planning_project_lead <= 100.0),
  ADD CONSTRAINT workload_threshold_settings_weight_project_member_check
    CHECK (weight_project_member >= 0.0 AND weight_project_member <= 50.0),
  ADD CONSTRAINT workload_threshold_settings_weight_task_lead_check
    CHECK (weight_task_lead >= 0.5 AND weight_task_lead <= 100.0),
  ADD CONSTRAINT workload_threshold_settings_weight_task_contributor_check
    CHECK (weight_task_contributor >= 0.0 AND weight_task_contributor <= 100.0),
  ADD CONSTRAINT workload_threshold_settings_weight_subtask_lead_check
    CHECK (weight_subtask_lead >= 0.0 AND weight_subtask_lead <= 100.0),
  ADD CONSTRAINT workload_threshold_settings_weight_subtask_contributor_check
    CHECK (weight_subtask_contributor >= 0.0 AND weight_subtask_contributor <= 100.0),
  ADD CONSTRAINT workload_threshold_settings_weight_pending_review_check
    CHECK (weight_pending_review >= 0.0 AND weight_pending_review <= 50.0),
  ADD CONSTRAINT workload_threshold_settings_weight_overdue_penalty_check
    CHECK (weight_overdue_penalty >= 0.0 AND weight_overdue_penalty <= 50.0),
  ADD CONSTRAINT workload_threshold_settings_weight_due_soon_penalty_check
    CHECK (weight_due_soon_penalty >= 0.0 AND weight_due_soon_penalty <= 50.0);

-- Upgrade untouched factory-default global row to the 100-point scale
UPDATE public.workload_threshold_settings
SET heavy_points = 70.0,
    overload_points = 100.0,
    max_active_project_leads = 3,
    max_active_task_leads = 10,
    max_overdue_items = 3,
    weight_active_project_lead = 40.0,
    weight_planning_project_lead = 20.0,
    weight_project_member = 3.0,
    weight_task_lead = 5.0,
    weight_task_contributor = 2.0,
    weight_subtask_lead = 3.0,
    weight_subtask_contributor = 1.0,
    weight_pending_review = 3.0,
    weight_overdue_penalty = 6.0,
    weight_due_soon_penalty = 3.0,
    updated_at = now()
WHERE org_id IS NULL
  AND updated_by IS NULL
  AND heavy_points = 8.0
  AND overload_points = 12.0;

CREATE INDEX IF NOT EXISTS idx_project_office_members_user_office
  ON public.project_office_members (user_id, project_office_id);

-- ─── 4. Updated Settings Resolution & Maintenance RPCs ────────────────────────

CREATE OR REPLACE FUNCTION eflow_project.resolve_workload_settings(p_org_id uuid DEFAULT NULL::uuid)
RETURNS public.workload_threshold_settings
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_row public.workload_threshold_settings;
BEGIN
  IF p_org_id IS NOT NULL THEN
    SELECT * INTO v_row
    FROM public.workload_threshold_settings
    WHERE org_id = p_org_id
    LIMIT 1;
    IF FOUND THEN
      RETURN v_row;
    END IF;
  END IF;

  SELECT * INTO v_row
  FROM public.workload_threshold_settings
  WHERE org_id IS NULL
  LIMIT 1;
  IF FOUND THEN
    RETURN v_row;
  END IF;

  v_row.heavy_points := 70.0;
  v_row.overload_points := 100.0;
  v_row.max_active_project_leads := 3;
  v_row.max_active_task_leads := 10;
  v_row.max_overdue_items := 3;
  v_row.due_soon_business_days := 3;
  v_row.weight_active_project_lead := 40.0;
  v_row.weight_planning_project_lead := 20.0;
  v_row.weight_project_member := 3.0;
  v_row.weight_task_lead := 5.0;
  v_row.weight_task_contributor := 2.0;
  v_row.weight_subtask_lead := 3.0;
  v_row.weight_subtask_contributor := 1.0;
  v_row.weight_pending_review := 3.0;
  v_row.weight_overdue_penalty := 6.0;
  v_row.weight_due_soon_penalty := 3.0;
  v_row.require_override_reason := true;
  RETURN v_row;
END;
$function$;

CREATE OR REPLACE FUNCTION eflow_project.workload_settings_json(s public.workload_threshold_settings)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
  SELECT jsonb_build_object(
    'id', s.id,
    'orgId', s.org_id,
    'heavyPoints', s.heavy_points,
    'overloadPoints', s.overload_points,
    'maxActiveProjectLeads', s.max_active_project_leads,
    'maxActiveTaskLeads', s.max_active_task_leads,
    'maxOverdueItems', s.max_overdue_items,
    'dueSoonBusinessDays', s.due_soon_business_days,
    'weightActiveProjectLead', s.weight_active_project_lead,
    'weightPlanningProjectLead', s.weight_planning_project_lead,
    'weightProjectMember', COALESCE(s.weight_project_member, 3.0),
    'weightTaskLead', s.weight_task_lead,
    'weightTaskContributor', s.weight_task_contributor,
    'weightSubtaskLead', s.weight_subtask_lead,
    'weightSubtaskContributor', s.weight_subtask_contributor,
    'weightPendingReview', s.weight_pending_review,
    'weightOverduePenalty', s.weight_overdue_penalty,
    'weightDueSoonPenalty', s.weight_due_soon_penalty,
    'requireOverrideReason', s.require_override_reason,
    'updatedAt', s.updated_at
  );
$function$;

CREATE OR REPLACE FUNCTION public.save_workload_threshold_settings(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_actor_name text;
  v_org_id uuid := NULLIF(COALESCE(p_payload->>'orgId', ''), '')::uuid;
  v_heavy numeric(6,1) := COALESCE((p_payload->>'heavyPoints')::numeric, 70.0);
  v_overload numeric(6,1) := COALESCE((p_payload->>'overloadPoints')::numeric, 100.0);
  v_max_proj integer := COALESCE((p_payload->>'maxActiveProjectLeads')::integer, 3);
  v_max_task integer := COALESCE((p_payload->>'maxActiveTaskLeads')::integer, 10);
  v_max_overdue integer := COALESCE((p_payload->>'maxOverdueItems')::integer, 3);
  v_due_days integer := COALESCE((p_payload->>'dueSoonBusinessDays')::integer, 3);
  v_w_act_proj numeric(5,1) := COALESCE((p_payload->>'weightActiveProjectLead')::numeric, 40.0);
  v_w_plan_proj numeric(5,1) := COALESCE((p_payload->>'weightPlanningProjectLead')::numeric, 20.0);
  v_w_proj_member numeric(5,1) := COALESCE((p_payload->>'weightProjectMember')::numeric, 3.0);
  v_w_task_lead numeric(5,1) := COALESCE((p_payload->>'weightTaskLead')::numeric, 5.0);
  v_w_task_contrib numeric(5,1) := COALESCE((p_payload->>'weightTaskContributor')::numeric, 2.0);
  v_w_sub_lead numeric(5,1) := COALESCE((p_payload->>'weightSubtaskLead')::numeric, 3.0);
  v_w_sub_contrib numeric(5,1) := COALESCE((p_payload->>'weightSubtaskContributor')::numeric, 1.0);
  v_w_review numeric(5,1) := COALESCE((p_payload->>'weightPendingReview')::numeric, 3.0);
  v_w_overdue numeric(5,1) := COALESCE((p_payload->>'weightOverduePenalty')::numeric, 6.0);
  v_w_due_soon numeric(5,1) := COALESCE((p_payload->>'weightDueSoonPenalty')::numeric, 3.0);
  v_req_reason boolean := COALESCE((p_payload->>'requireOverrideReason')::boolean, true);
  v_saved public.workload_threshold_settings;
BEGIN
  IF v_uid IS NULL OR NOT public.is_admin(v_uid) THEN
    RAISE EXCEPTION 'Only system administrators can update workload thresholds' USING ERRCODE = '42501';
  END IF;

  IF v_heavy < 1.0 OR v_heavy > 500.0 THEN
    RAISE EXCEPTION 'Heavy workload threshold must be between 1.0 and 500.0 points' USING ERRCODE = '22023';
  END IF;
  IF v_overload <= v_heavy OR v_overload > 1000.0 THEN
    RAISE EXCEPTION 'Overloaded threshold must be strictly greater than the Heavy threshold (up to 1000.0 points)' USING ERRCODE = '22023';
  END IF;
  IF v_max_proj NOT BETWEEN 1 AND 50 OR v_max_task NOT BETWEEN 1 AND 50 OR v_max_overdue NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'Role and overdue caps must each be whole numbers between 1 and 50' USING ERRCODE = '22023';
  END IF;
  IF v_due_days NOT BETWEEN 1 AND 14 THEN
    RAISE EXCEPTION 'Due-soon crunch window must be between 1 and 14 business days' USING ERRCODE = '22023';
  END IF;

  IF v_org_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = v_org_id) THEN
    RAISE EXCEPTION 'Selected office was not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_org_id IS NULL THEN
    UPDATE public.workload_threshold_settings
    SET heavy_points = v_heavy,
        overload_points = v_overload,
        max_active_project_leads = v_max_proj,
        max_active_task_leads = v_max_task,
        max_overdue_items = v_max_overdue,
        due_soon_business_days = v_due_days,
        weight_active_project_lead = v_w_act_proj,
        weight_planning_project_lead = v_w_plan_proj,
        weight_project_member = v_w_proj_member,
        weight_task_lead = v_w_task_lead,
        weight_task_contributor = v_w_task_contrib,
        weight_subtask_lead = v_w_sub_lead,
        weight_subtask_contributor = v_w_sub_contrib,
        weight_pending_review = v_w_review,
        weight_overdue_penalty = v_w_overdue,
        weight_due_soon_penalty = v_w_due_soon,
        require_override_reason = v_req_reason,
        updated_by = v_uid,
        updated_at = now()
    WHERE org_id IS NULL
    RETURNING * INTO v_saved;

    IF NOT FOUND THEN
      INSERT INTO public.workload_threshold_settings (
        org_id, heavy_points, overload_points, max_active_project_leads, max_active_task_leads,
        max_overdue_items, due_soon_business_days, weight_active_project_lead, weight_planning_project_lead,
        weight_project_member, weight_task_lead, weight_task_contributor, weight_subtask_lead,
        weight_subtask_contributor, weight_pending_review, weight_overdue_penalty, weight_due_soon_penalty,
        require_override_reason, updated_by, updated_at
      ) VALUES (
        NULL, v_heavy, v_overload, v_max_proj, v_max_task,
        v_max_overdue, v_due_days, v_w_act_proj, v_w_plan_proj,
        v_w_proj_member, v_w_task_lead, v_w_task_contrib, v_w_sub_lead,
        v_w_sub_contrib, v_w_review, v_w_overdue, v_w_due_soon,
        v_req_reason, v_uid, now()
      ) RETURNING * INTO v_saved;
    END IF;
  ELSE
    INSERT INTO public.workload_threshold_settings (
      org_id, heavy_points, overload_points, max_active_project_leads, max_active_task_leads,
      max_overdue_items, due_soon_business_days, weight_active_project_lead, weight_planning_project_lead,
      weight_project_member, weight_task_lead, weight_task_contributor, weight_subtask_lead,
      weight_subtask_contributor, weight_pending_review, weight_overdue_penalty, weight_due_soon_penalty,
      require_override_reason, updated_by, updated_at
    ) VALUES (
      v_org_id, v_heavy, v_overload, v_max_proj, v_max_task,
      v_max_overdue, v_due_days, v_w_act_proj, v_w_plan_proj,
      v_w_proj_member, v_w_task_lead, v_w_task_contrib, v_w_sub_lead,
      v_w_sub_contrib, v_w_review, v_w_overdue, v_w_due_soon,
      v_req_reason, v_uid, now()
    )
    ON CONFLICT (org_id) WHERE org_id IS NOT NULL
    DO UPDATE SET
      heavy_points = EXCLUDED.heavy_points,
      overload_points = EXCLUDED.overload_points,
      max_active_project_leads = EXCLUDED.max_active_project_leads,
      max_active_task_leads = EXCLUDED.max_active_task_leads,
      max_overdue_items = EXCLUDED.max_overdue_items,
      due_soon_business_days = EXCLUDED.due_soon_business_days,
      weight_active_project_lead = EXCLUDED.weight_active_project_lead,
      weight_planning_project_lead = EXCLUDED.weight_planning_project_lead,
      weight_project_member = EXCLUDED.weight_project_member,
      weight_task_lead = EXCLUDED.weight_task_lead,
      weight_task_contributor = EXCLUDED.weight_task_contributor,
      weight_subtask_lead = EXCLUDED.weight_subtask_lead,
      weight_subtask_contributor = EXCLUDED.weight_subtask_contributor,
      weight_pending_review = EXCLUDED.weight_pending_review,
      weight_overdue_penalty = EXCLUDED.weight_overdue_penalty,
      weight_due_soon_penalty = EXCLUDED.weight_due_soon_penalty,
      require_override_reason = EXCLUDED.require_override_reason,
      updated_by = EXCLUDED.updated_by,
      updated_at = now()
    RETURNING * INTO v_saved;
  END IF;

  SELECT COALESCE(full_name, 'System Admin') INTO v_actor_name FROM public.profiles WHERE id = v_uid;
  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, after_data, org_id)
  VALUES (
    v_uid, v_actor_name, 'workload_settings', COALESCE(v_org_id::text, 'global'),
    'workload.thresholds_updated', eflow_project.workload_settings_json(v_saved), v_org_id
  );

  RETURN public.get_workload_threshold_settings(v_org_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.reset_workload_threshold_settings(p_org_id uuid DEFAULT NULL::uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_actor_name text;
BEGIN
  IF v_uid IS NULL OR NOT public.is_admin(v_uid) THEN
    RAISE EXCEPTION 'Only system administrators can reset workload thresholds' USING ERRCODE = '42501';
  END IF;

  IF p_org_id IS NOT NULL THEN
    DELETE FROM public.workload_threshold_settings WHERE org_id = p_org_id;
  ELSE
    UPDATE public.workload_threshold_settings
    SET heavy_points = 70.0,
        overload_points = 100.0,
        max_active_project_leads = 3,
        max_active_task_leads = 10,
        max_overdue_items = 3,
        due_soon_business_days = 3,
        weight_active_project_lead = 40.0,
        weight_planning_project_lead = 20.0,
        weight_project_member = 3.0,
        weight_task_lead = 5.0,
        weight_task_contributor = 2.0,
        weight_subtask_lead = 3.0,
        weight_subtask_contributor = 1.0,
        weight_pending_review = 3.0,
        weight_overdue_penalty = 6.0,
        weight_due_soon_penalty = 3.0,
        require_override_reason = true,
        updated_by = v_uid,
        updated_at = now()
    WHERE org_id IS NULL;
  END IF;

  SELECT COALESCE(full_name, 'System Admin') INTO v_actor_name FROM public.profiles WHERE id = v_uid;
  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, org_id)
  VALUES (
    v_uid, v_actor_name, 'workload_settings', COALESCE(p_org_id::text, 'global'),
    'workload.thresholds_reset', p_org_id
  );

  RETURN public.get_workload_threshold_settings(p_org_id);
END;
$function$;

-- ─── 5. Comprehensive Multi-Factor Office Workload Summary RPC ────────────────

CREATE OR REPLACE FUNCTION public.get_office_workload_summary(p_org_id uuid DEFAULT NULL::uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_caller_org uuid;
  v_org uuid;
  v_cfg public.workload_threshold_settings;
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_due_soon date;
  v_members jsonb := '[]'::jsonb;
  v_w_proj_member numeric;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT pr.org_id INTO v_caller_org
  FROM public.profiles pr
  WHERE pr.id = v_uid AND pr.is_active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active profile required' USING ERRCODE = '42501';
  END IF;

  v_org := COALESCE(p_org_id, v_caller_org);
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'orgId', NULL,
      'thresholds', eflow_project.workload_settings_json(eflow_project.resolve_workload_settings(NULL)),
      'members', '[]'::jsonb,
      'calculatedAt', now()
    );
  END IF;

  IF v_org IS DISTINCT FROM v_caller_org
     AND NOT public.is_admin(v_uid)
     AND NOT public.can_access_org(v_uid, v_org, 'read') THEN
    RAISE EXCEPTION 'Office access required' USING ERRCODE = '42501';
  END IF;

  v_cfg := eflow_project.resolve_workload_settings(v_org);
  v_w_proj_member := COALESCE(v_cfg.weight_project_member, 3.0);
  v_due_soon := eflow_project.add_business_days(v_today, v_cfg.due_soon_business_days);

  WITH office_people AS (
    SELECT p.id, p.full_name, p.email, p.role::text AS role, p.org_id,
           (o.head_user_id = p.id) AS is_office_head
    FROM public.profiles p
    LEFT JOIN public.organizations o ON o.id = p.org_id
    WHERE p.org_id = v_org
      AND p.is_active = true
      AND p.role::text NOT IN ('admin', 'super_admin', 'viewer')
  ),
  open_tasks AS (
    SELECT t.id, t.linked_project_id, t.assigned_to, t.team_member_ids, t.reviewer_id,
           t.status, t.priority,
           COALESCE(
             eflow_schedule.calendar_day(NULLIF(t.deadline, '')),
             eflow_schedule.calendar_day(t.due_date)
           ) AS due_day,
           eflow_project.workload_priority_multiplier(t.priority) AS p_mult,
           eflow_project.workload_status_factor(t.status) AS s_mult
    FROM public.tasks t
    LEFT JOIN public.projects pr ON pr.id = t.linked_project_id
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.status IN ('pending_assignment', 'todo', 'in_progress', 'changes_requested', 'for_review')
      AND (pr.id IS NULL OR pr.status NOT IN ('completed', 'archived'))
  ),
  project_task_volumes AS (
    SELECT linked_project_id AS project_id, count(*)::int AS open_task_count
    FROM open_tasks
    WHERE linked_project_id IS NOT NULL
    GROUP BY linked_project_id
  ),
  projects_led_rows AS (
    SELECT pr.id AS project_id,
           pr.project_lead_id AS user_id,
           pr.status,
           pr.target_date,
           COALESCE(ptv.open_task_count, 0) AS open_task_count,
           CASE
             WHEN pr.status = 'active' THEN
               ROUND((
                 v_cfg.weight_active_project_lead
                 + LEAST(15.0::numeric, GREATEST(0, COALESCE(ptv.open_task_count, 0) - 5) * 0.5)
               )::numeric, 1)
             ELSE
               ROUND(v_cfg.weight_planning_project_lead::numeric, 1)
           END AS base_pts
    FROM public.projects pr
    LEFT JOIN project_task_volumes ptv ON ptv.project_id = pr.id
    WHERE pr.project_lead_id IN (SELECT id FROM office_people)
      AND pr.status IN ('planning', 'active', 'on_hold')
  ),
  proj_lead_agg AS (
    SELECT user_id,
           count(*) FILTER (WHERE status = 'active')::int AS active_projects_led,
           count(*) FILTER (WHERE status IN ('planning', 'on_hold'))::int AS planning_projects_led,
           COALESCE(SUM(base_pts), 0.0)::numeric AS projects_led_pts
    FROM projects_led_rows
    GROUP BY user_id
  ),
  proj_member_rows AS (
    SELECT pom.user_id,
           pr.id AS project_id,
           pr.status,
           bool_or(COALESCE(pom.can_edit, false)) AS can_edit
    FROM public.project_office_members pom
    JOIN public.project_offices po ON po.id = pom.project_office_id
    JOIN public.projects pr ON pr.id = po.project_id
    WHERE pom.user_id IN (SELECT id FROM office_people)
      AND po.invitation_status = 'joined'
      AND pr.status IN ('planning', 'active', 'on_hold')
      AND pr.project_lead_id IS DISTINCT FROM pom.user_id
    GROUP BY pom.user_id, pr.id, pr.status
  ),
  proj_member_agg AS (
    SELECT user_id,
           count(*)::int AS project_memberships,
           COALESCE(SUM(
             CASE
               WHEN status = 'active' THEN
                 ROUND((v_w_proj_member + CASE WHEN can_edit THEN 2.0 ELSE 0.0 END)::numeric, 1)
               ELSE
                 ROUND(((v_w_proj_member * 0.5) + CASE WHEN can_edit THEN 1.0 ELSE 0.0 END)::numeric, 1)
             END
           ), 0.0)::numeric AS project_memberships_pts
    FROM proj_member_rows
    GROUP BY user_id
  ),
  task_lead_rows AS (
    SELECT t.assigned_to AS user_id,
           t.id AS task_id,
           t.linked_project_id AS project_id,
           ROUND((v_cfg.weight_task_lead * t.p_mult * t.s_mult)::numeric, 1) AS base_pts,
           (t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day < v_today) AS is_overdue,
           (t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day >= v_today AND t.due_day <= v_due_soon) AS is_due_soon,
           CASE
             WHEN t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day < v_today THEN
               CASE WHEN (v_today - t.due_day) >= 7
                 THEN ROUND((v_cfg.weight_overdue_penalty * 1.5)::numeric, 1)
                 ELSE ROUND(v_cfg.weight_overdue_penalty::numeric, 1)
               END
             WHEN t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day >= v_today AND t.due_day <= v_due_soon THEN
               ROUND(v_cfg.weight_due_soon_penalty::numeric, 1)
             ELSE 0.0::numeric
           END AS risk_pts
    FROM open_tasks t
    WHERE t.assigned_to IN (SELECT id FROM office_people)
  ),
  task_lead_agg AS (
    SELECT user_id,
           count(*)::int AS task_leads,
           count(*) FILTER (WHERE is_overdue)::int AS overdue_tasks,
           count(*) FILTER (WHERE is_due_soon)::int AS due_soon_tasks,
           COALESCE(SUM(base_pts), 0.0)::numeric AS task_lead_pts,
           COALESCE(SUM(risk_pts), 0.0)::numeric AS task_lead_risk_pts
    FROM task_lead_rows
    GROUP BY user_id
  ),
  task_contrib_rows AS (
    SELECT DISTINCT ON (uid, t.id)
           uid AS user_id,
           t.id AS task_id,
           t.linked_project_id AS project_id,
           ROUND((v_cfg.weight_task_contributor * t.p_mult * t.s_mult)::numeric, 1) AS base_pts,
           (t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day < v_today) AS is_overdue,
           (t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day >= v_today AND t.due_day <= v_due_soon) AS is_due_soon,
           CASE
             WHEN t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day < v_today THEN
               CASE WHEN (v_today - t.due_day) >= 7
                 THEN ROUND((v_cfg.weight_overdue_penalty * 1.5)::numeric, 1)
                 ELSE ROUND(v_cfg.weight_overdue_penalty::numeric, 1)
               END
             WHEN t.status <> 'for_review' AND t.due_day IS NOT NULL AND t.due_day >= v_today AND t.due_day <= v_due_soon THEN
               ROUND(v_cfg.weight_due_soon_penalty::numeric, 1)
             ELSE 0.0::numeric
           END AS risk_pts
    FROM open_tasks t
    CROSS JOIN LATERAL unnest(COALESCE(t.team_member_ids, '{}'::uuid[])) AS uid
    WHERE uid IN (SELECT id FROM office_people)
      AND uid IS DISTINCT FROM t.assigned_to
  ),
  task_contrib_agg AS (
    SELECT user_id,
           count(*)::int AS task_contributions,
           count(*) FILTER (WHERE is_overdue)::int AS overdue_contrib,
           count(*) FILTER (WHERE is_due_soon)::int AS due_soon_contrib,
           COALESCE(SUM(base_pts), 0.0)::numeric AS task_contrib_pts,
           COALESCE(SUM(risk_pts), 0.0)::numeric AS task_contrib_risk_pts
    FROM task_contrib_rows
    GROUP BY user_id
  ),
  open_subtasks AS (
    SELECT s.id, s.task_id, s.lead_id, s.assigned_to_ids, s.status, s.priority,
           eflow_schedule.calendar_day(s.due_date) AS due_day,
           t.assigned_to AS parent_task_lead,
           t.linked_project_id AS project_id,
           eflow_project.workload_priority_multiplier(COALESCE(s.priority, t.priority)) AS p_mult,
           eflow_project.workload_status_factor(s.status) AS s_mult
    FROM public.subtasks s
    JOIN open_tasks t ON t.id = s.task_id
    WHERE s.status NOT IN ('completed', 'cancelled')
  ),
  subtask_lead_rows AS (
    SELECT s.lead_id AS user_id,
           s.id AS subtask_id,
           s.project_id,
           ROUND((
             (CASE WHEN s.parent_task_lead = s.lead_id THEN v_cfg.weight_subtask_lead * 0.5 ELSE v_cfg.weight_subtask_lead END)
             * s.p_mult * s.s_mult
           )::numeric, 1) AS base_pts,
           (s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day < v_today) AS is_overdue,
           (s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day >= v_today AND s.due_day <= v_due_soon) AS is_due_soon,
           CASE
             WHEN s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day < v_today THEN
               CASE WHEN (v_today - s.due_day) >= 7
                 THEN ROUND((v_cfg.weight_overdue_penalty * 1.5)::numeric, 1)
                 ELSE ROUND(v_cfg.weight_overdue_penalty::numeric, 1)
               END
             WHEN s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day >= v_today AND s.due_day <= v_due_soon THEN
               ROUND(v_cfg.weight_due_soon_penalty::numeric, 1)
             ELSE 0.0::numeric
           END AS risk_pts
    FROM open_subtasks s
    WHERE s.lead_id IN (SELECT id FROM office_people)
  ),
  subtask_lead_agg AS (
    SELECT user_id,
           count(*)::int AS subtask_leads,
           count(*) FILTER (WHERE is_overdue)::int AS overdue_subtasks,
           count(*) FILTER (WHERE is_due_soon)::int AS due_soon_subtasks,
           COALESCE(SUM(base_pts), 0.0)::numeric AS subtask_lead_pts,
           COALESCE(SUM(risk_pts), 0.0)::numeric AS subtask_lead_risk_pts
    FROM subtask_lead_rows
    GROUP BY user_id
  ),
  subtask_contrib_rows AS (
    SELECT DISTINCT ON (uid, s.id)
           uid AS user_id,
           s.id AS subtask_id,
           s.project_id,
           ROUND((v_cfg.weight_subtask_contributor * s.p_mult * s.s_mult)::numeric, 1) AS base_pts,
           (s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day < v_today) AS is_overdue,
           (s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day >= v_today AND s.due_day <= v_due_soon) AS is_due_soon,
           CASE
             WHEN s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day < v_today THEN
               CASE WHEN (v_today - s.due_day) >= 7
                 THEN ROUND((v_cfg.weight_overdue_penalty * 1.5)::numeric, 1)
                 ELSE ROUND(v_cfg.weight_overdue_penalty::numeric, 1)
               END
             WHEN s.status <> 'for_review' AND s.due_day IS NOT NULL AND s.due_day >= v_today AND s.due_day <= v_due_soon THEN
               ROUND(v_cfg.weight_due_soon_penalty::numeric, 1)
             ELSE 0.0::numeric
           END AS risk_pts
    FROM open_subtasks s
    CROSS JOIN LATERAL unnest(COALESCE(s.assigned_to_ids, '{}'::uuid[])) AS uid
    WHERE uid IN (SELECT id FROM office_people)
      AND uid IS DISTINCT FROM s.lead_id
  ),
  subtask_contrib_agg AS (
    SELECT user_id,
           count(*)::int AS subtask_contributions,
           count(*) FILTER (WHERE is_overdue)::int AS overdue_sub_contrib,
           count(*) FILTER (WHERE is_due_soon)::int AS due_soon_sub_contrib,
           COALESCE(SUM(base_pts), 0.0)::numeric AS subtask_contrib_pts,
           COALESCE(SUM(risk_pts), 0.0)::numeric AS subtask_contrib_risk_pts
    FROM subtask_contrib_rows
    GROUP BY user_id
  ),
  review_counts AS (
    SELECT reviewer_id AS user_id, count(*)::int AS pending_task_reviews
    FROM open_tasks
    WHERE status = 'for_review'
      AND reviewer_id IN (SELECT id FROM office_people)
    GROUP BY reviewer_id
  ),
  comp_review_counts AS (
    SELECT o.head_user_id AS user_id, count(*)::int AS pending_completion_reviews
    FROM public.projects pr
    JOIN public.organizations o ON o.id = pr.org_id
    WHERE pr.status = 'active'
      AND pr.completion_review_status = 'requested'
      AND o.head_user_id IN (SELECT id FROM office_people)
    GROUP BY o.head_user_id
  ),
  user_projects AS (
    SELECT user_id, project_id FROM projects_led_rows WHERE project_id IS NOT NULL
    UNION
    SELECT user_id, project_id FROM proj_member_rows WHERE project_id IS NOT NULL
    UNION
    SELECT user_id, project_id FROM task_lead_rows WHERE project_id IS NOT NULL
    UNION
    SELECT user_id, project_id FROM task_contrib_rows WHERE project_id IS NOT NULL
    UNION
    SELECT user_id, project_id FROM subtask_lead_rows WHERE project_id IS NOT NULL
    UNION
    SELECT user_id, project_id FROM subtask_contrib_rows WHERE project_id IS NOT NULL
  ),
  context_switch_agg AS (
    SELECT user_id,
           count(DISTINCT project_id)::int AS concurrent_projects,
           ROUND((GREATEST(0, count(DISTINCT project_id) - 2) * 3.0)::numeric, 1) AS context_switch_pts
    FROM user_projects
    GROUP BY user_id
  ),
  component_scores AS (
    SELECT
      op.id,
      op.full_name,
      op.email,
      op.role,
      op.is_office_head,
      COALESCE(pl.active_projects_led, 0) AS active_projects_led,
      COALESCE(pl.planning_projects_led, 0) AS planning_projects_led,
      COALESCE(pm.project_memberships, 0) AS project_memberships,
      COALESCE(tl.task_leads, 0) AS task_leads,
      COALESCE(tc.task_contributions, 0) AS task_contributions,
      COALESCE(sl.subtask_leads, 0) AS subtask_leads,
      COALESCE(sc.subtask_contributions, 0) AS subtask_contributions,
      (COALESCE(rc.pending_task_reviews, 0) + COALESCE(crc.pending_completion_reviews, 0)) AS pending_reviews,
      (COALESCE(tl.overdue_tasks, 0) + COALESCE(tc.overdue_contrib, 0) + COALESCE(sl.overdue_subtasks, 0) + COALESCE(sc.overdue_sub_contrib, 0)) AS overdue_count,
      (COALESCE(tl.due_soon_tasks, 0) + COALESCE(tc.due_soon_contrib, 0) + COALESCE(sl.due_soon_subtasks, 0) + COALESCE(sc.due_soon_sub_contrib, 0)) AS due_soon_count,
      COALESCE(cs.concurrent_projects, 0) AS concurrent_projects,
      ROUND(COALESCE(pl.projects_led_pts, 0.0), 1) AS pts_projects_led,
      ROUND(COALESCE(pm.project_memberships_pts, 0.0), 1) AS pts_project_memberships,
      ROUND(COALESCE(tl.task_lead_pts, 0.0) + COALESCE(tc.task_contrib_pts, 0.0), 1) AS pts_tasks,
      ROUND(COALESCE(sl.subtask_lead_pts, 0.0) + COALESCE(sc.subtask_contrib_pts, 0.0), 1) AS pts_subtasks,
      ROUND(((COALESCE(rc.pending_task_reviews, 0) + COALESCE(crc.pending_completion_reviews, 0)) * v_cfg.weight_pending_review)::numeric, 1) AS pts_reviews,
      ROUND(
        COALESCE(tl.task_lead_risk_pts, 0.0)
        + COALESCE(tc.task_contrib_risk_pts, 0.0)
        + COALESCE(sl.subtask_lead_risk_pts, 0.0)
        + COALESCE(sc.subtask_contrib_risk_pts, 0.0),
        1
      ) AS pts_deadline_risk,
      ROUND(COALESCE(cs.context_switch_pts, 0.0), 1) AS pts_context_switching
    FROM office_people op
    LEFT JOIN proj_lead_agg pl ON pl.user_id = op.id
    LEFT JOIN proj_member_agg pm ON pm.user_id = op.id
    LEFT JOIN task_lead_agg tl ON tl.user_id = op.id
    LEFT JOIN task_contrib_agg tc ON tc.user_id = op.id
    LEFT JOIN subtask_lead_agg sl ON sl.user_id = op.id
    LEFT JOIN subtask_contrib_agg sc ON sc.user_id = op.id
    LEFT JOIN review_counts rc ON rc.user_id = op.id
    LEFT JOIN comp_review_counts crc ON crc.user_id = op.id
    LEFT JOIN context_switch_agg cs ON cs.user_id = op.id
  ),
  scored AS (
    SELECT
      c.*,
      ROUND((
        c.pts_projects_led
        + c.pts_project_memberships
        + c.pts_tasks
        + c.pts_subtasks
        + c.pts_reviews
        + c.pts_deadline_risk
        + c.pts_context_switching
      )::numeric, 1) AS load_points
    FROM component_scores c
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'userId', s.id,
      'fullName', s.full_name,
      'email', s.email,
      'role', s.role,
      'isOfficeHead', s.is_office_head,
      'activeProjectsLed', s.active_projects_led,
      'planningProjectsLed', s.planning_projects_led,
      'projectMemberships', s.project_memberships,
      'taskLeads', s.task_leads,
      'taskContributions', s.task_contributions,
      'subtaskLeads', s.subtask_leads,
      'subtaskContributions', s.subtask_contributions,
      'pendingReviews', s.pending_reviews,
      'overdueCount', s.overdue_count,
      'dueSoonCount', s.due_soon_count,
      'concurrentProjects', s.concurrent_projects,
      'contextSwitchPoints', s.pts_context_switching,
      'scoreBreakdown', jsonb_build_object(
        'projectsLed', s.pts_projects_led,
        'projectMemberships', s.pts_project_memberships,
        'tasks', s.pts_tasks,
        'subtasks', s.pts_subtasks,
        'reviews', s.pts_reviews,
        'deadlineRisk', s.pts_deadline_risk,
        'contextSwitching', s.pts_context_switching
      ),
      'loadPoints', s.load_points,
      'utilizationPercent', LEAST(200, ROUND((s.load_points / GREATEST(1.0, v_cfg.overload_points)) * 100)::int),
      'tier', CASE
        WHEN s.load_points >= v_cfg.overload_points
          OR s.active_projects_led >= v_cfg.max_active_project_leads
          OR s.task_leads >= v_cfg.max_active_task_leads
          OR s.overdue_count >= v_cfg.max_overdue_items
        THEN 'overloaded'
        WHEN s.load_points >= v_cfg.heavy_points
          OR s.active_projects_led >= GREATEST(1, v_cfg.max_active_project_leads - 1)
          OR s.task_leads >= GREATEST(1, v_cfg.max_active_task_leads - 1)
          OR s.overdue_count >= 1
        THEN 'heavy'
        ELSE 'balanced'
      END,
      'reasons', (
        SELECT COALESCE(jsonb_agg(reason), '[]'::jsonb)
        FROM (
          SELECT ('Load score ' || to_char(s.load_points, 'FM9990.0') || ' pts reached the ' || to_char(v_cfg.overload_points, 'FM9990.0') || ' pt overload threshold') AS reason
          WHERE s.load_points >= v_cfg.overload_points
          UNION ALL
          SELECT ('Leading ' || s.active_projects_led || ' active projects (limit: ' || v_cfg.max_active_project_leads || ')')
          WHERE s.active_projects_led >= v_cfg.max_active_project_leads
          UNION ALL
          SELECT ('Leading ' || s.task_leads || ' active tasks (limit: ' || v_cfg.max_active_task_leads || ')')
          WHERE s.task_leads >= v_cfg.max_active_task_leads
          UNION ALL
          SELECT (s.overdue_count || ' overdue open work items (limit: ' || v_cfg.max_overdue_items || ')')
          WHERE s.overdue_count >= v_cfg.max_overdue_items
        ) r
      )
    )
    ORDER BY s.load_points DESC, s.overdue_count DESC, lower(s.full_name)
  ), '[]'::jsonb)
  INTO v_members
  FROM scored s;

  RETURN jsonb_build_object(
    'orgId', v_org,
    'thresholds', eflow_project.workload_settings_json(v_cfg),
    'members', v_members,
    'calculatedAt', now()
  );
END;
$function$;

-- ─── 6. Comprehensive Member Workload Detail RPC ──────────────────────────────

CREATE OR REPLACE FUNCTION public.get_member_workload_detail(
  p_user_id uuid,
  p_org_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_caller_org uuid;
  v_target record;
  v_org uuid;
  v_cfg public.workload_threshold_settings;
  v_w_proj_member numeric;
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_due_soon date;
  v_office_summary jsonb;
  v_member_summary jsonb;
  v_alternatives jsonb := '[]'::jsonb;
  v_items jsonb := '[]'::jsonb;
  v_hidden_projects int := 0;
  v_hidden_tasks int := 0;
  v_hidden_subtasks int := 0;
  v_hidden_reviews int := 0;
  v_hidden_memberships int := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT pr.org_id INTO v_caller_org
  FROM public.profiles pr
  WHERE pr.id = v_uid AND pr.is_active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active profile required' USING ERRCODE = '42501';
  END IF;

  SELECT p.id, p.full_name, p.email, p.role::text AS role, p.org_id,
         o.name AS org_name, (o.head_user_id = p.id) AS is_office_head
  INTO v_target
  FROM public.profiles p
  LEFT JOIN public.organizations o ON o.id = p.org_id
  WHERE p.id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member not found' USING ERRCODE = 'P0002';
  END IF;

  v_org := COALESCE(p_org_id, v_target.org_id, v_caller_org);
  IF v_org IS DISTINCT FROM v_caller_org
     AND NOT public.is_admin(v_uid)
     AND NOT public.can_access_org(v_uid, v_org, 'read') THEN
    RAISE EXCEPTION 'Office access required' USING ERRCODE = '42501';
  END IF;

  v_cfg := eflow_project.resolve_workload_settings(v_org);
  v_w_proj_member := COALESCE(v_cfg.weight_project_member, 3.0);
  v_due_soon := eflow_project.add_business_days(v_today, v_cfg.due_soon_business_days);
  v_office_summary := public.get_office_workload_summary(v_org);

  SELECT item INTO v_member_summary
  FROM jsonb_array_elements(v_office_summary->'members') item
  WHERE (item->>'userId')::uuid = p_user_id
  LIMIT 1;

  SELECT COALESCE(jsonb_agg(alt ORDER BY (alt->>'loadPoints')::numeric ASC, (alt->>'overdueCount')::int ASC, lower(alt->>'fullName')), '[]'::jsonb)
  INTO v_alternatives
  FROM (
    SELECT item AS alt
    FROM jsonb_array_elements(v_office_summary->'members') item
    WHERE (item->>'userId')::uuid <> p_user_id
      AND (item->>'tier') <> 'overloaded'
    ORDER BY (item->>'loadPoints')::numeric ASC, (item->>'overdueCount')::int ASC, lower(item->>'fullName')
    LIMIT 3
  ) top3;

  -- 1. Projects Led (with scale bonus for >5 open tasks)
  WITH project_open_counts AS (
    SELECT t.linked_project_id AS project_id, count(*)::int AS open_task_count
    FROM public.tasks t
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.status IN ('pending_assignment', 'todo', 'in_progress', 'changes_requested', 'for_review')
      AND t.linked_project_id IS NOT NULL
    GROUP BY t.linked_project_id
  )
  SELECT
    v_items || COALESCE(jsonb_agg(
      jsonb_build_object(
        'kind', 'project_lead',
        'id', pr.id,
        'projectId', pr.id,
        'projectTitle', pr.title,
        'title', pr.title,
        'status', pr.status,
        'priority', pr.priority,
        'startDate', pr.start_date,
        'dueDate', pr.target_date,
        'isOverdue', (pr.status = 'active' AND pr.target_date IS NOT NULL AND pr.target_date < v_today),
        'isDueSoon', (pr.status = 'active' AND pr.target_date IS NOT NULL AND pr.target_date >= v_today AND pr.target_date <= v_due_soon),
        'points', CASE
          WHEN pr.status = 'active' THEN
            ROUND((v_cfg.weight_active_project_lead + LEAST(15.0::numeric, GREATEST(0, COALESCE(poc.open_task_count, 0) - 5) * 0.5))::numeric, 1)
          ELSE
            ROUND(v_cfg.weight_planning_project_lead::numeric, 1)
        END,
        'scoringNote', CASE
          WHEN pr.status = 'active' AND COALESCE(poc.open_task_count, 0) > 5 THEN
            'Active Lead (+' || to_char(v_cfg.weight_active_project_lead, 'FM990.0') || ') + scale bonus (+' || to_char(LEAST(15.0::numeric, (poc.open_task_count - 5) * 0.5), 'FM990.0') || ' for ' || poc.open_task_count || ' open tasks)'
          WHEN pr.status = 'active' THEN 'Active Project Lead'
          ELSE 'Planning / Setup Project Lead'
        END
      ) ORDER BY (pr.status = 'active') DESC, pr.target_date ASC NULLS LAST, pr.title
    ) FILTER (WHERE public.is_admin(v_uid) OR public.can_see_project(pr.id, v_uid)), '[]'::jsonb),
    count(*) FILTER (WHERE NOT (public.is_admin(v_uid) OR public.can_see_project(pr.id, v_uid)))::int
  INTO v_items, v_hidden_projects
  FROM public.projects pr
  LEFT JOIN project_open_counts poc ON poc.project_id = pr.id
  WHERE pr.project_lead_id = p_user_id
    AND pr.status IN ('planning', 'active', 'on_hold');

  -- 2. Project Team Memberships (non-lead)
  WITH member_projects AS (
    SELECT pr.id, pr.title, pr.status, pr.priority, pr.start_date, pr.target_date,
           bool_or(COALESCE(pom.can_edit, false)) AS can_edit,
           (public.is_admin(v_uid) OR public.can_see_project(pr.id, v_uid)) AS visible
    FROM public.project_office_members pom
    JOIN public.project_offices po ON po.id = pom.project_office_id
    JOIN public.projects pr ON pr.id = po.project_id
    WHERE pom.user_id = p_user_id
      AND po.invitation_status = 'joined'
      AND pr.status IN ('planning', 'active', 'on_hold')
      AND pr.project_lead_id IS DISTINCT FROM p_user_id
    GROUP BY pr.id, pr.title, pr.status, pr.priority, pr.start_date, pr.target_date
  )
  SELECT
    v_items || COALESCE(jsonb_agg(
      jsonb_build_object(
        'kind', 'project_member',
        'id', mp.id,
        'projectId', mp.id,
        'projectTitle', mp.title,
        'title', mp.title,
        'status', mp.status,
        'priority', mp.priority,
        'startDate', mp.start_date,
        'dueDate', mp.target_date,
        'isOverdue', false,
        'isDueSoon', false,
        'points', CASE
          WHEN mp.status = 'active' THEN ROUND((v_w_proj_member + CASE WHEN mp.can_edit THEN 2.0 ELSE 0.0 END)::numeric, 1)
          ELSE ROUND(((v_w_proj_member * 0.5) + CASE WHEN mp.can_edit THEN 1.0 ELSE 0.0 END)::numeric, 1)
        END,
        'scoringNote', CASE
          WHEN mp.can_edit THEN 'Project team member with editing access'
          ELSE 'Project team member'
        END
      ) ORDER BY (mp.status = 'active') DESC, mp.title
    ) FILTER (WHERE mp.visible), '[]'::jsonb),
    count(*) FILTER (WHERE NOT mp.visible)::int
  INTO v_items, v_hidden_memberships
  FROM member_projects mp;

  v_hidden_projects := v_hidden_projects + v_hidden_memberships;

  -- 3. Open Tasks (Task Lead + Task Contributor deduplicated, with priority/status/deadline points)
  WITH open_tasks AS (
    SELECT t.id, t.title, t.status, t.priority, t.assigned_to, t.team_member_ids,
           t.linked_project_id, COALESCE(pr.title, t.project_title, 'Standalone task') AS project_title,
           t.start_date,
           COALESCE(
             eflow_schedule.calendar_day(NULLIF(t.deadline, '')),
             eflow_schedule.calendar_day(t.due_date)
           ) AS due_day,
           eflow_project.workload_priority_multiplier(t.priority) AS p_mult,
           eflow_project.workload_status_factor(t.status) AS s_mult,
           (public.is_admin(v_uid) OR public.can_see_task(t.id, v_uid)) AS visible
    FROM public.tasks t
    LEFT JOIN public.projects pr ON pr.id = t.linked_project_id
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.status IN ('pending_assignment', 'todo', 'in_progress', 'changes_requested', 'for_review')
      AND (pr.id IS NULL OR pr.status NOT IN ('completed', 'archived'))
      AND (t.assigned_to = p_user_id OR p_user_id = ANY(COALESCE(t.team_member_ids, '{}'::uuid[])))
  ),
  scored_tasks AS (
    SELECT ot.*,
           ROUND(((CASE WHEN ot.assigned_to = p_user_id THEN v_cfg.weight_task_lead ELSE v_cfg.weight_task_contributor END) * ot.p_mult * ot.s_mult)::numeric, 1) AS base_pts,
           (ot.status <> 'for_review' AND ot.due_day IS NOT NULL AND ot.due_day < v_today) AS is_overdue,
           (ot.status <> 'for_review' AND ot.due_day IS NOT NULL AND ot.due_day >= v_today AND ot.due_day <= v_due_soon) AS is_due_soon,
           CASE
             WHEN ot.status <> 'for_review' AND ot.due_day IS NOT NULL AND ot.due_day < v_today THEN
               CASE WHEN (v_today - ot.due_day) >= 7
                 THEN ROUND((v_cfg.weight_overdue_penalty * 1.5)::numeric, 1)
                 ELSE ROUND(v_cfg.weight_overdue_penalty::numeric, 1)
               END
             WHEN ot.status <> 'for_review' AND ot.due_day IS NOT NULL AND ot.due_day >= v_today AND ot.due_day <= v_due_soon THEN
               ROUND(v_cfg.weight_due_soon_penalty::numeric, 1)
             ELSE 0.0::numeric
           END AS risk_pts
    FROM open_tasks ot
  )
  SELECT
    v_items || COALESCE(jsonb_agg(
      jsonb_build_object(
        'kind', CASE WHEN st.assigned_to = p_user_id THEN 'task_lead' ELSE 'task_contributor' END,
        'id', st.id,
        'taskId', st.id,
        'projectId', st.linked_project_id,
        'projectTitle', st.project_title,
        'title', st.title,
        'status', st.status,
        'priority', st.priority,
        'startDate', st.start_date,
        'dueDate', st.due_day,
        'isOverdue', st.is_overdue,
        'isDueSoon', st.is_due_soon,
        'points', ROUND((st.base_pts + st.risk_pts)::numeric, 1),
        'scoringNote', concat_ws(' · ',
          'Base ' || to_char(st.base_pts, 'FM990.0'),
          CASE WHEN st.p_mult <> 1.0 THEN initcap(COALESCE(st.priority, 'medium')) || ' priority (×' || to_char(st.p_mult, 'FM0.0#') || ')' END,
          CASE WHEN st.s_mult = 0.5 THEN 'For review (×0.5)' WHEN st.s_mult = 1.15 THEN 'Rework (×1.15)' END,
          CASE WHEN st.is_overdue THEN 'Overdue (+' || to_char(st.risk_pts, 'FM990.0') || ')' WHEN st.is_due_soon THEN 'Due soon (+' || to_char(st.risk_pts, 'FM990.0') || ')' END
        )
      ) ORDER BY st.is_overdue DESC, st.due_day ASC NULLS LAST, st.title
    ) FILTER (WHERE st.visible), '[]'::jsonb),
    count(*) FILTER (WHERE NOT st.visible)::int
  INTO v_items, v_hidden_tasks
  FROM scored_tasks st;

  -- 4. Open Subtasks (Subtask Lead + Subtask Contributor deduplicated)
  WITH open_subs AS (
    SELECT s.id, s.task_id, s.title, s.status, COALESCE(s.priority, t.priority) AS priority,
           s.lead_id, s.assigned_to_ids,
           eflow_schedule.calendar_day(s.due_date) AS due_day,
           t.title AS task_title, t.linked_project_id, t.assigned_to AS parent_task_lead,
           COALESCE(pr.title, t.project_title, 'Standalone task') AS project_title,
           eflow_project.workload_priority_multiplier(COALESCE(s.priority, t.priority)) AS p_mult,
           eflow_project.workload_status_factor(s.status) AS s_mult,
           (public.is_admin(v_uid) OR public.can_see_task(t.id, v_uid)) AS visible
    FROM public.subtasks s
    JOIN public.tasks t ON t.id = s.task_id
    LEFT JOIN public.projects pr ON pr.id = t.linked_project_id
    WHERE s.status NOT IN ('completed', 'cancelled')
      AND t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.status IN ('pending_assignment', 'todo', 'in_progress', 'changes_requested', 'for_review')
      AND (pr.id IS NULL OR pr.status NOT IN ('completed', 'archived'))
      AND (s.lead_id = p_user_id OR p_user_id = ANY(COALESCE(s.assigned_to_ids, '{}'::uuid[])))
  ),
  scored_subs AS (
    SELECT os.*,
           ROUND((
             (CASE
               WHEN os.lead_id = p_user_id AND os.parent_task_lead = p_user_id THEN v_cfg.weight_subtask_lead * 0.5
               WHEN os.lead_id = p_user_id THEN v_cfg.weight_subtask_lead
               ELSE v_cfg.weight_subtask_contributor
             END) * os.p_mult * os.s_mult
           )::numeric, 1) AS base_pts,
           (os.status <> 'for_review' AND os.due_day IS NOT NULL AND os.due_day < v_today) AS is_overdue,
           (os.status <> 'for_review' AND os.due_day IS NOT NULL AND os.due_day >= v_today AND os.due_day <= v_due_soon) AS is_due_soon,
           CASE
             WHEN os.status <> 'for_review' AND os.due_day IS NOT NULL AND os.due_day < v_today THEN
               CASE WHEN (v_today - os.due_day) >= 7
                 THEN ROUND((v_cfg.weight_overdue_penalty * 1.5)::numeric, 1)
                 ELSE ROUND(v_cfg.weight_overdue_penalty::numeric, 1)
               END
             WHEN os.status <> 'for_review' AND os.due_day IS NOT NULL AND os.due_day >= v_today AND os.due_day <= v_due_soon THEN
               ROUND(v_cfg.weight_due_soon_penalty::numeric, 1)
             ELSE 0.0::numeric
           END AS risk_pts
    FROM open_subs os
  )
  SELECT
    v_items || COALESCE(jsonb_agg(
      jsonb_build_object(
        'kind', CASE WHEN ss.lead_id = p_user_id THEN 'subtask_lead' ELSE 'subtask_contributor' END,
        'id', ss.id,
        'taskId', ss.task_id,
        'projectId', ss.linked_project_id,
        'projectTitle', ss.project_title || ' · ' || ss.task_title,
        'title', ss.title,
        'status', ss.status,
        'priority', ss.priority,
        'dueDate', ss.due_day,
        'isOverdue', ss.is_overdue,
        'isDueSoon', ss.is_due_soon,
        'points', ROUND((ss.base_pts + ss.risk_pts)::numeric, 1),
        'scoringNote', concat_ws(' · ',
          'Base ' || to_char(ss.base_pts, 'FM990.0'),
          CASE WHEN ss.lead_id = p_user_id AND ss.parent_task_lead = p_user_id THEN 'Own task discount (×0.5)' END,
          CASE WHEN ss.p_mult <> 1.0 THEN initcap(COALESCE(ss.priority, 'medium')) || ' priority (×' || to_char(ss.p_mult, 'FM0.0#') || ')' END,
          CASE WHEN ss.is_overdue THEN 'Overdue (+' || to_char(ss.risk_pts, 'FM990.0') || ')' WHEN ss.is_due_soon THEN 'Due soon (+' || to_char(ss.risk_pts, 'FM990.0') || ')' END
        )
      ) ORDER BY ss.is_overdue DESC, ss.due_day ASC NULLS LAST, ss.title
    ) FILTER (WHERE ss.visible), '[]'::jsonb),
    count(*) FILTER (WHERE NOT ss.visible)::int
  INTO v_items, v_hidden_subtasks
  FROM scored_subs ss;

  -- 5. Pending Reviews waiting on this person
  WITH open_reviews AS (
    SELECT t.id, t.id AS task_id, t.linked_project_id AS project_id,
           COALESCE(pr.title, t.project_title, 'Standalone task') AS project_title,
           t.title, 'for_review'::text AS status,
           COALESCE(
             eflow_schedule.calendar_day(NULLIF(t.deadline, '')),
             eflow_schedule.calendar_day(t.due_date)
           ) AS due_day,
           (public.is_admin(v_uid) OR public.can_see_task(t.id, v_uid)) AS visible
    FROM public.tasks t
    LEFT JOIN public.projects pr ON pr.id = t.linked_project_id
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.status = 'for_review'
      AND t.reviewer_id = p_user_id
      AND (pr.id IS NULL OR pr.status NOT IN ('completed', 'archived'))
    UNION ALL
    SELECT pr.id, NULL::uuid AS task_id, pr.id AS project_id,
           pr.title AS project_title,
           'Project completion review: ' || pr.title AS title,
           'completion_review'::text AS status,
           pr.target_date AS due_day,
           (public.is_admin(v_uid) OR public.can_see_project(pr.id, v_uid)) AS visible
    FROM public.projects pr
    JOIN public.organizations o ON o.id = pr.org_id
    WHERE pr.status = 'active'
      AND pr.completion_review_status = 'requested'
      AND o.head_user_id = p_user_id
  )
  SELECT
    v_items || COALESCE(jsonb_agg(
      jsonb_build_object(
        'kind', 'pending_review',
        'id', r.id,
        'taskId', r.task_id,
        'projectId', r.project_id,
        'projectTitle', r.project_title,
        'title', r.title,
        'status', r.status,
        'dueDate', r.due_day,
        'isOverdue', false,
        'isDueSoon', false,
        'points', v_cfg.weight_pending_review,
        'scoringNote', 'Pending review queue item'
      ) ORDER BY r.due_day ASC NULLS LAST, r.title
    ) FILTER (WHERE r.visible), '[]'::jsonb),
    count(*) FILTER (WHERE NOT r.visible)::int
  INTO v_items, v_hidden_reviews
  FROM open_reviews r;

  RETURN jsonb_build_object(
    'member', jsonb_build_object(
      'userId', v_target.id,
      'fullName', v_target.full_name,
      'email', v_target.email,
      'role', v_target.role,
      'orgId', v_target.org_id,
      'orgName', COALESCE(v_target.org_name, ''),
      'isOfficeHead', COALESCE(v_target.is_office_head, false)
    ),
    'summary', v_member_summary,
    'thresholds', eflow_project.workload_settings_json(v_cfg),
    'items', v_items,
    'hiddenCounts', jsonb_build_object(
      'projects', v_hidden_projects,
      'tasks', v_hidden_tasks,
      'subtasks', v_hidden_subtasks,
      'reviews', v_hidden_reviews
    ),
    'alternatives', v_alternatives,
    'calculatedAt', now()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.save_workload_threshold_settings(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_workload_threshold_settings(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.reset_workload_threshold_settings(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_workload_threshold_settings(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.get_office_workload_summary(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_office_workload_summary(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.get_member_workload_detail(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_member_workload_detail(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
