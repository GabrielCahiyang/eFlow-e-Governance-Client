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
export type WorkflowSodEscalationMode = "none" | "auto" | "manual";
export type WorkflowLayoutDirection = "TB" | "LR";

export interface NodeSodEscalationConfig {
  mode: WorkflowSodEscalationMode;
  roleKey: string | null;
}

export function getNodeSodEscalation(
  node: Pick<WorkflowNodeRecord, "configJson"> | null | undefined,
): NodeSodEscalationConfig {
  const cfg = (node?.configJson ?? {}) as Record<string, unknown>;
  const rawMode =
    typeof cfg.sod_escalation_mode === "string"
      ? cfg.sod_escalation_mode.trim().toLowerCase()
      : "none";
  const mode: WorkflowSodEscalationMode =
    rawMode === "auto" || rawMode === "manual" ? rawMode : "none";
  const rawRole =
    typeof cfg.sod_escalation_role_key === "string"
      ? cfg.sod_escalation_role_key.trim()
      : "";
  return {
    mode,
    roleKey: mode === "manual" && rawRole ? rawRole : null,
  };
}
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
  isDynamicSubRole?: boolean;
  dynamicBadge?: string;
  escalatedToLabel?: string;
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
  approvalPolicy?: WorkflowApprovalPolicy;
  approvalsRecorded?: number;
  approvalsRequired?: number;
  contextSnapshot: Record<string, unknown>;
  enteredAt: string;
  dueAt: string | null;
  canReturn: boolean;
  canReject: boolean;
}

export interface WorkflowSyncedThreshold {
  nodeKey: string;
  label: string;
  field: string;
  op: "gt" | "gte" | "lt" | "lte";
  value: number;
}

export interface WorkflowBudgetLockEntry {
  budgetId: string;
  orgId: string;
  orgName: string;
  fiscalYear: number;
  status: string;
  lockedAt?: string | null;
  pettyCashLimit: number;
  perReceiptLimit: number;
  allowReceiptLimitOverride: boolean;
  liquidationDueDays: number;
  approvalFlowThresholds: Record<string, WorkflowSyncedThreshold[]>;
  lastWorkflowThresholdSyncAt?: string | null;
  lastWorkflowThresholdSyncSummary?: string | null;
}

export interface WorkflowBudgetMonetaryLockStatus {
  locked: boolean;
  fiscalYear: number;
  lockedBudgets: WorkflowBudgetLockEntry[];
  unlockedBudgets: WorkflowBudgetLockEntry[];
  officePettyCashCap: number;
  perReceiptLimit: number;
  allowReceiptLimitOverride: boolean;
  liquidationDueDays: number;
  publishedThresholds: Record<string, WorkflowSyncedThreshold[]>;
}

export interface WorkflowActiveEntityState {
  instanceId: string;
  workflowKey: string;
  workflowName: string;
  instanceStatus: WorkflowInstanceStatus;
  tokenId: string | null;
  nodeId: string | null;
  nodeLabel: string | null;
  targetRoleKey: string | null;
  targetRoleLabel: string | null;
  approvalPolicy: WorkflowApprovalPolicy;
  approvalsRecorded: number;
  approvalsRequired: number;
  dueAt: string | null;
  canAct: boolean;
  canReturn: boolean;
  canReject: boolean;
  currentStepIndex?: number | null;
  totalSteps?: number;
  completedSteps?: number;
  currentAssignees?: string[];
  nextNodeLabel?: string | null;
  nextRoleLabel?: string | null;
  nextAssignees?: string[];
}

export interface WorkflowJourneyAssignee {
  userId: string;
  fullName: string;
  roleKey: string;
  roleLabel: string;
  hasApproved: boolean;
}

export interface WorkflowJourneySodInfo {
  mode: WorkflowSodEscalationMode;
  triggered: boolean;
  deduped: boolean;
  fromRoleLabel?: string | null;
  toRoleLabel?: string | null;
  note?: string;
}

export interface WorkflowJourneyDecisionInfo {
  action: "approve" | "return" | "reject";
  actorName: string;
  actorRoleLabel?: string | null;
  remarks: string;
  actedAt: string;
}

export type WorkflowJourneyStageStatus =
  | "completed"
  | "active"
  | "upcoming"
  | "escalated_skip"
  | "returned"
  | "rejected";

export interface WorkflowApprovalJourneyStage {
  stepNumber: number;
  nodeId: string;
  label: string;
  targetRoleKey: string | null;
  targetRoleLabel: string;
  approvalPolicy: WorkflowApprovalPolicy;
  slaHours: number | null;
  status: WorkflowJourneyStageStatus;
  tokenId: string | null;
  enteredAt: string | null;
  dueAt: string | null;
  approvalsRecorded: number;
  approvalsRequired: number;
  canAct: boolean;
  canReturn: boolean;
  canReject: boolean;
  assignees: WorkflowJourneyAssignee[];
  sodEscalation: WorkflowJourneySodInfo | null;
  decision: WorkflowJourneyDecisionInfo | null;
}

export interface WorkflowApprovalJourneyLog {
  id: string;
  nodeId: string;
  nodeLabel: string;
  action: "start" | "approve" | "reject" | "return" | "system_advance" | "cancel" | "resubmit";
  actorName: string | null;
  actorRoleLabel: string | null;
  remarks: string;
  actedAt: string;
}

export interface WorkflowApprovalJourney {
  instanceId: string;
  workflowKey: string;
  workflowName: string;
  versionNumber: number;
  entityType: string;
  entityId: string;
  entityTitle: string;
  status: WorkflowInstanceStatus;
  requesterId: string;
  requesterName: string;
  startedAt: string;
  completedAt: string | null;
  startLabel: string;
  terminalLabel: string;
  currentStepIndex: number | null;
  totalSteps: number;
  completedSteps: number;
  stages: WorkflowApprovalJourneyStage[];
  logs: WorkflowApprovalJourneyLog[];
}

export interface WorkflowFinancialSettlementSummary {
  hasFinancialActivity: boolean;
  state: "not_applicable" | "cleared" | "pending_accounting" | "changes_requested" | "awaiting_receipts";
  message?: string | null;
}

export const MONETARY_WORKFLOW_ENTITY_TYPES = new Set<string>([
  "petty_cash_request",
  "office_petty_cash",
  "project_funding",
]);

export function isMonetaryWorkflowEntityType(entityType: string | null | undefined): boolean {
  return Boolean(entityType && MONETARY_WORKFLOW_ENTITY_TYPES.has(entityType));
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

export interface WorkflowPublishLockProject {
  id: string;
  title: string;
  status: string;
  orgName: string | null;
}

export interface WorkflowPublishLockInstance {
  id: string;
  entityTitle: string;
  status: string;
  workflowName: string;
}

export interface WorkflowPublishLockStatus {
  canPublish: boolean;
  activeProjectCount: number;
  activeProjects: WorkflowPublishLockProject[];
  openInstanceCount: number;
  openInstances: WorkflowPublishLockInstance[];
}

export type WorkflowProjectSubRoleKey =
  | "project_lead"
  | "task_lead"
  | "subtask_lead"
  | "nearest_lead";

export interface WorkflowProjectSubRoleMeta {
  key: WorkflowProjectSubRoleKey;
  label: string;
  shortBadge: string;
  description: string;
}

export const WORKFLOW_PROJECT_SUBROLES: readonly WorkflowProjectSubRoleMeta[] = [
  {
    key: "nearest_lead",
    label: "Nearest Work Lead",
    shortBadge: "Auto-climb",
    description:
      "Automatically climbs Parent Subtask Lead → Task Lead → Project Lead → Office Head, skipping the submitter for separation of duties.",
  },
  {
    key: "subtask_lead",
    label: "Subtask Lead",
    shortBadge: "Per subtask",
    description:
      "Resolves dynamically to the assigned lead of the subtask (or parent subtask when nested).",
  },
  {
    key: "task_lead",
    label: "Task Lead",
    shortBadge: "Per task",
    description:
      "Resolves dynamically to the assigned Task Lead of the task (or parent task of a subtask).",
  },
  {
    key: "project_lead",
    label: "Project Lead",
    shortBadge: "Per project",
    description:
      "Resolves dynamically to the assigned Project Lead of the item's project.",
  },
] as const;

const PROJECT_SUBROLE_KEY_SET = new Set<string>(
  WORKFLOW_PROJECT_SUBROLES.map((item) => item.key),
);

export function isProjectSubRoleKey(
  roleKey: string | null | undefined,
): roleKey is WorkflowProjectSubRoleKey {
  return Boolean(roleKey && PROJECT_SUBROLE_KEY_SET.has(roleKey));
}

export function getProjectSubRoleMeta(
  roleKey: string | null | undefined,
): WorkflowProjectSubRoleMeta | null {
  if (!roleKey) return null;
  return WORKFLOW_PROJECT_SUBROLES.find((item) => item.key === roleKey) ?? null;
}

export const WORKFLOW_ACTION_HOOK_OPTIONS = [
  { value: "", label: "None (mark approved only)" },
  { value: "release_cash_and_post_ledger", label: "Prepare cash release & ledger" },
  { value: "certify_project_funding", label: "Certify & commit project funding" },
  { value: "approve_project_opening", label: "Open & activate project" },
  { value: "complete_work_item", label: "Mark task completed" },
  { value: "approve_subtask_output", label: "Mark subtask verified" },
  { value: "archive_and_seal_project", label: "Ready project for archive & seal" },
] as const;

export const WORKFLOW_ENTITY_TYPE_OPTIONS = [
  { value: "petty_cash_request", label: "Task Cash Request" },
  { value: "office_petty_cash", label: "Office Petty Cash" },
  { value: "project_funding", label: "Project Funding Approval" },
  { value: "project_opening", label: "Project Opening Approval" },
  { value: "task_submission", label: "Task Output Review" },
  { value: "subtask_submission", label: "Subtask Output Review" },
  { value: "project_closeout", label: "Project Closeout & Seal" },
  { value: "general_request", label: "General Office Request" },
] as const;

export interface WorkflowEntityCapabilities {
  allowAmountCheck: boolean;
  allowRejection: boolean;
  rejectionSummary: string;
  rejectionDescription: string;
  allowedSubRoles: readonly WorkflowProjectSubRoleKey[];
  allowedActionHooks: readonly string[];
  recommendedActionHook: string;
}

const CAPABILITIES_BY_ENTITY: Record<string, WorkflowEntityCapabilities> = {
  petty_cash_request: {
    allowAmountCheck: true,
    allowRejection: true,
    rejectionSummary: "Denies cash request",
    rejectionDescription:
      "Permanently declines the task cash request, releases any reserved budget hold, and notifies the requester.",
    allowedSubRoles: ["nearest_lead", "task_lead", "project_lead"],
    allowedActionHooks: ["", "release_cash_and_post_ledger"],
    recommendedActionHook: "release_cash_and_post_ledger",
  },
  office_petty_cash: {
    allowAmountCheck: true,
    allowRejection: true,
    rejectionSummary: "Denies petty cash",
    rejectionDescription:
      "Permanently declines the office petty cash request so no funds are released, and notifies the requester.",
    allowedSubRoles: [],
    allowedActionHooks: ["", "release_cash_and_post_ledger"],
    recommendedActionHook: "release_cash_and_post_ledger",
  },
  project_funding: {
    allowAmountCheck: true,
    allowRejection: true,
    rejectionSummary: "Declines funding",
    rejectionDescription:
      "Declines the funding allocation request without committing LEDIPO fiscal funds, and notifies the requester.",
    allowedSubRoles: ["project_lead"],
    allowedActionHooks: ["", "certify_project_funding"],
    recommendedActionHook: "certify_project_funding",
  },
  project_opening: {
    allowAmountCheck: false,
    allowRejection: true,
    rejectionSummary: "Declines project proposal",
    rejectionDescription:
      "Declines the non-head project proposal so the project is not opened in LEDIPO, and notifies the proposer.",
    allowedSubRoles: [],
    allowedActionHooks: ["", "approve_project_opening"],
    recommendedActionHook: "approve_project_opening",
  },
  task_submission: {
    allowAmountCheck: false,
    allowRejection: false,
    rejectionSummary: "",
    rejectionDescription: "",
    allowedSubRoles: ["nearest_lead", "project_lead", "task_lead"],
    allowedActionHooks: ["", "complete_work_item"],
    recommendedActionHook: "complete_work_item",
  },
  subtask_submission: {
    allowAmountCheck: false,
    allowRejection: false,
    rejectionSummary: "",
    rejectionDescription: "",
    allowedSubRoles: ["nearest_lead", "subtask_lead", "task_lead", "project_lead"],
    allowedActionHooks: ["", "approve_subtask_output"],
    recommendedActionHook: "approve_subtask_output",
  },
  project_closeout: {
    allowAmountCheck: false,
    allowRejection: false,
    rejectionSummary: "",
    rejectionDescription: "",
    allowedSubRoles: ["project_lead"],
    allowedActionHooks: ["", "archive_and_seal_project"],
    recommendedActionHook: "archive_and_seal_project",
  },
  general_request: {
    allowAmountCheck: true,
    allowRejection: true,
    rejectionSummary: "Denies request",
    rejectionDescription:
      "Closes this request as permanently denied and notifies the requester with the approver's reason.",
    allowedSubRoles: ["project_lead"],
    allowedActionHooks: [""],
    recommendedActionHook: "",
  },
};

const DEFAULT_CAPABILITIES: WorkflowEntityCapabilities = CAPABILITIES_BY_ENTITY.general_request;

/** Returns the strict allowed blocks, sub-roles, and hooks for a given LEDIPO workflow entity type. */
export function getWorkflowEntityCapabilities(
  entityType: string | null | undefined,
): WorkflowEntityCapabilities {
  if (!entityType) return DEFAULT_CAPABILITIES;
  return CAPABILITIES_BY_ENTITY[entityType] ?? DEFAULT_CAPABILITIES;
}
