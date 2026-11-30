-- Allow Admins to discard unused draft workflow versions and archive custom approval flows
-- Applied live to Supabase project ixnfphgjyelhckjwjkdv as:
--   workflow_draft_discard_and_archive_blueprint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'workflow_versions'
      AND policyname = 'wf_versions_admin_draft_manage'
  ) THEN
    CREATE POLICY wf_versions_admin_draft_manage
      ON public.workflow_versions
      FOR ALL
      TO authenticated
      USING (
        public.is_admin((SELECT auth.uid()))
        AND status = 'draft'
        AND NOT EXISTS (
          SELECT 1
          FROM public.workflow_instances i
          WHERE i.version_id = workflow_versions.id
        )
      )
      WITH CHECK (
        public.is_admin((SELECT auth.uid()))
        AND status = 'draft'
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.wf_archive_blueprint(
  p_blueprint_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_bp record;
  v_open_count integer := 0;
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'Only Administrators can delete approval flows.'
      USING ERRCODE = '42501';
  END IF;

  SELECT id, workflow_key, name, is_active
    INTO v_bp
    FROM public.workflow_blueprints
   WHERE id = p_blueprint_id;

  IF NOT FOUND OR v_bp.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Approval flow not found or already deleted.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_bp.workflow_key IN (
    'cash_advance_approval',
    'task_review_flow',
    'project_closeout_seal',
    'office_petty_cash_flow'
  ) THEN
    RAISE EXCEPTION 'Built-in core approval flows cannot be deleted.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)
    INTO v_open_count
    FROM public.workflow_instances
   WHERE blueprint_id = p_blueprint_id
     AND status IN ('in_progress', 'returned');

  IF v_open_count > 0 THEN
    RAISE EXCEPTION 'This flow still has % active request(s) in progress. Finish or cancel them before deleting.', v_open_count
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.workflow_blueprints
     SET is_active = false,
         updated_at = now()
   WHERE id = p_blueprint_id;

  RETURN jsonb_build_object(
    'archived', true,
    'blueprint_id', v_bp.id,
    'workflow_key', v_bp.workflow_key,
    'name', v_bp.name
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.wf_archive_blueprint(uuid) TO authenticated;
