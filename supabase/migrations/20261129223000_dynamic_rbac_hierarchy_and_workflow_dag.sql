-- Dynamic RBAC Hierarchy & Versioned DAG Workflow Engine
-- Applied live to Supabase project ixnfphgjyelhckjwjkdv as:
--   1. create_dynamic_rbac_hierarchy_and_workflow_dag_tables
--   2. create_workflow_dag_rpcs_and_runtime_rls
--   3. add_workflow_draft_rls_and_seed_blueprints
-- Strictly additive & backward-compatible with EflowWeb and EflowMobile.

-- 1. Role Hierarchy (unifies built-in roles & public.custom_roles into a single-parent org tree)
CREATE TABLE IF NOT EXISTS public.role_hierarchy (
  role_key text PRIMARY KEY,
  parent_role_key text REFERENCES public.role_hierarchy(role_key) ON DELETE SET NULL,
  scope_type text NOT NULL DEFAULT 'office' CHECK (scope_type IN ('global', 'office', 'project')),
  sort_order integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT role_hierarchy_no_self_parent CHECK (parent_role_key IS NULL OR parent_role_key <> role_key)
);

CREATE INDEX IF NOT EXISTS idx_role_hierarchy_parent ON public.role_hierarchy(parent_role_key);
ALTER TABLE public.role_hierarchy ENABLE ROW LEVEL SECURITY;

-- 2. Design-Time Versioned Workflow DAG Tables
CREATE TABLE IF NOT EXISTS public.workflow_blueprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_key text NOT NULL UNIQUE CHECK (workflow_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  entity_type text NOT NULL CHECK (char_length(btrim(entity_type)) BETWEEN 2 AND 60),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 240),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.workflow_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  blueprint_id uuid NOT NULL REFERENCES public.workflow_blueprints(id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  layout_direction text NOT NULL DEFAULT 'TB' CHECK (layout_direction IN ('TB', 'LR')),
  viewport_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  published_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_versions_unique_number UNIQUE (blueprint_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_workflow_versions_blueprint ON public.workflow_versions(blueprint_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_one_published
  ON public.workflow_versions(blueprint_id)
  WHERE status = 'published';

CREATE TABLE IF NOT EXISTS public.workflow_nodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES public.workflow_versions(id) ON DELETE CASCADE,
  node_key text NOT NULL CHECK (char_length(btrim(node_key)) BETWEEN 1 AND 64),
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  node_type text NOT NULL CHECK (node_type IN (
    'start', 'role_step', 'condition_gateway', 'parallel_fork',
    'parallel_join', 'system_action', 'terminal_approved', 'terminal_rejected'
  )),
  target_role_key text,
  scope_resolution text NOT NULL DEFAULT 'same_office_as_requester' CHECK (scope_resolution IN (
    'same_office_as_requester', 'specific_office', 'any_office_global',
    'project_scoped', 'reporting_parent_role'
  )),
  specific_office_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  approval_policy text NOT NULL DEFAULT 'any_one' CHECK (approval_policy IN ('any_one', 'all_in_scope')),
  join_policy text NOT NULL DEFAULT 'any_incoming' CHECK (join_policy IN ('any_incoming', 'all_incoming')),
  action_hook text,
  require_remarks_on_return boolean NOT NULL DEFAULT true,
  sla_hours integer CHECK (sla_hours IS NULL OR (sla_hours >= 1 AND sla_hours <= 2160)),
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  position_x double precision NOT NULL DEFAULT 0,
  position_y double precision NOT NULL DEFAULT 0,
  CONSTRAINT workflow_nodes_unique_key UNIQUE (version_id, node_key)
);

CREATE INDEX IF NOT EXISTS idx_workflow_nodes_version ON public.workflow_nodes(version_id);
CREATE INDEX IF NOT EXISTS idx_workflow_nodes_role ON public.workflow_nodes(target_role_key) WHERE target_role_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.workflow_edges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES public.workflow_versions(id) ON DELETE CASCADE,
  source_node_id uuid NOT NULL REFERENCES public.workflow_nodes(id) ON DELETE CASCADE,
  target_node_id uuid NOT NULL REFERENCES public.workflow_nodes(id) ON DELETE CASCADE,
  edge_type text NOT NULL DEFAULT 'approve' CHECK (edge_type IN (
    'approve', 'reject', 'return_for_revision', 'conditional', 'default'
  )),
  label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 80),
  priority integer NOT NULL DEFAULT 10,
  condition_json jsonb,
  CONSTRAINT workflow_edges_no_self_loop CHECK (source_node_id <> target_node_id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_edges_version ON public.workflow_edges(version_id);
CREATE INDEX IF NOT EXISTS idx_workflow_edges_source ON public.workflow_edges(source_node_id);
CREATE INDEX IF NOT EXISTS idx_workflow_edges_target ON public.workflow_edges(target_node_id);

-- 3. Runtime Execution & Append-Only Audit Tables
CREATE TABLE IF NOT EXISTS public.workflow_instances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  blueprint_id uuid NOT NULL REFERENCES public.workflow_blueprints(id),
  version_id uuid NOT NULL REFERENCES public.workflow_versions(id),
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  entity_title text NOT NULL DEFAULT '' CHECK (char_length(entity_title) <= 200),
  origin_office_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  project_id uuid REFERENCES public.projects(id) ON DELETE SET NULL,
  requester_id uuid NOT NULL REFERENCES public.profiles(id),
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN (
    'in_progress', 'returned', 'completed', 'rejected', 'cancelled'
  )),
  context_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflow_instances_entity ON public.workflow_instances(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_workflow_instances_status ON public.workflow_instances(status);
CREATE INDEX IF NOT EXISTS idx_workflow_instances_office ON public.workflow_instances(origin_office_id);
CREATE INDEX IF NOT EXISTS idx_workflow_instances_requester ON public.workflow_instances(requester_id);
CREATE INDEX IF NOT EXISTS idx_workflow_instances_version ON public.workflow_instances(version_id);

CREATE TABLE IF NOT EXISTS public.workflow_active_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id uuid NOT NULL REFERENCES public.workflow_instances(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES public.workflow_nodes(id),
  token_status text NOT NULL DEFAULT 'pending' CHECK (token_status IN (
    'pending', 'waiting_join', 'completed', 'cancelled'
  )),
  entered_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz,
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_workflow_tokens_instance_status ON public.workflow_active_tokens(instance_id, token_status);
CREATE INDEX IF NOT EXISTS idx_workflow_tokens_node_pending ON public.workflow_active_tokens(node_id) WHERE token_status = 'pending';

CREATE TABLE IF NOT EXISTS public.workflow_action_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id uuid NOT NULL REFERENCES public.workflow_instances(id) ON DELETE CASCADE,
  token_id uuid REFERENCES public.workflow_active_tokens(id) ON DELETE SET NULL,
  node_id uuid NOT NULL REFERENCES public.workflow_nodes(id),
  edge_taken_id uuid REFERENCES public.workflow_edges(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_role_key text,
  actor_role_name_snapshot text NOT NULL DEFAULT '',
  node_label_snapshot text NOT NULL DEFAULT '',
  action text NOT NULL CHECK (action IN (
    'start', 'approve', 'reject', 'return', 'system_advance', 'cancel', 'resubmit'
  )),
  remarks text NOT NULL DEFAULT '' CHECK (char_length(remarks) <= 1000),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  acted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflow_action_logs_instance ON public.workflow_action_logs(instance_id, acted_at DESC);
