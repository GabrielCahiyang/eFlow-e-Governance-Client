import { supabase } from "../../../../lib/supabase";
import type {
  GraphValidationResult,
  PendingWorkflowApproval,
  WorkflowActionLogRecord,
  WorkflowActiveEntityState,
  WorkflowApprovalJourney,
  WorkflowApprovalPolicy,
  WorkflowBlueprint,
  WorkflowBudgetLockEntry,
  WorkflowBudgetMonetaryLockStatus,
  WorkflowEdgeRecord,
  WorkflowEdgeType,
  WorkflowInstanceDetail,
  WorkflowInstanceStatus,
  WorkflowJoinPolicy,
  WorkflowLayoutDirection,
  WorkflowNodeRecord,
  WorkflowNodeType,
  WorkflowOfficeOption,
  WorkflowPublishLockStatus,
  WorkflowScopeResolution,
  WorkflowSodEscalationMode,
  WorkflowStaffMember,
  WorkflowSyncedThreshold,
  WorkflowVersionGraph,
  WorkflowVersionStatus,
  WorkflowVersionSummary,
} from "../types";

export const BUILTIN_WORKFLOW_KEYS = new Set<string>([
  "cash_advance_approval",
  "task_review_flow",
  "subtask_review_flow",
  "project_opening_approval",
  "project_funding_approval",
  "project_closeout_seal",
  "office_petty_cash_flow",
]);

export const WORKFLOWS_CHANGED_EVENT = "eflow:workflows-changed";

export function announceWorkflowsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(WORKFLOWS_CHANGED_EVENT));
  }
}

function mapVersionSummary(row: Record<string, any>): WorkflowVersionSummary {
  return {
    id: String(row.id),
    blueprintId: String(row.blueprint_id),
    versionNumber: Number(row.version_number) || 1,
    status: (row.status as WorkflowVersionStatus) || "draft",
    layoutDirection: row.layout_direction === "LR" ? "LR" : "TB",
    publishedAt: typeof row.published_at === "string" ? row.published_at : null,
    updatedAt: String(row.updated_at || row.created_at || ""),
  };
}

function mapNodeRow(row: Record<string, any>): WorkflowNodeRecord {
  return {
    id: String(row.id),
    versionId: String(row.version_id),
    nodeKey: String(row.node_key),
    label: String(row.label),
    nodeType: (row.node_type as WorkflowNodeType) || "role_step",
    targetRoleKey: row.target_role_key ? String(row.target_role_key) : null,
    scopeResolution:
      (row.scope_resolution as WorkflowScopeResolution) || "same_office_as_requester",
    specificOfficeId: row.specific_office_id ? String(row.specific_office_id) : null,
    approvalPolicy: (row.approval_policy as WorkflowApprovalPolicy) || "any_one",
    joinPolicy: (row.join_policy as WorkflowJoinPolicy) || "any_incoming",
    actionHook: row.action_hook ? String(row.action_hook) : null,
    requireRemarksOnReturn: row.require_remarks_on_return !== false,
    slaHours: typeof row.sla_hours === "number" ? row.sla_hours : null,
    configJson:
      row.config_json && typeof row.config_json === "object"
        ? (row.config_json as Record<string, unknown>)
        : {},
    positionX: Number(row.position_x) || 0,
    positionY: Number(row.position_y) || 0,
  };
}

function mapEdgeRow(row: Record<string, any>): WorkflowEdgeRecord {
  return {
    id: String(row.id),
    versionId: String(row.version_id),
    sourceNodeId: String(row.source_node_id),
    targetNodeId: String(row.target_node_id),
    edgeType: (row.edge_type as WorkflowEdgeType) || "approve",
    label: String(row.label || ""),
    priority: Number(row.priority) || 10,
    conditionJson:
      row.condition_json && typeof row.condition_json === "object"
        ? (row.condition_json as Record<string, unknown>)
        : null,
  };
}

export async function fetchWorkflowBlueprints(): Promise<WorkflowBlueprint[]> {
  const [bpRes, verRes] = await Promise.all([
    supabase
      .from("workflow_blueprints")
      .select("*")
      .eq("is_active", true)
      .order("name", { ascending: true }),
    supabase
      .from("workflow_versions")
      .select("id, blueprint_id, version_number, status, layout_direction, published_at, updated_at, created_at")
      .order("version_number", { ascending: false }),
  ]);

  if (bpRes.error) throw bpRes.error;
  if (verRes.error) throw verRes.error;

  const versionsByBp = new Map<string, WorkflowVersionSummary[]>();
  for (const row of verRes.data || []) {
    const mapped = mapVersionSummary(row as Record<string, any>);
    const list = versionsByBp.get(mapped.blueprintId) || [];
    list.push(mapped);
    versionsByBp.set(mapped.blueprintId, list);
  }

  return (bpRes.data || []).map((row: Record<string, any>) => ({
    id: String(row.id),
    workflowKey: String(row.workflow_key),
    name: String(row.name),
    entityType: String(row.entity_type),
    description: String(row.description || ""),
    isActive: row.is_active !== false,
    versions: versionsByBp.get(String(row.id)) || [],
  }));
}

export async function fetchWorkflowVersionGraph(
  versionId: string,
): Promise<WorkflowVersionGraph> {
  const [verRes, nodesRes, edgesRes] = await Promise.all([
    supabase
      .from("workflow_versions")
      .select("id, blueprint_id, version_number, status, layout_direction, published_at, updated_at, created_at")
      .eq("id", versionId)
      .single(),
    supabase
      .from("workflow_nodes")
      .select("*")
      .eq("version_id", versionId)
      .order("position_y", { ascending: true }),
    supabase
      .from("workflow_edges")
      .select("*")
      .eq("version_id", versionId)
      .order("priority", { ascending: true }),
  ]);

  if (verRes.error) throw verRes.error;
  if (nodesRes.error) throw nodesRes.error;
  if (edgesRes.error) throw edgesRes.error;

  return {
    version: mapVersionSummary(verRes.data as Record<string, any>),
    nodes: (nodesRes.data || []).map((r: Record<string, any>) => mapNodeRow(r)),
    edges: (edgesRes.data || []).map((r: Record<string, any>) => mapEdgeRow(r)),
  };
}

export async function fetchWorkflowStaffAndOffices(): Promise<{
  staff: WorkflowStaffMember[];
  offices: WorkflowOfficeOption[];
}> {
  const [profilesRes, orgsRes] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, full_name, role, custom_role_key, org_id, is_active")
      .eq("is_active", true)
      .order("full_name", { ascending: true }),
    supabase
      .from("organizations")
      .select("id, name")
      .eq("is_active", true)
      .order("name", { ascending: true }),
  ]);

  if (profilesRes.error) throw profilesRes.error;
  if (orgsRes.error) throw orgsRes.error;

  const staff: WorkflowStaffMember[] = (profilesRes.data || []).map((row: Record<string, any>) => {
    const customRoleKey = row.custom_role_key ? String(row.custom_role_key).trim() || null : null;
    const role = String(row.role || "member");
    return {
      id: String(row.id),
      fullName: String(row.full_name || "Staff"),
      role,
      customRoleKey,
      effectiveRoleKey: customRoleKey || role,
      orgId: row.org_id ? String(row.org_id) : null,
      isActive: row.is_active !== false,
    };
  });

  const offices: WorkflowOfficeOption[] = (orgsRes.data || []).map((row: Record<string, any>) => ({
    id: String(row.id),
    name: String(row.name || "Office"),
  }));

  return { staff, offices };
}

export async function createWorkflowBlueprint(input: {
  name: string;
  entityType: string;
  description?: string;
}): Promise<{ blueprintId: string; workflowKey: string; versionId: string }> {
  const { data, error } = await supabase.rpc("wf_create_blueprint", {
    p_name: input.name.trim(),
    p_entity_type: input.entityType,
    p_description: (input.description || "").trim(),
  });
  if (error) throw error;
  const payload = (data || {}) as Record<string, any>;
  announceWorkflowsChanged();
  return {
    blueprintId: String(payload.blueprint_id),
    workflowKey: String(payload.workflow_key),
    versionId: String(payload.version_id),
  };
}

export async function cloneWorkflowToDraft(blueprintId: string): Promise<string> {
  const { data, error } = await supabase.rpc("wf_clone_to_draft", {
    p_blueprint_id: blueprintId,
  });
  if (error) throw error;
  announceWorkflowsChanged();
  return String(data);
}

export async function restoreArchivedWorkflowVersion(sourceVersionId: string): Promise<string> {
  const { data, error } = await supabase.rpc("wf_restore_archived_version", {
    p_source_version_id: sourceVersionId,
  });
  if (error) throw error;
  announceWorkflowsChanged();
  return String(data);
}

export async function restoreDefaultWorkflow(blueprintId: string): Promise<string> {
  const { data, error } = await supabase.rpc("wf_restore_default_flow", {
    p_blueprint_id: blueprintId,
  });
  if (error) throw error;
  announceWorkflowsChanged();
  return String(data);
}

export async function discardDraftWorkflowVersion(versionId: string): Promise<void> {
  const { error } = await supabase
    .from("workflow_versions")
    .delete()
    .eq("id", versionId)
    .eq("status", "draft");
  if (error) throw error;
  announceWorkflowsChanged();
}

export async function deleteWorkflowBlueprint(
  blueprintId: string,
): Promise<{ archived: boolean; blueprintId: string; name: string }> {
  const { data, error } = await supabase.rpc("wf_archive_blueprint", {
    p_blueprint_id: blueprintId,
  });
  if (error) throw error;
  const payload = (data || {}) as Record<string, any>;
  announceWorkflowsChanged();
  return {
    archived: Boolean(payload.archived),
    blueprintId: String(payload.blueprint_id || blueprintId),
    name: String(payload.name || ""),
  };
}

export async function renameWorkflowBlueprint(
  blueprintId: string,
  name: string,
  description = "",
): Promise<{ id: string; name: string; description: string }> {
  const { data, error } = await supabase.rpc("wf_rename_blueprint", {
    p_blueprint_id: blueprintId,
    p_name: name.trim(),
    p_description: description.trim(),
  });
  if (error) throw error;
  const payload = (data || {}) as Record<string, any>;
  announceWorkflowsChanged();
  return {
    id: String(payload.id || blueprintId),
    name: String(payload.name || name.trim()),
    description: String(payload.description || description.trim()),
  };
}

export async function duplicateWorkflowBlueprint(input: {
  name: string;
  entityType: string;
  description?: string;
  layoutDirection: WorkflowLayoutDirection;
  nodes: readonly WorkflowNodeRecord[];
  edges: readonly WorkflowEdgeRecord[];
}): Promise<{ blueprintId: string; workflowKey: string; versionId: string }> {
  const created = await createWorkflowBlueprint({
    name: input.name,
    entityType: input.entityType,
    description: input.description,
  });
  const idMap = new Map<string, string>();
  const clonedNodes: WorkflowNodeRecord[] = input.nodes.map((node) => {
    const newId = crypto.randomUUID();
    idMap.set(node.id, newId);
    return {
      ...node,
      id: newId,
      versionId: created.versionId,
    };
  });
  const clonedEdges: WorkflowEdgeRecord[] = input.edges
    .map((edge): WorkflowEdgeRecord | null => {
      const sourceNodeId = idMap.get(edge.sourceNodeId);
      const targetNodeId = idMap.get(edge.targetNodeId);
      if (!sourceNodeId || !targetNodeId) return null;
      return {
        ...edge,
        id: String(crypto.randomUUID()),
        versionId: created.versionId,
        sourceNodeId,
        targetNodeId,
      };
    })
    .filter((item): item is WorkflowEdgeRecord => item !== null);

  await saveDraftWorkflowGraph(
    created.versionId,
    input.layoutDirection,
    clonedNodes,
    clonedEdges,
  );
  return created;
}

/**
 * Saves an editable draft graph safely under draft-only Admin RLS:
 * upserts nodes, replaces edges, deletes removed draft nodes, updates layout,
 * and returns fresh server-side validation.
 */
export async function saveDraftWorkflowGraph(
  versionId: string,
  layoutDirection: WorkflowLayoutDirection,
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): Promise<{ nodes: WorkflowNodeRecord[]; edges: WorkflowEdgeRecord[]; validation: GraphValidationResult }> {
  // 1. Ensure each node has a valid UUID & unique nodeKey within this draft
  const idMap = new Map<string, string>();
  const usedKeys = new Set<string>();
  const preparedNodes = nodes.map((node, index) => {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(node.id);
    const dbId = isUuid ? node.id : crypto.randomUUID();
    idMap.set(node.id, dbId);

    let key = (node.nodeKey || `step_${index + 1}`)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .slice(0, 56);
    if (!key) key = `step_${index + 1}`;
    let candidate = key;
    let suffix = 2;
    while (usedKeys.has(candidate)) {
      candidate = `${key.slice(0, 50)}_${suffix++}`;
    }
    usedKeys.add(candidate);

    return {
      id: dbId,
      version_id: versionId,
      node_key: candidate,
      label: node.label.trim().slice(0, 80) || "Approval Step",
      node_type: node.nodeType,
      target_role_key: node.nodeType === "role_step" ? node.targetRoleKey : null,
      scope_resolution: node.scopeResolution || "same_office_as_requester",
      specific_office_id: node.specificOfficeId || null,
      approval_policy: node.approvalPolicy || "any_one",
      join_policy: node.joinPolicy || "any_incoming",
      action_hook: node.actionHook || null,
      require_remarks_on_return: node.requireRemarksOnReturn !== false,
      sla_hours: node.slaHours ?? null,
      config_json: node.configJson || {},
      position_x: Math.round(node.positionX),
      position_y: Math.round(node.positionY),
    };
  });

  // Fetch existing draft node IDs so we can clean up removed nodes AFTER upserting new ones
  const existingNodesRes = await supabase
    .from("workflow_nodes")
    .select("id")
    .eq("version_id", versionId);
  if (existingNodesRes.error) throw existingNodesRes.error;
  const keepNodeIds = new Set(preparedNodes.map((n) => n.id));
  const staleNodeIds = (existingNodesRes.data || [])
    .map((r: { id: string }) => String(r.id))
    .filter((id) => !keepNodeIds.has(id));

  // Clear draft edges first (safe under draft-only RLS) so node key updates never conflict
  const clearEdgesRes = await supabase
    .from("workflow_edges")
    .delete()
    .eq("version_id", versionId);
  if (clearEdgesRes.error) throw clearEdgesRes.error;

  if (staleNodeIds.length > 0) {
    const deleteNodesRes = await supabase
      .from("workflow_nodes")
      .delete()
      .in("id", staleNodeIds);
    if (deleteNodesRes.error) throw deleteNodesRes.error;
  }

  if (preparedNodes.length > 0) {
    const upsertNodesRes = await supabase
      .from("workflow_nodes")
      .upsert(preparedNodes, { onConflict: "id" });
    if (upsertNodesRes.error) throw upsertNodesRes.error;
  }

  const preparedEdges = edges
    .map((edge) => {
      const sourceId = idMap.get(edge.sourceNodeId) || edge.sourceNodeId;
      const targetId = idMap.get(edge.targetNodeId) || edge.targetNodeId;
      if (!keepNodeIds.has(sourceId) || !keepNodeIds.has(targetId) || sourceId === targetId) {
        return null;
      }
      return {
        version_id: versionId,
        source_node_id: sourceId,
        target_node_id: targetId,
        edge_type: edge.edgeType,
        label: (edge.label || "").trim().slice(0, 80),
        priority: Number.isFinite(edge.priority) ? edge.priority : 10,
        condition_json: edge.conditionJson ?? null,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (preparedEdges.length > 0) {
    const insertEdgesRes = await supabase.from("workflow_edges").insert(preparedEdges);
    if (insertEdgesRes.error) throw insertEdgesRes.error;
  }

  const updateVerRes = await supabase
    .from("workflow_versions")
    .update({
      layout_direction: layoutDirection,
      updated_at: new Date().toISOString(),
    })
    .eq("id", versionId);
  if (updateVerRes.error) throw updateVerRes.error;

  const [fresh, valRes] = await Promise.all([
    fetchWorkflowVersionGraph(versionId),
    supabase.rpc("wf_validate_version", { p_version_id: versionId }),
  ]);
  if (valRes.error) throw valRes.error;

  announceWorkflowsChanged();
  return {
    nodes: fresh.nodes,
    edges: fresh.edges,
    validation: (valRes.data as GraphValidationResult) || { valid: true, errors: [], warnings: [] },
  };
}

export async function fetchWorkflowPublishLock(): Promise<WorkflowPublishLockStatus> {
  const { data, error } = await supabase.rpc("wf_check_publish_lock");
  if (error) throw error;
  const payload = (data || {}) as Record<string, any>;
  const activeProjects = Array.isArray(payload.active_projects)
    ? payload.active_projects.map((row: Record<string, any>) => ({
        id: String(row.id),
        title: String(row.title || "Untitled Project"),
        status: String(row.status || "active"),
        orgName: row.org_name ? String(row.org_name) : null,
      }))
    : [];
  const openInstances = Array.isArray(payload.open_instances)
    ? payload.open_instances.map((row: Record<string, any>) => ({
        id: String(row.id),
        entityTitle: String(row.entity_title || "Approval Request"),
        status: String(row.status || "in_progress"),
        workflowName: String(row.workflow_name || "Approval Flow"),
      }))
    : [];
  const activeProjectCount = Number(payload.active_project_count) || activeProjects.length;
  const openInstanceCount = Number(payload.open_instance_count) || openInstances.length;
  return {
    canPublish:
      typeof payload.can_publish === "boolean"
        ? payload.can_publish
        : activeProjectCount === 0 && openInstanceCount === 0,
    activeProjectCount,
    activeProjects,
    openInstanceCount,
    openInstances,
  };
}

function normalizeSyncedThresholdMap(
  raw: unknown,
): Record<string, WorkflowSyncedThreshold[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, WorkflowSyncedThreshold[]> = {};
  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    result[key] = list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => {
        const rawOp = String(item.op || "gte");
        const op: WorkflowSyncedThreshold["op"] =
          rawOp === "gt" || rawOp === "gte" || rawOp === "lt" || rawOp === "lte"
            ? rawOp
            : "gte";
        return {
          nodeKey: String(item.nodeKey || ""),
          label: String(item.label || ""),
          field: String(item.field || "amount"),
          op,
          value: Number(item.value) || 0,
        };
      });
  }
  return result;
}

function mapBudgetLockEntry(row: Record<string, any>): WorkflowBudgetLockEntry {
  return {
    budgetId: String(row.budgetId || ""),
    orgId: String(row.orgId || ""),
    orgName: String(row.orgName || "Office"),
    fiscalYear: Number(row.fiscalYear) || new Date().getFullYear(),
    status: String(row.status || "draft"),
    lockedAt: typeof row.lockedAt === "string" ? row.lockedAt : null,
    pettyCashLimit: Number(row.pettyCashLimit) || 30000,
    perReceiptLimit: Number(row.perReceiptLimit) || 5000,
    allowReceiptLimitOverride: Boolean(row.allowReceiptLimitOverride),
    liquidationDueDays: Number(row.liquidationDueDays) || 15,
    approvalFlowThresholds: normalizeSyncedThresholdMap(row.approvalFlowThresholds),
    lastWorkflowThresholdSyncAt:
      typeof row.lastWorkflowThresholdSyncAt === "string"
        ? row.lastWorkflowThresholdSyncAt
        : null,
    lastWorkflowThresholdSyncSummary:
      typeof row.lastWorkflowThresholdSyncSummary === "string"
        ? row.lastWorkflowThresholdSyncSummary
        : null,
  };
}

export async function fetchBudgetMonetaryLockStatus(): Promise<WorkflowBudgetMonetaryLockStatus> {
  const { data, error } = await supabase.rpc("wf_budget_monetary_lock_status");
  if (error) {
    if (error.code === "42883" || error.code === "PGRST202") {
      return {
        locked: false,
        fiscalYear: new Date().getFullYear(),
        lockedBudgets: [],
        unlockedBudgets: [],
        officePettyCashCap: 30000,
        perReceiptLimit: 5000,
        allowReceiptLimitOverride: false,
        liquidationDueDays: 15,
        publishedThresholds: {},
      };
    }
    throw error;
  }
  const payload = (data || {}) as Record<string, any>;
  return {
    locked: Boolean(payload.locked),
    fiscalYear: Number(payload.fiscalYear) || new Date().getFullYear(),
    lockedBudgets: Array.isArray(payload.lockedBudgets)
      ? payload.lockedBudgets.map((r: Record<string, any>) => mapBudgetLockEntry(r))
      : [],
    unlockedBudgets: Array.isArray(payload.unlockedBudgets)
      ? payload.unlockedBudgets.map((r: Record<string, any>) => mapBudgetLockEntry(r))
      : [],
    officePettyCashCap: Number(payload.officePettyCashCap) || 30000,
    perReceiptLimit: Number(payload.perReceiptLimit) || 5000,
    allowReceiptLimitOverride: Boolean(payload.allowReceiptLimitOverride),
    liquidationDueDays: Number(payload.liquidationDueDays) || 15,
    publishedThresholds: normalizeSyncedThresholdMap(payload.publishedThresholds),
  };
}

export async function fetchActiveEntityStates(
  entityType: string,
  entityIds: readonly string[],
): Promise<Record<string, WorkflowActiveEntityState>> {
  const unique = Array.from(new Set(entityIds.filter(Boolean)));
  if (unique.length === 0) return {};
  const { data, error } = await supabase.rpc("wf_active_entity_states", {
    p_entity_type: entityType,
    p_entity_ids: unique,
  });
  if (error) {
    if (error.code === "42883" || error.code === "PGRST202") return {};
    throw error;
  }
  const payload = (data || {}) as Record<string, Record<string, any>>;
  const result: Record<string, WorkflowActiveEntityState> = {};
  for (const [entityId, row] of Object.entries(payload)) {
    if (!row || typeof row !== "object") continue;
    result[entityId] = {
      instanceId: String(row.instanceId || ""),
      workflowKey: String(row.workflowKey || ""),
      workflowName: String(row.workflowName || "Approval Flow"),
      instanceStatus: (row.instanceStatus as WorkflowInstanceStatus) || "in_progress",
      tokenId: row.tokenId ? String(row.tokenId) : null,
      nodeId: row.nodeId ? String(row.nodeId) : null,
      nodeLabel: row.nodeLabel ? String(row.nodeLabel) : null,
      targetRoleKey: row.targetRoleKey ? String(row.targetRoleKey) : null,
      targetRoleLabel: row.targetRoleLabel ? String(row.targetRoleLabel) : null,
      approvalPolicy: (row.approvalPolicy as WorkflowApprovalPolicy) || "any_one",
      approvalsRecorded: Number(row.approvalsRecorded) || 0,
      approvalsRequired: Number(row.approvalsRequired) || 1,
      dueAt: typeof row.dueAt === "string" ? row.dueAt : null,
      canAct: Boolean(row.canAct),
      canReturn: Boolean(row.canReturn),
      canReject: Boolean(row.canReject),
      currentStepIndex:
        typeof row.currentStepIndex === "number" ? row.currentStepIndex : null,
      totalSteps: typeof row.totalSteps === "number" ? row.totalSteps : 0,
      completedSteps: typeof row.completedSteps === "number" ? row.completedSteps : 0,
      currentAssignees: Array.isArray(row.currentAssignees)
        ? row.currentAssignees.map((name: unknown) => String(name)).filter(Boolean)
        : [],
      nextNodeLabel: row.nextNodeLabel ? String(row.nextNodeLabel) : null,
      nextRoleLabel: row.nextRoleLabel ? String(row.nextRoleLabel) : null,
      nextAssignees: Array.isArray(row.nextAssignees)
        ? row.nextAssignees.map((name: unknown) => String(name)).filter(Boolean)
        : [],
    };
  }
  return result;
}

export async function fetchEntityApprovalJourney(
  entityType: string,
  entityId: string,
): Promise<WorkflowApprovalJourney | null> {
  if (!entityType || !entityId) return null;
  const { data, error } = await supabase.rpc("wf_get_entity_approval_journey", {
    p_entity_type: entityType,
    p_entity_id: entityId,
  });
  if (error) {
    if (error.code === "42883" || error.code === "PGRST202") return null;
    throw error;
  }
  if (!data || typeof data !== "object") return null;
  const payload = data as Record<string, any>;
  if (!payload.instanceId) return null;

  const stages = Array.isArray(payload.stages)
    ? payload.stages.map((s: Record<string, any>, idx: number) => ({
        stepNumber: Number(s.stepNumber) || idx + 1,
        nodeId: String(s.nodeId || ""),
        label: String(s.label || `Stage ${idx + 1}`),
        targetRoleKey: s.targetRoleKey ? String(s.targetRoleKey) : null,
        targetRoleLabel: String(s.targetRoleLabel || ""),
        approvalPolicy: (s.approvalPolicy as WorkflowApprovalPolicy) || "any_one",
        slaHours: typeof s.slaHours === "number" ? s.slaHours : null,
        status: (s.status as WorkflowApprovalJourney["stages"][number]["status"]) || "upcoming",
        tokenId: s.tokenId ? String(s.tokenId) : null,
        enteredAt: typeof s.enteredAt === "string" ? s.enteredAt : null,
        dueAt: typeof s.dueAt === "string" ? s.dueAt : null,
        approvalsRecorded: Number(s.approvalsRecorded) || 0,
        approvalsRequired: Number(s.approvalsRequired) || 1,
        canAct: Boolean(s.canAct),
        canReturn: Boolean(s.canReturn),
        canReject: Boolean(s.canReject),
        assignees: Array.isArray(s.assignees)
          ? s.assignees.map((a: Record<string, any>) => ({
              userId: String(a.userId || ""),
              fullName: String(a.fullName || "Officer"),
              roleKey: String(a.roleKey || ""),
              roleLabel: String(a.roleLabel || ""),
              hasApproved: Boolean(a.hasApproved),
            }))
          : [],
        sodEscalation:
          s.sodEscalation && typeof s.sodEscalation === "object"
            ? {
                mode: (s.sodEscalation.mode as WorkflowSodEscalationMode) || "auto",
                triggered: Boolean(s.sodEscalation.triggered),
                deduped: Boolean(s.sodEscalation.deduped),
                fromRoleLabel: s.sodEscalation.fromRoleLabel
                  ? String(s.sodEscalation.fromRoleLabel)
                  : null,
                toRoleLabel: s.sodEscalation.toRoleLabel
                  ? String(s.sodEscalation.toRoleLabel)
                  : null,
                note: s.sodEscalation.note ? String(s.sodEscalation.note) : "",
              }
            : null,
        decision:
          s.decision && typeof s.decision === "object"
            ? {
                action: s.decision.action,
                actorName: String(s.decision.actorName || "Approver"),
                actorRoleLabel: s.decision.actorRoleLabel
                  ? String(s.decision.actorRoleLabel)
                  : null,
                remarks: String(s.decision.remarks || ""),
                actedAt: String(s.decision.actedAt || ""),
              }
            : null,
      }))
    : [];

  const logs = Array.isArray(payload.logs)
    ? payload.logs.map((l: Record<string, any>) => ({
        id: String(l.id || ""),
        nodeId: String(l.nodeId || ""),
        nodeLabel: String(l.nodeLabel || ""),
        action: l.action,
        actorName: l.actorName ? String(l.actorName) : null,
        actorRoleLabel: l.actorRoleLabel ? String(l.actorRoleLabel) : null,
        remarks: String(l.remarks || ""),
        actedAt: String(l.actedAt || ""),
      }))
    : [];

  return {
    instanceId: String(payload.instanceId),
    workflowKey: String(payload.workflowKey || ""),
    workflowName: String(payload.workflowName || "Approval Flow"),
    versionNumber: Number(payload.versionNumber) || 1,
    entityType: String(payload.entityType || entityType),
    entityId: String(payload.entityId || entityId),
    entityTitle: String(payload.entityTitle || payload.workflowName || "Request"),
    status: (payload.status as WorkflowInstanceStatus) || "in_progress",
    requesterId: String(payload.requesterId || ""),
    requesterName: String(payload.requesterName || "Staff"),
    startedAt: String(payload.startedAt || ""),
    completedAt: typeof payload.completedAt === "string" ? payload.completedAt : null,
    startLabel: String(payload.startLabel || "Submitted"),
    terminalLabel: String(payload.terminalLabel || "Approved"),
    currentStepIndex:
      typeof payload.currentStepIndex === "number" ? payload.currentStepIndex : null,
    totalSteps: Number(payload.totalSteps) || stages.length,
    completedSteps: Number(payload.completedSteps) || 0,
    stages,
    logs,
  };
}

export async function publishWorkflowVersion(
  versionId: string,
  allowUnstaffed = false,
): Promise<{
  published: boolean;
  requiresConfirmation?: boolean;
  warnings: Array<{ code: string; message: string }>;
  monetarySyncedToUnlockedBudgets?: boolean;
}> {
  const { data, error } = await supabase.rpc("wf_publish_version", {
    p_version_id: versionId,
    p_allow_unstaffed: allowUnstaffed,
  });
  if (error) throw error;
  const payload = (data || {}) as Record<string, any>;
  if (payload.published) announceWorkflowsChanged();
  return {
    published: Boolean(payload.published),
    requiresConfirmation: Boolean(payload.requires_confirmation),
    warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
    monetarySyncedToUnlockedBudgets: Boolean(payload.monetary_synced_to_unlocked_budgets),
  };
}

export async function fetchMyPendingWorkflowApprovals(): Promise<PendingWorkflowApproval[]> {
  const { data, error } = await supabase.rpc("wf_list_my_pending_approvals");
  if (error) {
    if (error.code === "42883" || error.code === "PGRST202") return [];
    throw error;
  }
  const rows = Array.isArray(data) ? data : [];
  return rows.map((item: Record<string, any>) => ({
    tokenId: String(item.token_id),
    instanceId: String(item.instance_id),
    blueprintId: String(item.blueprint_id),
    workflowKey: String(item.workflow_key),
    workflowName: String(item.workflow_name),
    versionId: String(item.version_id),
    versionNumber: Number(item.version_number) || 1,
    entityType: String(item.entity_type),
    entityId: String(item.entity_id),
    entityTitle: String(item.entity_title || item.workflow_name),
    originOfficeId: item.origin_office_id ? String(item.origin_office_id) : null,
    officeName: item.office_name ? String(item.office_name) : null,
    requesterId: String(item.requester_id),
    requesterName: item.requester_name ? String(item.requester_name) : null,
    nodeId: String(item.node_id),
    nodeLabel: String(item.node_label),
    targetRoleKey: item.target_role_key ? String(item.target_role_key) : null,
    targetRoleLabel: String(item.target_role_label || ""),
    approvalPolicy: (item.approval_policy as WorkflowApprovalPolicy) || "any_one",
    approvalsRecorded: Number(item.approvals_recorded) || 0,
    approvalsRequired: Number(item.approvals_required) || 1,
    contextSnapshot:
      item.context_snapshot && typeof item.context_snapshot === "object"
        ? (item.context_snapshot as Record<string, unknown>)
        : {},
    enteredAt: String(item.entered_at),
    dueAt: item.due_at ? String(item.due_at) : null,
    canReturn: Boolean(item.can_return),
    canReject: Boolean(item.can_reject),
  }));
}

export async function fetchMySubmittedWorkflowInstances(
  userId: string,
): Promise<
  Array<{
    id: string;
    workflowName: string;
    entityTitle: string;
    status: WorkflowInstanceStatus;
    startedAt: string;
    completedAt: string | null;
    contextSnapshot: Record<string, unknown>;
  }>
> {
  if (!userId) return [];
  const { data, error } = await supabase
    .from("workflow_instances")
    .select("id, entity_title, status, started_at, completed_at, context_snapshot, workflow_blueprints(name)")
    .eq("requester_id", userId)
    .in("status", ["in_progress", "returned"])
    .order("started_at", { ascending: false })
    .limit(12);
  if (error) return [];
  return (data || []).map((row: Record<string, any>) => ({
    id: String(row.id),
    workflowName: String(row.workflow_blueprints?.name || "Approval Request"),
    entityTitle: String(row.entity_title || "Request"),
    status: (row.status as WorkflowInstanceStatus) || "in_progress",
    startedAt: String(row.started_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
    contextSnapshot:
      row.context_snapshot && typeof row.context_snapshot === "object"
        ? (row.context_snapshot as Record<string, unknown>)
        : {},
  }));
}

export async function fetchWorkflowInstanceDetail(
  instanceId: string,
): Promise<WorkflowInstanceDetail | null> {
  const { data: inst, error } = await supabase
    .from("workflow_instances")
    .select(
      "*, workflow_blueprints(name, workflow_key), workflow_versions(version_number), requester:profiles!workflow_instances_requester_id_fkey(full_name)",
    )
    .eq("id", instanceId)
    .maybeSingle();

  if (error) throw error;
  if (!inst) return null;

  const [graph, tokensRes, logsRes] = await Promise.all([
    fetchWorkflowVersionGraph(String(inst.version_id)),
    supabase
      .from("workflow_active_tokens")
      .select("id, node_id, token_status, entered_at, due_at, completed_at")
      .eq("instance_id", instanceId)
      .order("entered_at", { ascending: true }),
    supabase
      .from("workflow_action_logs")
      .select("*, actor:profiles!workflow_action_logs_actor_user_id_fkey(full_name)")
      .eq("instance_id", instanceId)
      .order("acted_at", { ascending: true }),
  ]);

  if (tokensRes.error) throw tokensRes.error;
  if (logsRes.error) throw logsRes.error;

  const logs: WorkflowActionLogRecord[] = (logsRes.data || []).map((row: Record<string, any>) => ({
    id: String(row.id),
    instanceId: String(row.instance_id),
    tokenId: row.token_id ? String(row.token_id) : null,
    nodeId: String(row.node_id),
    edgeTakenId: row.edge_taken_id ? String(row.edge_taken_id) : null,
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    actorName: row.actor?.full_name ? String(row.actor.full_name) : null,
    actorRoleKey: row.actor_role_key ? String(row.actor_role_key) : null,
    actorRoleNameSnapshot: String(row.actor_role_name_snapshot || ""),
    nodeLabelSnapshot: String(row.node_label_snapshot || ""),
    action: row.action,
    remarks: String(row.remarks || ""),
    actedAt: String(row.acted_at),
  }));

  return {
    id: String(inst.id),
    blueprintId: String(inst.blueprint_id),
    workflowName: String((inst as any).workflow_blueprints?.name || "Approval Flow"),
    workflowKey: String((inst as any).workflow_blueprints?.workflow_key || ""),
    versionId: String(inst.version_id),
    versionNumber: Number((inst as any).workflow_versions?.version_number) || 1,
    entityType: String(inst.entity_type),
    entityId: String(inst.entity_id),
    entityTitle: String(inst.entity_title || ""),
    originOfficeId: inst.origin_office_id ? String(inst.origin_office_id) : null,
    requesterId: String(inst.requester_id),
    requesterName: (inst as any).requester?.full_name
      ? String((inst as any).requester.full_name)
      : null,
    status: (inst.status as WorkflowInstanceStatus) || "in_progress",
    contextSnapshot:
      inst.context_snapshot && typeof inst.context_snapshot === "object"
        ? (inst.context_snapshot as Record<string, unknown>)
        : {},
    startedAt: String(inst.started_at),
    completedAt: inst.completed_at ? String(inst.completed_at) : null,
    nodes: graph.nodes,
    edges: graph.edges,
    activeTokens: (tokensRes.data || []).map((t: Record<string, any>) => ({
      id: String(t.id),
      nodeId: String(t.node_id),
      tokenStatus: t.token_status,
      enteredAt: String(t.entered_at),
      dueAt: t.due_at ? String(t.due_at) : null,
      completedAt: t.completed_at ? String(t.completed_at) : null,
    })),
    logs,
  };
}

export async function startWorkflowInstance(input: {
  workflowKey: string;
  entityType: string;
  entityId: string;
  entityTitle: string;
  originOfficeId?: string | null;
  projectId?: string | null;
  context?: Record<string, unknown>;
}): Promise<string> {
  const { data, error } = await supabase.rpc("wf_start_instance", {
    p_workflow_key: input.workflowKey,
    p_entity_type: input.entityType,
    p_entity_id: input.entityId,
    p_entity_title: input.entityTitle.trim(),
    p_origin_office_id: input.originOfficeId ?? null,
    p_project_id: input.projectId ?? null,
    p_context: input.context ?? {},
  });
  if (error) throw error;
  announceWorkflowsChanged();
  return String(data);
}

export async function advanceWorkflowToken(
  tokenId: string,
  action: "approve" | "return" | "reject",
  remarks = "",
): Promise<{ instanceId: string; status: WorkflowInstanceStatus }> {
  const { data, error } = await supabase.rpc("wf_advance_token", {
    p_token_id: tokenId,
    p_action: action,
    p_remarks: remarks.trim(),
  });
  if (error) throw error;
  announceWorkflowsChanged();
  const payload = (data || {}) as Record<string, any>;
  return {
    instanceId: String(payload.instance_id),
    status: (payload.status as WorkflowInstanceStatus) || "in_progress",
  };
}

export async function resubmitWorkflowInstance(
  instanceId: string,
  remarks = "",
  context?: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase.rpc("wf_resubmit_instance", {
    p_instance_id: instanceId,
    p_context: context ?? null,
    p_remarks: remarks.trim(),
  });
  if (error) throw error;
  announceWorkflowsChanged();
}
