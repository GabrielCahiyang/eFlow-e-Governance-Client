-- ============================================================================
-- Wave 3: Admin Center System & Maintenance Integrity
-- ============================================================================
-- 1. Upgrade save_general_system_settings to support audited login_portal_title
--    & login_portal_subtitle (10-key backwards compatible + 12-key full save),
--    maintenance_banner_message up to 280 chars, and support_email up to 160 chars;
--    also add audited save_login_branding_settings RPC.
-- 2. Add audit_events triggers on work_status_definitions and skill_tag_definitions
--    plus automatic Skill Tag rename propagation to profiles.skills and
--    user_professional_profiles.skills.
-- 3. Add non-destructive archived_at expiry to process_mining_snapshots,
--    expire_process_mining_snapshots() RPC honoring
--    process_mining_snapshot_retention_days, and daily pg_cron cleanup job.
-- 4. Add Admin-guarded direct Supabase Retention RPCs so Archive & Retention
--    reads and policy/hold/evaluate operations work even when the local Python
--    server is offline.
-- ============================================================================

-- 1A. Audited General Settings RPC (backwards-compatible with 10-key or 12-key payloads)
CREATE OR REPLACE FUNCTION public.save_general_system_settings(
  p_request uuid,
  p_expected jsonb,
  p_values jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  current_values jsonb;
  receipt record;
  caller uuid := auth.uid();
  v_support text;
  v_timeout_raw text;
  v_warning_raw text;
  v_timeout_min integer;
  v_warning_min integer;
  v_key_count integer;
  v_has_branding boolean;
  v_banner_enabled text;
  v_banner_msg text;
  v_login_title text;
  v_login_subtitle text;
BEGIN
  IF caller IS NULL OR NOT public.has_permission(caller, 'settings.manage') THEN
    RAISE EXCEPTION 'The settings.manage capability is required' USING ERRCODE = '42501';
  END IF;

  IF p_request IS NULL
     OR jsonb_typeof(p_values) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_expected) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid general settings payload' USING ERRCODE = '22023';
  END IF;

  SELECT count(*)::integer INTO v_key_count FROM jsonb_object_keys(p_values);
  v_has_branding := (p_values ? 'login_portal_title') OR (p_values ? 'login_portal_subtitle');

  IF (NOT v_has_branding AND v_key_count <> 10)
     OR (v_has_branding AND (v_key_count <> 12 OR NOT (p_values ?& ARRAY['login_portal_title', 'login_portal_subtitle'])))
     OR NOT (p_values ?& ARRAY[
       'organization_name',
       'organization_subtitle',
       'support_email',
       'activation_expiry_hours',
       'default_email_notifications_enabled',
       'maintenance_banner_enabled',
       'maintenance_banner_message',
       'due_soon_days',
       'session_idle_timeout_minutes',
       'session_warning_lead_minutes'
     ])
     OR jsonb_typeof(p_values->'organization_name') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'organization_subtitle') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'support_email') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'activation_expiry_hours') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'default_email_notifications_enabled') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'maintenance_banner_enabled') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'maintenance_banner_message') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'due_soon_days') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'session_idle_timeout_minutes') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_values->'session_warning_lead_minutes') IS DISTINCT FROM 'string'
     OR (v_has_branding AND (
       jsonb_typeof(p_values->'login_portal_title') IS DISTINCT FROM 'string'
       OR jsonb_typeof(p_values->'login_portal_subtitle') IS DISTINCT FROM 'string'
     )) THEN
    RAISE EXCEPTION 'Invalid general settings payload' USING ERRCODE = '22023';
  END IF;

  v_support := btrim(p_values->>'support_email');
  v_timeout_raw := btrim(p_values->>'session_idle_timeout_minutes');
  v_warning_raw := btrim(p_values->>'session_warning_lead_minutes');
  v_banner_enabled := p_values->>'maintenance_banner_enabled';
  v_banner_msg := p_values->>'maintenance_banner_message';

  IF v_timeout_raw !~ '^[0-9]{1,3}$' OR v_warning_raw !~ '^[0-9]{1,2}$' THEN
    RAISE EXCEPTION 'Session timeout and warning countdown must be whole numbers in minutes.' USING ERRCODE = '22023';
  END IF;

  v_timeout_min := v_timeout_raw::integer;
  v_warning_min := v_warning_raw::integer;

  IF v_timeout_min < 5 OR v_timeout_min > 480 THEN
    RAISE EXCEPTION 'Session inactivity timeout must be between 5 and 480 minutes.' USING ERRCODE = '22023';
  END IF;

  IF v_warning_min < 1 OR v_warning_min > 30 THEN
    RAISE EXCEPTION 'Session warning countdown must be between 1 and 30 minutes.' USING ERRCODE = '22023';
  END IF;

  IF v_warning_min >= v_timeout_min THEN
    RAISE EXCEPTION 'Session warning countdown must be shorter than the inactivity timeout.' USING ERRCODE = '22023';
  END IF;

  IF length(btrim(p_values->>'organization_name')) NOT BETWEEN 1 AND 120
     OR length(p_values->>'organization_name') > 120
     OR (p_values->>'organization_name') ~ '[[:cntrl:]]'
     OR length(p_values->>'organization_subtitle') > 160
     OR (p_values->>'organization_subtitle') ~ '[[:cntrl:]]'
     OR (v_support <> '' AND (length(v_support) > 160 OR v_support !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' OR v_support ~ '[[:cntrl:]]'))
     OR (p_values->>'activation_expiry_hours') NOT IN ('24', '72', '168')
     OR (p_values->>'default_email_notifications_enabled') NOT IN ('true', 'false')
     OR v_banner_enabled NOT IN ('true', 'false')
     OR length(v_banner_msg) > 280
     OR v_banner_msg ~ '[[:cntrl:]]'
     OR (v_banner_enabled = 'true' AND btrim(v_banner_msg) = '')
     OR (p_values->>'due_soon_days') NOT IN ('1', '2', '3', '5', '7') THEN
    RAISE EXCEPTION 'Invalid general settings values' USING ERRCODE = '22023';
  END IF;

  IF v_has_branding THEN
    v_login_title := btrim(p_values->>'login_portal_title');
    v_login_subtitle := btrim(p_values->>'login_portal_subtitle');
    IF length(v_login_title) NOT BETWEEN 1 AND 120
       OR (p_values->>'login_portal_title') ~ '[[:cntrl:]]'
       OR length(v_login_subtitle) NOT BETWEEN 1 AND 160
       OR (p_values->>'login_portal_subtitle') ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Sign-in organization label (1–120 chars) and prompt text (1–160 chars) must be valid printable text.' USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('eflow-general-system-settings', 0));

  SELECT before_data, after_data INTO receipt
  FROM public.audit_events
  WHERE actor_id = caller
    AND entity_type = 'system_config'
    AND action = 'settings.general.updated'
    AND metadata->>'request_id' = p_request::text;

  IF FOUND THEN
    IF receipt.after_data <> p_values OR receipt.before_data <> p_expected THEN
      RAISE EXCEPTION 'This settings request was already used for another change' USING ERRCODE = '22023';
    END IF;
    RETURN receipt.after_data;
  END IF;

  current_values := jsonb_build_object(
    'organization_name', COALESCE((SELECT value FROM public.system_config WHERE key = 'organization_name'), 'LEDIPO'),
    'organization_subtitle', COALESCE((SELECT value FROM public.system_config WHERE key = 'organization_subtitle'), ''),
    'support_email', COALESCE((SELECT value FROM public.system_config WHERE key = 'support_email'), ''),
    'activation_expiry_hours', COALESCE((SELECT value FROM public.system_config WHERE key = 'activation_expiry_hours'), '24'),
    'default_email_notifications_enabled', COALESCE((SELECT value FROM public.system_config WHERE key = 'default_email_notifications_enabled'), 'true'),
    'maintenance_banner_enabled', COALESCE((SELECT value FROM public.system_config WHERE key = 'maintenance_banner_enabled'), 'false'),
    'maintenance_banner_message', COALESCE((SELECT value FROM public.system_config WHERE key = 'maintenance_banner_message'), ''),
    'due_soon_days', COALESCE((SELECT value FROM public.system_config WHERE key = 'due_soon_days'), '3'),
    'session_idle_timeout_minutes', COALESCE((SELECT value FROM public.system_config WHERE key = 'session_idle_timeout_minutes'), '60'),
    'session_warning_lead_minutes', COALESCE((SELECT value FROM public.system_config WHERE key = 'session_warning_lead_minutes'), '5')
  );

  IF v_has_branding THEN
    current_values := current_values || jsonb_build_object(
      'login_portal_title', COALESCE((SELECT NULLIF(btrim(value), '') FROM public.system_config WHERE key = 'login_portal_title'), 'LEDIPO'),
      'login_portal_subtitle', COALESCE((SELECT NULLIF(btrim(value), '') FROM public.system_config WHERE key = 'login_portal_subtitle'), 'Use your official LEDIPO account.')
    );
  END IF;

  IF current_values <> p_expected THEN
    RAISE EXCEPTION 'Settings changed since loading. Reload before saving.' USING ERRCODE = '40001';
  END IF;

  INSERT INTO public.system_config (key, value, updated_at)
  SELECT key, value, now()
  FROM jsonb_each_text(p_values)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;

  INSERT INTO public.audit_events (actor_id, actor_name, entity_type, action, target_label, change_summary, before_data, after_data, metadata)
  SELECT caller, COALESCE(p.full_name, 'Admin'), 'system_config', 'settings.general.updated',
         'General System Settings',
         CASE WHEN v_has_branding THEN 'Updated general system settings and sign-in portal branding' ELSE 'Updated general system settings' END,
         current_values, p_values,
         jsonb_build_object('request_id', p_request)
  FROM public.profiles p WHERE p.id = caller;

  RETURN p_values;
END;
$function$;

-- 1B. Audited standalone Login Branding helper RPC (for backwards-compatible direct calls)
CREATE OR REPLACE FUNCTION public.save_login_branding_settings(
  p_title text,
  p_subtitle text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_title text := btrim(COALESCE(p_title, ''));
  v_subtitle text := btrim(COALESCE(p_subtitle, ''));
  v_before jsonb;
  v_after jsonb;
BEGIN
  IF v_actor IS NULL OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'The settings.manage capability is required' USING ERRCODE = '42501';
  END IF;

  IF length(v_title) NOT BETWEEN 1 AND 120 OR v_title ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Sign-in organization label must contain 1–120 printable characters.' USING ERRCODE = '22023';
  END IF;

  IF length(v_subtitle) NOT BETWEEN 1 AND 160 OR v_subtitle ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Sign-in prompt text must contain 1–160 printable characters.' USING ERRCODE = '22023';
  END IF;

  v_before := jsonb_build_object(
    'login_portal_title', COALESCE((SELECT value FROM public.system_config WHERE key = 'login_portal_title'), 'LEDIPO'),
    'login_portal_subtitle', COALESCE((SELECT value FROM public.system_config WHERE key = 'login_portal_subtitle'), 'Use your official LEDIPO account.')
  );
  v_after := jsonb_build_object(
    'login_portal_title', v_title,
    'login_portal_subtitle', v_subtitle
  );

  INSERT INTO public.system_config (key, value, updated_at)
  VALUES
    ('login_portal_title', v_title, now()),
    ('login_portal_subtitle', v_subtitle, now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;

  SELECT COALESCE(full_name, 'Admin') INTO v_actor_name FROM public.profiles WHERE id = v_actor;

  INSERT INTO public.audit_events (
    actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, before_data, after_data
  )
  VALUES (
    v_actor, v_actor_name, 'system_config', 'login_branding', 'settings.login_branding.updated',
    'Sign-In Portal Branding', 'Updated sign-in portal title and prompt text', v_before, v_after
  );

  RETURN v_after;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.save_login_branding_settings(text, text) TO authenticated;

-- 2A. Audit trigger for public.work_status_definitions
CREATE OR REPLACE FUNCTION public.audit_work_status_definition_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text := 'System';
  v_action text;
  v_summary text;
BEGIN
  IF v_actor IS NOT NULL THEN
    SELECT COALESCE(full_name, 'Admin') INTO v_actor_name FROM public.profiles WHERE id = v_actor;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_action := 'work_status.created';
    v_summary := format('Created work status "%s" (%s)', NEW.label, NEW.id);
  ELSIF COALESCE(OLD.retired, false) IS DISTINCT FROM COALESCE(NEW.retired, false) THEN
    v_action := CASE WHEN COALESCE(NEW.retired, false) THEN 'work_status.retired' ELSE 'work_status.restored' END;
    v_summary := format('%s work status "%s"', CASE WHEN COALESCE(NEW.retired, false) THEN 'Retired' ELSE 'Restored' END, NEW.label);
  ELSE
    v_action := 'work_status.updated';
    v_summary := format('Updated work status "%s" (%s)', NEW.label, NEW.id);
  END IF;

  INSERT INTO public.audit_events (
    actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, before_data, after_data
  )
  VALUES (
    v_actor,
    v_actor_name,
    'work_status_definition',
    NEW.id,
    v_action,
    NEW.label,
    v_summary,
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END,
    to_jsonb(NEW)
  );

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_work_status_definitions_audit
  AFTER INSERT OR UPDATE ON public.work_status_definitions
  FOR EACH ROW
  EXECUTE FUNCTION public.audit_work_status_definition_changes();

-- 2B. Audit trigger + automatic rename propagation for public.skill_tag_definitions
CREATE OR REPLACE FUNCTION public.audit_and_propagate_skill_tag_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text := 'System';
  v_action text;
  v_summary text;
  v_old_label text := NULL;
  v_new_label text := btrim(COALESCE(NEW.label, ''));
  v_profiles_updated integer := 0;
  v_prof_profiles_updated integer := 0;
BEGIN
  IF v_actor IS NOT NULL THEN
    SELECT COALESCE(full_name, 'Admin') INTO v_actor_name FROM public.profiles WHERE id = v_actor;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_old_label := btrim(COALESCE(OLD.label, ''));
    IF v_old_label <> '' AND v_new_label <> '' AND v_old_label IS DISTINCT FROM v_new_label THEN
      -- Propagate rename across public.profiles.skills (supports both jsonb object map & jsonb string array)
      UPDATE public.profiles
      SET skills = CASE
            WHEN jsonb_typeof(skills) = 'object' AND skills ? v_old_label THEN
              (skills - v_old_label) || jsonb_build_object(v_new_label, skills->v_old_label)
            WHEN jsonb_typeof(skills) = 'array' THEN
              COALESCE((
                SELECT jsonb_agg(DISTINCT elem_val)
                FROM (
                  SELECT CASE WHEN val = v_old_label THEN v_new_label ELSE val END AS elem_val
                  FROM jsonb_array_elements_text(skills) AS t(val)
                ) sub
              ), '[]'::jsonb)
            ELSE skills
          END,
          updated_at = now()
      WHERE skills IS NOT NULL
        AND (
          (jsonb_typeof(skills) = 'object' AND skills ? v_old_label)
          OR (jsonb_typeof(skills) = 'array' AND skills @> to_jsonb(v_old_label))
        );
      GET DIAGNOSTICS v_profiles_updated = ROW_COUNT;

      -- Propagate rename across public.user_professional_profiles.skills (jsonb array)
      UPDATE public.user_professional_profiles
      SET skills = COALESCE((
            SELECT jsonb_agg(DISTINCT elem_val)
            FROM (
              SELECT CASE WHEN val = v_old_label THEN v_new_label ELSE val END AS elem_val
              FROM jsonb_array_elements_text(skills) AS t(val)
            ) sub
          ), '[]'::jsonb),
          updated_at = now()
      WHERE skills IS NOT NULL
        AND jsonb_typeof(skills) = 'array'
        AND skills @> to_jsonb(v_old_label);
      GET DIAGNOSTICS v_prof_profiles_updated = ROW_COUNT;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_action := 'skill_tag.created';
    v_summary := format('Created skill tag "%s"', v_new_label);
  ELSIF COALESCE(OLD.retired, false) IS DISTINCT FROM COALESCE(NEW.retired, false) THEN
    v_action := CASE WHEN COALESCE(NEW.retired, false) THEN 'skill_tag.retired' ELSE 'skill_tag.restored' END;
    v_summary := format('%s skill tag "%s"', CASE WHEN COALESCE(NEW.retired, false) THEN 'Retired' ELSE 'Restored' END, v_new_label);
  ELSIF v_old_label IS DISTINCT FROM v_new_label THEN
    v_action := 'skill_tag.renamed';
    v_summary := format('Renamed skill tag "%s" → "%s" (propagated to %s profile(s))', v_old_label, v_new_label, v_profiles_updated + v_prof_profiles_updated);
  ELSE
    v_action := 'skill_tag.updated';
    v_summary := format('Updated skill tag "%s"', v_new_label);
  END IF;

  INSERT INTO public.audit_events (
    actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, before_data, after_data, metadata
  )
  VALUES (
    v_actor,
    v_actor_name,
    'skill_tag_definition',
    NEW.id,
    v_action,
    v_new_label,
    v_summary,
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END,
    to_jsonb(NEW),
    jsonb_build_object(
      'profiles_propagated', v_profiles_updated,
      'professional_profiles_propagated', v_prof_profiles_updated
    )
  );

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_skill_tag_definitions_audit_sync
  AFTER INSERT OR UPDATE ON public.skill_tag_definitions
  FOR EACH ROW
  EXECUTE FUNCTION public.audit_and_propagate_skill_tag_changes();

-- 3. Process Mining Snapshot Expiry (non-destructive archived_at + pg_cron daily cleanup)
ALTER TABLE public.process_mining_snapshots
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_process_mining_snapshots_active
  ON public.process_mining_snapshots (org_id, scope_key, saved_at DESC)
  WHERE archived_at IS NULL;

CREATE OR REPLACE FUNCTION public.expire_process_mining_snapshots()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_raw text;
  v_days integer := 90;
  v_expired integer := 0;
BEGIN
  SELECT value INTO v_raw
  FROM public.system_config
  WHERE key = 'process_mining_snapshot_retention_days';

  IF v_raw ~ '^[0-9]+$' THEN
    v_days := GREATEST(7, LEAST(3650, v_raw::integer));
  END IF;

  UPDATE public.process_mining_snapshots
  SET archived_at = now(),
      updated_at = now()
  WHERE archived_at IS NULL
    AND COALESCE(saved_at, generated_at, created_at) < now() - make_interval(days => v_days);

  GET DIAGNOSTICS v_expired = ROW_COUNT;
  RETURN v_expired;
END;
$function$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'eflow-process-mining-snapshot-expiry') THEN
      PERFORM cron.schedule(
        'eflow-process-mining-snapshot-expiry',
        '30 19 * * *',
        'select public.expire_process_mining_snapshots()'
      );
    END IF;
  END IF;
END;
$$;

-- 4. Direct Supabase Admin-Guarded Retention RPCs (works even when local Python backend is offline)
CREATE OR REPLACE FUNCTION public.retention_admin_save_policy(p_policy jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_before jsonb;
  v_after jsonb;
  v_auto_archive integer;
  v_retention_days integer;
  v_notice_days integer;
  v_require_seal boolean;
  v_auto_purge boolean;
  v_public_mode text;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'Administrator settings permission is required to manage retention policies.' USING ERRCODE = '42501';
  END IF;

  IF p_policy IS NULL OR jsonb_typeof(p_policy) <> 'object' THEN
    RAISE EXCEPTION 'Invalid retention policy payload.' USING ERRCODE = '22023';
  END IF;

  v_auto_archive := (p_policy->>'project_auto_archive_days')::integer;
  v_retention_days := (p_policy->>'archive_retention_days')::integer;
  v_notice_days := (p_policy->>'archive_retention_notice_days')::integer;
  v_require_seal := COALESCE((p_policy->>'archive_retention_require_seal')::boolean, true);
  v_auto_purge := COALESCE((p_policy->>'archive_retention_auto_purge')::boolean, false);
  v_public_mode := COALESCE(p_policy->>'archive_retention_public_mode', 'keep_manifest_purge_files');

  IF v_auto_archive IS NULL OR v_auto_archive NOT BETWEEN 1 AND 3650 THEN
    RAISE EXCEPTION 'Auto-archive delay must be between 1 and 3,650 days.' USING ERRCODE = '22023';
  END IF;
  IF v_retention_days IS NULL OR v_retention_days NOT BETWEEN 1 AND 7300 THEN
    RAISE EXCEPTION 'Archive retention period must be between 1 and 7,300 days.' USING ERRCODE = '22023';
  END IF;
  IF v_notice_days IS NULL OR v_notice_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'Pre-purge notice window must be between 1 and 365 days.' USING ERRCODE = '22023';
  END IF;
  IF v_public_mode NOT IN ('keep_manifest_purge_files', 'purge_all_public', 'keep_full_public') THEN
    RAISE EXCEPTION 'Invalid public archive mode.' USING ERRCODE = '22023';
  END IF;

  v_before := eflow_retention.policy();

  INSERT INTO public.system_config (key, value, updated_at)
  VALUES
    ('project_auto_archive_days', v_auto_archive::text, now()),
    ('archive_retention_days', v_retention_days::text, now()),
    ('archive_retention_notice_days', v_notice_days::text, now()),
    ('archive_retention_require_seal', CASE WHEN v_require_seal THEN 'true' ELSE 'false' END, now()),
    ('archive_retention_auto_purge', CASE WHEN v_auto_purge THEN 'true' ELSE 'false' END, now()),
    ('archive_retention_public_mode', v_public_mode, now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;

  v_after := eflow_retention.policy();
  SELECT COALESCE(full_name, 'Admin') INTO v_actor_name FROM public.profiles WHERE id = v_actor;

  INSERT INTO public.audit_events (
    actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, before_data, after_data
  )
  VALUES (
    v_actor, v_actor_name, 'system_config', 'archive_retention_policy', 'retention.policy_updated',
    'Archive Retention Policy',
    format('Updated retention policy (%s days retention, auto-archive %s days)', v_retention_days, v_auto_archive),
    v_before, v_after
  );

  RETURN v_after;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_get_retention_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'Administrator settings permission is required.' USING ERRCODE = '42501';
  END IF;
  RETURN eflow_retention.overview();
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_preview_project_purge(
  p_project_id uuid,
  p_public_mode text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'Administrator settings permission is required.' USING ERRCODE = '42501';
  END IF;
  RETURN eflow_retention.preview_project_purge(p_project_id, p_public_mode);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_project_legal_hold(
  p_project_id uuid,
  p_hold boolean,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'Administrator settings permission is required.' USING ERRCODE = '42501';
  END IF;
  RETURN eflow_retention.set_legal_hold(p_project_id, p_hold, p_reason, v_actor);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_evaluate_retention_due()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'Administrator settings permission is required.' USING ERRCODE = '42501';
  END IF;
  RETURN eflow_retention.evaluate_due_projects();
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_get_retention_disposition_detail(p_disposition_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) OR NOT public.has_permission(v_actor, 'settings.manage') THEN
    RAISE EXCEPTION 'Administrator settings permission is required.' USING ERRCODE = '42501';
  END IF;
  RETURN eflow_retention.disposition_detail(p_disposition_id);
END;
$function$;

GRANT EXECUTE ON FUNCTION public.retention_admin_save_policy(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_retention_overview() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_preview_project_purge(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_project_legal_hold(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_evaluate_retention_due() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_retention_disposition_detail(uuid) TO authenticated;
