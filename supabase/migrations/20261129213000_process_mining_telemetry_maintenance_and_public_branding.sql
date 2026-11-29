-- 1. Process Mining Run Telemetry & Audit Table
CREATE TABLE IF NOT EXISTS public.process_mining_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  org_name text,
  actor_id uuid NOT NULL,
  actor_name text NOT NULL DEFAULT '',
  actor_role text NOT NULL DEFAULT '',
  scope_key text NOT NULL,
  project_id uuid,
  project_title text,
  include_completed boolean NOT NULL DEFAULT true,
  from_date date,
  to_date date,
  projects_analyzed integer NOT NULL DEFAULT 0 CHECK (projects_analyzed >= 0),
  total_events integer NOT NULL DEFAULT 0 CHECK (total_events >= 0),
  total_tasks integer NOT NULL DEFAULT 0 CHECK (total_tasks >= 0),
  bottleneck_count integer NOT NULL DEFAULT 0 CHECK (bottleneck_count >= 0),
  rework_loops integer NOT NULL DEFAULT 0 CHECK (rework_loops >= 0),
  conformance_rate numeric(5, 2) CHECK (conformance_rate IS NULL OR (conformance_rate >= 0 AND conformance_rate <= 100)),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  status text NOT NULL CHECK (status IN ('completed', 'failed')),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_process_mining_runs_created_at
  ON public.process_mining_runs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_process_mining_runs_org_created
  ON public.process_mining_runs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_process_mining_runs_actor_created
  ON public.process_mining_runs (actor_id, created_at DESC);

ALTER TABLE public.process_mining_runs ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, DELETE ON public.process_mining_runs TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'process_mining_runs' AND policyname = 'process_mining_runs_insert_self'
  ) THEN
    CREATE POLICY process_mining_runs_insert_self
      ON public.process_mining_runs
      FOR INSERT
      TO authenticated
      WITH CHECK (
        actor_id = (SELECT auth.uid())
        AND public.has_permission((SELECT auth.uid()), 'navigation.team_intelligence')
        AND EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = (SELECT auth.uid()) AND p.is_active
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'process_mining_runs' AND policyname = 'process_mining_runs_select_admin_or_self'
  ) THEN
    CREATE POLICY process_mining_runs_select_admin_or_self
      ON public.process_mining_runs
      FOR SELECT
      TO authenticated
      USING (
        actor_id = (SELECT auth.uid())
        OR EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = (SELECT auth.uid())
            AND p.is_active
            AND p.role IN ('admin', 'super_admin')
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'process_mining_runs' AND policyname = 'process_mining_runs_admin_delete_aged'
  ) THEN
    CREATE POLICY process_mining_runs_admin_delete_aged
      ON public.process_mining_runs
      FOR DELETE
      TO authenticated
      USING (
        created_at < now() - interval '7 days'
        AND EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = (SELECT auth.uid())
            AND p.is_active
            AND p.role IN ('admin', 'super_admin')
        )
      );
  END IF;
END
$$;

-- 2. Process Mining Snapshots Admin Maintenance Policies
GRANT SELECT, DELETE ON public.process_mining_snapshots TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'process_mining_snapshots' AND policyname = 'process_mining_snapshots_admin_select'
  ) THEN
    CREATE POLICY process_mining_snapshots_admin_select
      ON public.process_mining_snapshots
      FOR SELECT
      TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = (SELECT auth.uid())
            AND p.is_active
            AND p.role IN ('admin', 'super_admin')
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'process_mining_snapshots' AND policyname = 'process_mining_snapshots_admin_delete'
  ) THEN
    CREATE POLICY process_mining_snapshots_admin_delete
      ON public.process_mining_snapshots
      FOR DELETE
      TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = (SELECT auth.uid())
            AND p.is_active
            AND p.role IN ('admin', 'super_admin')
        )
      );
  END IF;
END
$$;

-- 3. System Config: Public Login Branding + Process Mining Maintenance Defaults & Policies
INSERT INTO public.system_config (key, value, updated_at)
VALUES
  ('process_mining_enabled', 'true', now()),
  ('process_mining_bottleneck_median_hours', '12', now()),
  ('process_mining_bottleneck_p90_hours', '48', now()),
  ('process_mining_snapshot_retention_days', '30', now())
ON CONFLICT (key) DO NOTHING;

GRANT SELECT ON public.system_config TO anon;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'system_config' AND policyname = 'system_config_read_login_branding'
  ) THEN
    CREATE POLICY system_config_read_login_branding
      ON public.system_config
      FOR SELECT
      TO anon, authenticated
      USING (key IN ('login_portal_title', 'login_portal_subtitle'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'system_config' AND policyname = 'system_config_read_process_mining_settings'
  ) THEN
    CREATE POLICY system_config_read_process_mining_settings
      ON public.system_config
      FOR SELECT
      TO authenticated
      USING (
        key IN (
          'process_mining_enabled',
          'process_mining_bottleneck_median_hours',
          'process_mining_bottleneck_p90_hours',
          'process_mining_snapshot_retention_days'
        )
      );
  END IF;
END
$$;

-- 4. Admin-Only Process Mining Maintenance Summary (SECURITY INVOKER + RLS)
CREATE OR REPLACE FUNCTION public.admin_process_mining_maintenance_summary()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_retention_days integer := 30;
  v_raw_retention text;
  v_snapshot_count bigint := 0;
  v_stale_count bigint := 0;
  v_oldest timestamptz;
  v_newest timestamptz;
  v_run_count bigint := 0;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = v_uid AND p.is_active AND p.role IN ('admin', 'super_admin')
  ) THEN
    RAISE EXCEPTION 'Only an active administrator can inspect process mining maintenance.'
      USING ERRCODE = '42501';
  END IF;

  SELECT value INTO v_raw_retention
  FROM public.system_config
  WHERE key = 'process_mining_snapshot_retention_days';

  IF v_raw_retention ~ '^[0-9]+$' THEN
    v_retention_days := GREATEST(7, LEAST(365, v_raw_retention::integer));
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE saved_at < now() - make_interval(days => v_retention_days)),
    min(saved_at),
    max(saved_at)
  INTO v_snapshot_count, v_stale_count, v_oldest, v_newest
  FROM public.process_mining_snapshots;

  SELECT count(*) INTO v_run_count
  FROM public.process_mining_runs;

  RETURN jsonb_build_object(
    'snapshot_count', v_snapshot_count,
    'stale_snapshot_count', v_stale_count,
    'oldest_snapshot_at', v_oldest,
    'newest_snapshot_at', v_newest,
    'run_count', v_run_count,
    'retention_days', v_retention_days
  );
END;
$$;

-- 5. Admin-Only Blockchain Seal Snapshots Overview RPC
CREATE OR REPLACE FUNCTION public.admin_seal_snapshots_overview(p_limit integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_cap integer := GREATEST(1, LEAST(200, coalesce(p_limit, 50)));
  v_counts jsonb;
  v_last_sealed timestamptz;
  v_rows jsonb;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = v_uid AND p.is_active AND p.role IN ('admin', 'super_admin')
  ) THEN
    RAISE EXCEPTION 'Only an active administrator can view blockchain sealing telemetry.'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    jsonb_build_object(
      'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
      'pending', count(*) FILTER (WHERE state IN ('preparing', 'queued', 'uploading', 'broadcast', 'confirming')),
      'review_ready', count(*) FILTER (WHERE state = 'review_ready'),
      'failed', count(*) FILTER (WHERE state = 'failed'),
      'total', count(*)
    ),
    max(confirmed_at) FILTER (WHERE state = 'confirmed')
  INTO v_counts, v_last_sealed
  FROM eflow_seal.snapshots;

  SELECT coalesce(
    jsonb_agg(row_obj ORDER BY created_at DESC),
    '[]'::jsonb
  )
  INTO v_rows
  FROM (
    SELECT
      s.created_at,
      jsonb_build_object(
        'id', s.id,
        'project_id', s.project_id,
        'project_title', coalesce(p.title, s.dossier->'project'->>'title'),
        'version', s.version,
        'state', s.state,
        'manifest_hash', s.manifest_hash,
        'archive_uri', s.archive_uri,
        'tx_hash', s.tx_hash,
        'block_number', s.block_number,
        'publisher', s.publisher,
        'error', s.error,
        'attempts', s.attempts,
        'created_at', s.created_at,
        'approved_at', s.approved_at,
        'confirmed_at', s.confirmed_at
      ) AS row_obj
    FROM eflow_seal.snapshots s
    LEFT JOIN public.projects p ON p.id = s.project_id
    ORDER BY s.created_at DESC
    LIMIT v_cap
  ) sub;

  RETURN jsonb_build_object(
    'counts', v_counts,
    'last_sealed_at', v_last_sealed,
    'snapshots', v_rows
  );
END;
$$;
