-- Auto escalation strictly follows the next approval stage in THIS flow
-- (never falls back to auto-seeded role_hierarchy.parent_role_key = 'member').
CREATE OR REPLACE FUNCTION public.wf_resolve_node_auto_escalation_target(
  p_version_id uuid,
  p_node_id uuid,
  p_primary_role text
)
RETURNS TABLE(target_node_id uuid, target_node_label text, target_role_key text, source text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_curr_id uuid := p_node_id;
  v_visited uuid[] := ARRAY[p_node_id];
  v_depth int := 0;
  v_edge record;
  v_next_node public.workflow_nodes;
BEGIN
  IF p_version_id IS NULL OR p_node_id IS NULL OR NULLIF(btrim(COALESCE(p_primary_role, '')), '') IS NULL THEN
    RETURN;
  END IF;

  WHILE v_depth < 8 LOOP
    v_depth := v_depth + 1;
    SELECT e.* INTO v_edge
    FROM public.workflow_edges e
    WHERE e.version_id = p_version_id
      AND e.source_node_id = v_curr_id
      AND e.edge_type NOT IN ('return_for_revision', 'reject')
    ORDER BY (e.edge_type = 'default') ASC, e.priority ASC, e.id ASC
    LIMIT 1;

    IF NOT FOUND OR v_edge.target_node_id = ANY(v_visited) THEN
      EXIT;
    END IF;

    v_visited := v_visited || v_edge.target_node_id;
    SELECT * INTO v_next_node FROM public.workflow_nodes WHERE id = v_edge.target_node_id;
    IF NOT FOUND THEN
      EXIT;
    END IF;

    IF v_next_node.node_type = 'role_step'
       AND NULLIF(btrim(COALESCE(v_next_node.target_role_key, '')), '') IS NOT NULL
       AND v_next_node.target_role_key <> 'admin'
       AND v_next_node.target_role_key <> p_primary_role THEN
      RETURN QUERY SELECT v_next_node.id, v_next_node.label, v_next_node.target_role_key, 'next_stage'::text;
      RETURN;
    END IF;

    IF v_next_node.node_type IN ('terminal_approved', 'terminal_rejected') THEN
      EXIT;
    END IF;

    v_curr_id := v_next_node.id;
  END LOOP;
END;
$function$;
