-- Serverless Admin Backup & Storage Health telemetry for Supabase Free tier.
-- Tracks automated weekly GitHub Actions -> Google Drive backup runs and exposes
-- live DB / Storage capacity metrics exclusively to active Admins.

CREATE TABLE IF NOT EXISTS public.cloud_backup_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id text NOT NULL UNIQUE,
  trigger_source text NOT NULL DEFAULT 'schedule'
    CHECK (trigger_source IN ('schedule', 'manual')),
  status text NOT NULL
    CHECK (status IN ('completed', 'failed')),
  destination text NOT NULL DEFAULT 'Google Drive (eFlow-Backups)',
  db_plain_bytes bigint NOT NULL DEFAULT 0 CHECK (db_plain_bytes >= 0),
  db_encrypted_bytes bigint NOT NULL DEFAULT 0 CHECK (db_encrypted_bytes >= 0),
  db_sha256 text,
  toc_entries integer NOT NULL DEFAULT 0 CHECK (toc_entries >= 0),
  storage_total_objects integer NOT NULL DEFAULT 0 CHECK (storage_total_objects >= 0),
  storage_delta_objects integer NOT NULL DEFAULT 0 CHECK (storage_delta_objects >= 0),
  storage_total_bytes bigint NOT NULL DEFAULT 0 CHECK (storage_total_bytes >= 0),
  error_message text,
  workflow_run_url text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cloud_backup_runs_created_at
  ON public.cloud_backup_runs (created_at DESC);

ALTER TABLE public.cloud_backup_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cloud_backup_runs_admin_select ON public.cloud_backup_runs;
CREATE POLICY cloud_backup_runs_admin_select
  ON public.cloud_backup_runs
  FOR SELECT
  TO authenticated
  USING (public.is_admin((SELECT auth.uid())));

REVOKE ALL ON public.cloud_backup_runs FROM PUBLIC, anon;
GRANT SELECT ON public.cloud_backup_runs TO authenticated;
GRANT ALL ON public.cloud_backup_runs TO service_role;

CREATE OR REPLACE FUNCTION public.eflow_admin_storage_and_backup_health()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_db_bytes bigint;
  v_cron_bytes bigint := 0;
  v_cron_rows bigint := 0;
  v_storage_bytes bigint := 0;
  v_storage_files bigint := 0;
  v_buckets jsonb := '[]'::jsonb;
  v_runs jsonb := '[]'::jsonb;
BEGIN
  IF v_uid IS NULL OR NOT public.is_admin(v_uid) THEN
    RAISE EXCEPTION 'Admin access is required to inspect backup and storage health.'
      USING ERRCODE = '42501';
  END IF;

  v_db_bytes := pg_catalog.pg_database_size(pg_catalog.current_database());

  IF pg_catalog.to_regclass('cron.job_run_details') IS NOT NULL THEN
    v_cron_bytes := pg_catalog.pg_total_relation_size('cron.job_run_details');
    SELECT count(*) INTO v_cron_rows FROM cron.job_run_details;
  END IF;

  SELECT
    COALESCE(sum(COALESCE(NULLIF(o.metadata->>'size', '')::bigint, 0)), 0),
    count(*)
  INTO v_storage_bytes, v_storage_files
  FROM storage.objects o;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id,
        'public', b.public,
        'fileSizeLimitBytes', b.file_size_limit,
        'fileCount', COALESCE(stats.file_count, 0),
        'totalBytes', COALESCE(stats.total_bytes, 0)
      )
      ORDER BY COALESCE(stats.total_bytes, 0) DESC, b.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_buckets
  FROM storage.buckets b
  LEFT JOIN (
    SELECT
      o.bucket_id,
      count(*) AS file_count,
      COALESCE(sum(COALESCE(NULLIF(o.metadata->>'size', '')::bigint, 0)), 0) AS total_bytes
    FROM storage.objects o
    GROUP BY o.bucket_id
  ) stats ON stats.bucket_id = b.id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'snapshotId', r.snapshot_id,
        'triggerSource', r.trigger_source,
        'status', r.status,
        'destination', r.destination,
        'dbPlainBytes', r.db_plain_bytes,
        'dbEncryptedBytes', r.db_encrypted_bytes,
        'dbSha256', r.db_sha256,
        'tocEntries', r.toc_entries,
        'storageTotalObjects', r.storage_total_objects,
        'storageDeltaObjects', r.storage_delta_objects,
        'storageTotalBytes', r.storage_total_bytes,
        'errorMessage', r.error_message,
        'workflowRunUrl', r.workflow_run_url,
        'startedAt', r.started_at,
        'completedAt', r.completed_at,
        'createdAt', r.created_at
      )
      ORDER BY r.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_runs
  FROM (
    SELECT *
    FROM public.cloud_backup_runs
    ORDER BY created_at DESC
    LIMIT 15
  ) r;

  RETURN jsonb_build_object(
    'checkedAt', now(),
    'database', jsonb_build_object(
      'sizeBytes', v_db_bytes,
      'limitBytes', 524288000,
      'cronLogBytes', v_cron_bytes,
      'cronLogRows', v_cron_rows,
      'activeUsers', (SELECT count(*) FROM public.profiles WHERE is_active = true),
      'projects', (SELECT count(*) FROM public.projects),
      'tasks', (SELECT count(*) FROM public.tasks WHERE deleted_at IS NULL)
    ),
    'storage', jsonb_build_object(
      'totalBytes', v_storage_bytes,
      'limitBytes', 1073741824,
      'totalFiles', v_storage_files,
      'buckets', v_buckets
    ),
    'schedule', jsonb_build_object(
      'cronUtc', '0 19 * * 6',
      'labelPht', 'Every Sunday · 03:00AM PHT',
      'destination', 'Private Google Drive (eFlow-Backups)',
      'encryption', 'AES-256-CBC (PBKDF2)',
      'retentionSnapshots', 12
    ),
    'recentRuns', v_runs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.eflow_admin_storage_and_backup_health() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.eflow_admin_storage_and_backup_health() TO authenticated;
