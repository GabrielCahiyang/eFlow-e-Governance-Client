REVOKE ALL ON FUNCTION public.wf_resolve_node_auto_escalation_target(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wf_resolve_node_auto_escalation_target(uuid, uuid, text) TO authenticated;
