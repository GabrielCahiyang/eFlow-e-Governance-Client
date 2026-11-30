-- Strict Active-Project Publish Lock for Approval Flows
-- Applied live to Supabase project ixnfphgjyelhckjwjkdv as:
--   workflow_strict_active_project_publish_lock

CREATE OR REPLACE FUNCTION public.wf_check_publish_lock()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_active_project_count int := 0;
  v_active_projects jsonb := '[]'::jsonb;
  v_open_instance_count int := 0;
  v_open_instances jsonb := '[]'::jsonb;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Administrators can check approval flow publish readiness.' USING ERRCODE = '42501';
  END IF;

  SELECT count(*)::int
    INTO v_active_project_count
  FROM public.projects p
  WHERE p.status NOT IN ('completed', 'archived');

  SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO v_active_projects
  FROM (
    SELECT jsonb_build_object(
      'id', p.id,
      'title', COALESCE(NULLIF(btrim(p.title), ''), 'Untitled Project'),
      'status', p.status,
      'org_name', o.name
    ) AS item
    FROM public.projects p
    LEFT JOIN public.organizations o ON o.id = p.org_id
    WHERE p.status NOT IN ('completed', 'archived')
    ORDER BY p.updated_at DESC NULLS LAST, p.title ASC
    LIMIT 25
  ) sub;

  SELECT count(*)::int
    INTO v_open_instance_count
  FROM public.workflow_instances i
  WHERE i.status IN ('in_progress', 'returned');

  SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO v_open_instances
  FROM (
    SELECT jsonb_build_object(
      'id', i.id,
      'entity_title', COALESCE(NULLIF(btrim(i.entity_title), ''), bp.name),
      'status', i.status,
      'workflow_name', bp.name
    ) AS item
    FROM public.workflow_instances i
    JOIN public.workflow_blueprints bp ON bp.id = i.blueprint_id
    WHERE i.status IN ('in_progress', 'returned')
    ORDER BY i.started_at DESC
    LIMIT 25
  ) sub;

  RETURN jsonb_build_object(
    'can_publish', (v_active_project_count = 0 AND v_open_instance_count = 0),
    'active_project_count', v_active_project_count,
    'active_projects', v_active_projects,
    'open_instance_count', v_open_instance_count,
    'open_instances', v_open_instances
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.wf_check_publish_lock() TO authenticated;

CREATE OR REPLACE FUNCTION public.wf_publish_version(p_version_id uuid, p_allow_unstaffed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_ver public.workflow_versions;
  v_bp public.workflow_blueprints;
  v_check jsonb;
  v_active_project_count int := 0;
  v_sample_projects text := '';
  v_open_instance_count int := 0;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Admin can publish approval flows.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_ver FROM public.workflow_versions WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Draft version not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_ver.status <> 'draft' THEN
    RAISE EXCEPTION 'Only draft versions can be published.' USING ERRCODE = '22023';
  END IF;

  SELECT count(*)::int
    INTO v_active_project_count
  FROM public.projects p
  WHERE p.status NOT IN ('completed', 'archived');

  IF v_active_project_count > 0 THEN
    SELECT string_agg(sub.title, ', ')
      INTO v_sample_projects
    FROM (
      SELECT COALESCE(NULLIF(btrim(p.title), ''), 'Untitled Project') AS title
      FROM public.projects p
      WHERE p.status NOT IN ('completed', 'archived')
      ORDER BY p.updated_at DESC NULLS LAST, p.title ASC
      LIMIT 3
    ) sub;

    RAISE EXCEPTION 'Cannot publish while % active % open (%). Complete or archive all active projects before publishing a new version.',
      v_active_project_count,
      CASE WHEN v_active_project_count = 1 THEN 'project is' ELSE 'projects are' END,
      CASE
        WHEN v_active_project_count > 3 THEN format('%s, +%s more', v_sample_projects, v_active_project_count - 3)
        ELSE v_sample_projects
      END
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int
    INTO v_open_instance_count
  FROM public.workflow_instances i
  WHERE i.status IN ('in_progress', 'returned');

  IF v_open_instance_count > 0 THEN
    RAISE EXCEPTION 'Cannot publish while % open approval % still in progress. Finish or resolve all open approvals before publishing a new version.',
      v_open_instance_count,
      CASE WHEN v_open_instance_count = 1 THEN 'request is' ELSE 'requests are' END
      USING ERRCODE = 'P0001';
  END IF;

  v_check := public.wf_validate_version(p_version_id);
  IF NOT COALESCE((v_check->>'valid')::boolean, false) THEN
    RAISE EXCEPTION 'Fix the flow issues before publishing: %', COALESCE(v_check->'errors'->0->>'message', 'Invalid flow')
      USING ERRCODE = '22023';
  END IF;

  IF NOT p_allow_unstaffed AND jsonb_array_length(COALESCE(v_check->'warnings', '[]'::jsonb)) > 0 THEN
    RETURN jsonb_build_object(
      'published', false,
      'requires_confirmation', true,
      'warnings', v_check->'warnings'
    );
  END IF;

  UPDATE public.workflow_versions
  SET status = 'archived', updated_at = now()
  WHERE blueprint_id = v_ver.blueprint_id AND status = 'published';

  UPDATE public.workflow_versions
  SET status = 'published',
      published_by = v_actor,
      published_at = now(),
      updated_at = now()
  WHERE id = p_version_id;

  SELECT * INTO v_bp FROM public.workflow_blueprints WHERE id = v_ver.blueprint_id;
  SELECT full_name INTO v_actor_name FROM public.profiles WHERE id = v_actor;

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, after_data)
  VALUES (
    v_actor,
    COALESCE(v_actor_name, 'Admin'),
    'workflow_version',
    p_version_id::text,
    'publish',
    format('%s (v%s)', v_bp.name, v_ver.version_number),
    format('Published %s version %s', v_bp.name, v_ver.version_number),
    jsonb_build_object('blueprint_id', v_bp.id, 'workflow_key', v_bp.workflow_key, 'version_number', v_ver.version_number)
  );

  RETURN jsonb_build_object(
    'published', true,
    'version_id', p_version_id,
    'version_number', v_ver.version_number,
    'warnings', COALESCE(v_check->'warnings', '[]'::jsonb)
  );
END;
$function$;
