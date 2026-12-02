-- Migration: Fix Postgres three-valued NULL-boolean trap on `v_syncing` across all 9 domain decision RPCs.
-- Previously: `v_syncing boolean := (current_setting('app.wf_syncing_domain', true) = '1');`
-- In a fresh session where `app.wf_syncing_domain` is unset, `current_setting(..., true)` returns NULL,
-- making `v_syncing` NULL and `NOT v_syncing` NULL (falsy) — silently skipping workflow routing,
-- out-of-turn stage guards, and authorization checks.
-- Fix: Wrap with `COALESCE(current_setting('app.wf_syncing_domain', true), '') = '1'`.

DO $$
DECLARE
  v_rec record;
  v_def text;
  v_new_def text;
  v_patched int := 0;
  v_remaining int := 0;
BEGIN
  FOR v_rec IN
    SELECT p.oid, n.nspname || '.' || p.proname AS fn_name
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'eflow_m7' AND p.proname = 'decide_work')
       OR (n.nspname = 'eflow_project' AND p.proname IN ('certify_funding', 'decide_funding'))
       OR (n.nspname = 'public' AND p.proname IN (
         'complete_project',
         'decide_non_head_project_approval',
         'decide_petty_cash_leader_review',
         'decide_petty_cash_request',
         'decide_task_review',
         'return_project_completion_review'
       ))
    ORDER BY fn_name
  LOOP
    v_def := pg_get_functiondef(v_rec.oid);
    IF position('v_syncing boolean := (current_setting(''app.wf_syncing_domain'', true) = ''1'');' IN v_def) > 0 THEN
      v_new_def := replace(
        v_def,
        'v_syncing boolean := (current_setting(''app.wf_syncing_domain'', true) = ''1'');',
        'v_syncing boolean := (COALESCE(current_setting(''app.wf_syncing_domain'', true), '''') = ''1'');'
      );
      EXECUTE v_new_def;
      v_patched := v_patched + 1;
    END IF;
  END LOOP;

  SELECT count(*) INTO v_remaining
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'eflow_m7', 'eflow_r7', 'eflow_project', 'eflow_office_cash')
    AND p.prosrc LIKE '%v_syncing boolean := (current_setting(''app.wf_syncing_domain'', true) = ''1'');%';

  IF v_remaining > 0 THEN
    RAISE EXCEPTION 'Expected 0 unpatched v_syncing NULL-boolean guards remaining, found %', v_remaining;
  END IF;
END $$;
