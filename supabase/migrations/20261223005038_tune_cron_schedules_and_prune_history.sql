-- Reduce high-frequency pg_cron logging and retain only 7 days of cron.job_run_details
-- so Free-tier Postgres stays well under the 500 MB database limit.

DO $$
DECLARE
  v_job_id bigint;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    -- 1. Move auto-activation from every 1 minute (* * * * *) to every 15 minutes (*/15 * * * *).
    -- Minute 0 still aligns with 12:00 AM PHT (16:00 UTC) for exact start-date activation.
    FOR v_job_id IN
      SELECT jobid FROM cron.job WHERE jobname = 'eflow_auto_activate_due_projects'
    LOOP
      PERFORM cron.unschedule(v_job_id);
    END LOOP;

    PERFORM cron.schedule(
      'eflow_auto_activate_due_projects',
      '*/15 * * * *',
      'select eflow_phase7.activate_due_scheduled_projects()'
    );

    -- 2. Add a daily cleanup job (3:05 AM PHT / 19:05 UTC) to prune cron history older than 7 days.
    FOR v_job_id IN
      SELECT jobid FROM cron.job WHERE jobname = 'eflow-prune-cron-job-run-details'
    LOOP
      PERFORM cron.unschedule(v_job_id);
    END LOOP;

    PERFORM cron.schedule(
      'eflow-prune-cron-job-run-details',
      '5 19 * * *',
      $cmd$delete from cron.job_run_details where coalesce(end_time, start_time) < now() - interval '7 days'$cmd$
    );
  END IF;

  -- 3. Immediately prune existing cron history older than 7 days.
  IF to_regclass('cron.job_run_details') IS NOT NULL THEN
    DELETE FROM cron.job_run_details
    WHERE COALESCE(end_time, start_time) < now() - interval '7 days';
  END IF;
END;
$$;
