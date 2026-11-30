export type WorkflowNodeType =
  | "start"
  | "role_step"
  | "condition_gateway"
  | "parallel_fork"
  | "parallel_join"
  | "system_action"
  | "terminal_approved"
  | "terminal_rejected";

export type WorkflowEdgeType =
  | "approve"
  | "reject"
  | "return_for_revision"
  | "conditional"
  | "default";

export type WorkflowScopeResolution =
  | "same_office_as_requester"
  | "specific_office"
  | "any_office_global"
  | "project_scoped"
  | "reporting_parent_role";

export type WorkflowJoinPolicy = "any_incoming" | "all_incoming";
export type WorkflowApprovalPolicy = "any_one" | "all_in_scope";
export type WorkflowLayoutDirection = "TB" | "LR";
export type WorkflowVersionStatus = "draft" | "published" | "archived";
export type WorkflowInstanceStatus =
  | "in_progress"
  | "returned"
  | "completed"
  | "rejected"
  | "cancelled";

export interface WorkflowConditionRule {
  field: string;
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "not_in" | "exists";
  value: number | string | string[];
}

export interface WorkflowBlueprint {
  id: string;
  workflowKey: string;
  name: string;
  entityType: string;
  description: string;
  isActive: boolean;
  versions: WorkflowVersionSummary[];
}

export interface WorkflowVersionSummary {
  id: string;
  blueprintId: string;
  versionNumber: number;
  status: WorkflowVersionStatus;
  layoutDirection: WorkflowLayoutDirection;
  publishedAt: string | null;
  updatedAt: string;
}

export interface WorkflowNodeRecord {
  id: string;
  versionId: string;
  nodeKey: string;
  label: string;
  nodeType: WorkflowNodeType;
  targetRoleKey: string | null;
  scopeResolution: WorkflowScopeResolution;
  specificOfficeId: string | null;
  approvalPolicy: WorkflowApprovalPolicy;
  joinPolicy: WorkflowJoinPolicy;
  actionHook: string | null;
  requireRemarksOnReturn: boolean;
  slaHours: number | null;
  configJson: Record<string, unknown>;
  positionX: number;
  positionY: number;
}

export interface WorkflowEdgeRecord {
  id: string;
  versionId: string;
  sourceNodeId: string;
  targetNodeId: string;
  edgeType: WorkflowEdgeType;
  label: string;
  priority: number;
  conditionJson: WorkflowConditionRule | Record<string, unknown> | null;
}

export interface WorkflowVersionGraph {
  version: WorkflowVersionSummary;
  nodes: WorkflowNodeRecord[];
  edges: WorkflowEdgeRecord[];
}

export interface RoleHierarchyEntry {
  roleKey: string;
  parentRoleKey: string | null;
  scopeType: "global" | "office" | "project";
  sortOrder: number;
  updatedAt?: string;
}

export interface WorkflowStaffMember {
  id: string;
  fullName: string;
  role: string;
  customRoleKey: string | null;
  effectiveRoleKey: string;
  orgId: string | null;
  isActive: boolean;
}

export interface WorkflowOfficeOption {
  id: string;
  name: string;
}

export interface GraphValidationIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  roleKey?: string;
  field?: string;
}

export interface GraphValidationResult {
  valid: boolean;
  errors: GraphValidationIssue[];
  warnings: GraphValidationIssue[];
}

export interface RouteSimulationAssignee {
  id: string;
  fullName: string;
  orgId: string | null;
  orgName?: string | null;
}

export interface RouteSimulationStep {
  nodeId: string;
  label: string;
  nodeType: WorkflowNodeType;
  roleKey: string | null;
  roleLabel?: string;
  scopeResolution?: WorkflowScopeResolution;
  specificOfficeId?: string | null;
  specificOfficeName?: string | null;
  approvalPolicy?: WorkflowApprovalPolicy;
  slaHours?: number | null;
  matchedBranchLabel?: string;
  excludedRequesterCount?: number;
  assignees: RouteSimulationAssignee[];
  note?: string;
}

export interface RouteSimulationResult {
  visitedNodeIds: string[];
  visitedEdgeIds: string[];
  steps: RouteSimulationStep[];
  outcome: "approved" | "rejected" | "incomplete";
  totalSlaHours: number;
  sodBlockedNodeIds: string[];
}

export interface PendingWorkflowApproval {
  tokenId: string;
  instanceId: string;
  blueprintId: string;
  workflowKey: string;
  workflowName: string;
  versionId: string;
  versionNumber: number;
  entityType: string;
  entityId: string;
  entityTitle: string;
  originOfficeId: string | null;
  officeName: string | null;
  requesterId: string;
  requesterName: string | null;
  nodeId: string;
  nodeLabel: string;
  targetRoleKey: string | null;
  targetRoleLabel: string;
  contextSnapshot: Record<string, unknown>;
  enteredAt: string;
  dueAt: string | null;
  canReturn: boolean;
  canReject: boolean;
}

export interface WorkflowActionLogRecord {
  id: string;
  instanceId: string;
  tokenId: string | null;
  nodeId: string;
  edgeTakenId: string | null;
  actorUserId: string | null;
  actorName?: string | null;
  actorRoleKey: string | null;
  actorRoleNameSnapshot: string;
  nodeLabelSnapshot: string;
  action: "start" | "approve" | "reject" | "return" | "system_advance" | "cancel" | "resubmit";
  remarks: string;
  actedAt: string;
}

export interface WorkflowInstanceDetail {
  id: string;
  blueprintId: string;
  workflowName: string;
  workflowKey: string;
  versionId: string;
  versionNumber: number;
  entityType: string;
  entityId: string;
  entityTitle: string;
  originOfficeId: string | null;
  requesterId: string;
  requesterName?: string | null;
  status: WorkflowInstanceStatus;
  contextSnapshot: Record<string, unknown>;
  startedAt: string;
  completedAt: string | null;
  nodes: WorkflowNodeRecord[];
  edges: WorkflowEdgeRecord[];
  activeTokens: Array<{
    id: string;
    nodeId: string;
    tokenStatus: "pending" | "waiting_join" | "completed" | "cancelled";
    enteredAt: string;
    dueAt: string | null;
    completedAt: string | null;
  }>;
  logs: WorkflowActionLogRecord[];
}

export const WORKFLOW_ACTION_HOOK_OPTIONS = [
  { value: "", label: "None (mark approved only)" },
  { value: "release_cash_and_post_ledger", label: "Prepare cash release & ledger" },
  { value: "complete_work_item", label: "Mark work item completed" },
  { value: "archive_and_seal_project", label: "Ready project for archive & seal" },
] as const;

export const WORKFLOW_ENTITY_TYPE_OPTIONS = [
  { value: "petty_cash_request", label: "Cash Advance / Liquidation" },
  { value: "office_petty_cash", label: "Office Petty Cash" },
  { value: "task_submission", label: "Task Output Review" },
  { value: "project_closeout", label: "Project Closeout & Seal" },
  { value: "general_request", label: "General Office Request" },
] as const;
