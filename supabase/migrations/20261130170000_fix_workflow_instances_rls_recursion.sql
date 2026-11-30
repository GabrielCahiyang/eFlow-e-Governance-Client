-- Break mutual RLS recursion between workflow_instances, workflow_active_tokens,
-- workflow_action_logs, and workflow_versions using SECURITY DEFINER helpers.
-- Applied live to Supabase project ixnfphgjyelhckjwjkdv as:
--   fix_workflow_instances_rls_recursion

CREATE OR REPLACE FUNCTION public.wf_user_can_view_instance(p_user_id uuid, p_instance_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN p_user_id IS NULL OR p_instance_id IS NULL THEN false
    WHEN public.is_admin(p_user_id) THEN true
    ELSE EXISTS (
      SELECT 1
      FROM public.workflow_instances i
      WHERE i.id = p_instance_id
        AND (
          i.requester_id = p_user_id
          OR i.origin_office_id = (
            SELECT p.org_id FROM public.profiles p WHERE p.id = p_user_id
          )
          OR EXISTS (
            SELECT 1
            FROM public.workflow_active_tokens t
            WHERE t.instance_id = i.id
              AND public.can_act_on_workflow_token(p_user_id, t.id)
          )
        )
    )
  END;
$$;

CREATE OR REPLACE FUNCTION public.wf_version_has_instances(p_version_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.workflow_instances i
    WHERE i.version_id = p_version_id
  );
$$;

GRANT EXECUTE ON FUNCTION public.wf_user_can_view_instance(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.wf_version_has_instances(uuid) TO authenticated;

ALTER POLICY wf_instances_select_scoped
  ON public.workflow_instances
  USING (public.wf_user_can_view_instance((SELECT auth.uid()), id));

ALTER POLICY wf_tokens_select_scoped
  ON public.workflow_active_tokens
  USING (public.wf_user_can_view_instance((SELECT auth.uid()), instance_id));

ALTER POLICY wf_logs_select_scoped
  ON public.workflow_action_logs
  USING (public.wf_user_can_view_instance((SELECT auth.uid()), instance_id));

ALTER POLICY wf_versions_admin_draft_manage
  ON public.workflow_versions
  USING (
    public.is_admin((SELECT auth.uid()))
    AND status = 'draft'
    AND NOT public.wf_version_has_instances(id)
  )
  WITH CHECK (
    public.is_admin((SELECT auth.uid()))
    AND status = 'draft'
  );
