import dagre from "@dagrejs/dagre";
import { formatPeso, fromCentavos, toCentavos } from "../../../shared/currency";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import {
  getNodeSodEscalation,
  getProjectSubRoleMeta,
  getWorkflowEntityCapabilities,
  isMonetaryWorkflowEntityType,
  isProjectSubRoleKey,
  type GraphValidationIssue,
  type GraphValidationResult,
  type RouteSimulationResult,
  type RouteSimulationStep,
  type WorkflowConditionRule,
  type WorkflowEdgeRecord,
  type WorkflowEdgeType,
  type WorkflowLayoutDirection,
  type WorkflowNodeRecord,
  type WorkflowOfficeOption,
  type WorkflowStaffMember,
} from "../types";

export const WORKFLOW_NODE_WIDTH = 248;
export const WORKFLOW_NODE_HEIGHT = 96;
export const WORKFLOW_SLA_MIN_HOURS = 1;
export const WORKFLOW_SLA_MAX_HOURS = 2160;

export type MonetaryConditionOp = "gte" | "gt" | "lte" | "lt";

export interface MonetaryEdgeSignatureEntry {
  field: string;
  op: string;
  value: number | null;
}

export interface MonetaryGatewaySignatureEntry {
  field: string;
  op: string;
  value: number | null;
  conditionalEdges: MonetaryEdgeSignatureEntry[];
}

export interface ApproverPermissionItem {
  key: string;
  label: string;
  kind: "Page" | "Action";
}

export interface ApproverRolePermissionAudit {
  roleKey: string;
  roleLabel: string;
  groupLabel: string;
  allowedCount: number;
  totalCount: number;
  requiredItems: readonly (ApproverPermissionItem & { allowed: boolean })[];
  missingItems: readonly ApproverPermissionItem[];
  hasRequiredAccess: boolean;
}

export const REVIEW_QUEUE_REQUIRED_PERMISSIONS: readonly ApproverPermissionItem[] = [
  { key: "navigation.reviews", label: "Open Review Queues", kind: "Page" },
  { key: "tasks.verify", label: "Review and verify submissions", kind: "Action" },
] as const;

const FINANCIAL_APPROVER_ALTERNATIVE_PERMISSIONS = [
  "navigation.accounting_overview",
  "navigation.accounting_releases",
  "navigation.department_budgets",
] as const;

/**
 * Checks whether an assigned office role (built-in or custom) has the Review Queues
 * permissions required to open and verify submissions routed to it.
 * Dynamic work sub-roles (e.g. Nearest Work Lead) resolve contextually and return null.
 */
export function auditApproverRolePermissions(
  roleKey: string | null | undefined,
  permissions: ReadonlySet<string> | null | undefined,
  roleLabel?: string,
  entityType?: string | null,
): ApproverRolePermissionAudit | null {
  if (!roleKey || roleKey === "admin" || isProjectSubRoleKey(roleKey) || !permissions) {
    return null;
  }
  const requiredItems = REVIEW_QUEUE_REQUIRED_PERMISSIONS.map((item) => ({
    ...item,
    allowed: permissions.has(item.key),
  }));
  const allowedCount = requiredItems.filter((item) => item.allowed).length;
  const missingItems = requiredItems
    .filter((item) => !item.allowed)
    .map(({ key, label, kind }) => ({ key, label, kind }));

  const satisfiedByFinancialWorkspace =
    isMonetaryWorkflowEntityType(entityType) &&
    FINANCIAL_APPROVER_ALTERNATIVE_PERMISSIONS.some((perm) => permissions.has(perm));

  return {
    roleKey,
    roleLabel: roleLabel || roleKey,
    groupLabel: "Review Queues",
    allowedCount,
    totalCount: requiredItems.length,
    requiredItems,
    missingItems,
    hasRequiredAccess: missingItems.length === 0 || satisfiedByFinancialWorkspace,
  };
}

export interface WorkflowConnectionCheckResult {
  allowed: boolean;
  edgeType?: WorkflowEdgeType;
  reason?: string;
  suggestedQuickFix?: {
    type: "connect_return_to_start";
    sourceNodeId: string;
    startNodeId: string;
    label: string;
  };
}

/** Returns true if `targetId` can reach `sourceId` along existing forward edges (making source -> target a backward loop). */
function isForwardReachable(
  fromId: string,
  toId: string,
  edges: readonly WorkflowEdgeRecord[],
  ignoreEdgeId?: string,
): boolean {
  if (fromId === toId) return true;
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.id === ignoreEdgeId || edge.edgeType === "return_for_revision") continue;
    const list = adj.get(edge.sourceNodeId) ?? [];
    list.push(edge.targetNodeId);
    adj.set(edge.sourceNodeId, list);
  }
  const visited = new Set<string>([fromId]);
  const queue = [fromId];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const next of adj.get(curr) ?? []) {
      if (next === toId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/**
 * Validates a candidate connection or transition-type change before mutating the canvas.
 * Prevents approval-to-approval backward loops, invalid Return targets, terminal bypasses, and duplicate wires.
 */
export function validateWorkflowConnection(params: {
  sourceNodeId: string;
  targetNodeId: string;
  nodes: readonly WorkflowNodeRecord[];
  edges: readonly WorkflowEdgeRecord[];
  entityType?: string | null;
  requestedEdgeType?: WorkflowEdgeType;
  ignoreEdgeId?: string;
}): WorkflowConnectionCheckResult {
  const {
    sourceNodeId,
    targetNodeId,
    nodes,
    edges,
    entityType,
    requestedEdgeType,
    ignoreEdgeId,
  } = params;
  const source = nodes.find((n) => n.id === sourceNodeId);
  const target = nodes.find((n) => n.id === targetNodeId);
  if (!source || !target) {
    return { allowed: false, reason: "Select two valid stages to connect." };
  }

  const startNode = nodes.find((n) => n.nodeType === "start") ?? null;
  const startLabel = startNode?.label || "Submission";
  const capabilities = entityType ? getWorkflowEntityCapabilities(entityType) : null;
  const otherEdges = ignoreEdgeId ? edges.filter((e) => e.id !== ignoreEdgeId) : edges;

  if (source.id === target.id) {
    return {
      allowed: false,
      reason: `Not allowed: "${source.label}" cannot connect to itself.`,
    };
  }

  if (source.nodeType === "terminal_approved" || source.nodeType === "terminal_rejected") {
    return {
      allowed: false,
      reason: `Not allowed: "${source.label}" is a final outcome stage and cannot connect to another stage.`,
    };
  }

  const sourceHasReturn = otherEdges.some(
    (e) => e.sourceNodeId === source.id && e.edgeType === "return_for_revision",
  );
  const returnQuickFix =
    source.nodeType === "role_step" && startNode && !sourceHasReturn
      ? {
          type: "connect_return_to_start" as const,
          sourceNodeId: source.id,
          startNodeId: startNode.id,
          label: `Connect Return → ${startNode.label}`,
        }
      : undefined;

  if (target.nodeType === "start") {
    if (source.nodeType !== "role_step") {
      return {
        allowed: false,
        reason: `Not allowed: only Approval Stages can return work back to "${target.label}".`,
      };
    }
    if (requestedEdgeType && requestedEdgeType !== "return_for_revision") {
      return {
        allowed: false,
        reason: `Not allowed: transitions back to "${target.label}" must use "Return for Revision".`,
      };
    }
    if (sourceHasReturn) {
      return {
        allowed: false,
        reason: `"${source.label}" already has a Return for Revision transition to "${target.label}".`,
      };
    }
    return { allowed: true, edgeType: "return_for_revision" };
  }

  if (requestedEdgeType === "return_for_revision") {
    return {
      allowed: false,
      reason: `Not allowed: "${source.label}" cannot return for revision to "${target.label}". Return transitions must point back to "${startLabel}" so the submitter can revise and resubmit.`,
      suggestedQuickFix: returnQuickFix,
    };
  }

  if (
    source.nodeType === "start" &&
    (target.nodeType === "terminal_approved" || target.nodeType === "terminal_rejected")
  ) {
    return {
      allowed: false,
      reason: `Not allowed: "${source.label}" cannot skip straight to "${target.label}". Connect it to an Approval Stage first.`,
    };
  }

  if (
    (target.nodeType === "terminal_rejected" || requestedEdgeType === "reject") &&
    capabilities &&
    !capabilities.allowRejection
  ) {
    return {
      allowed: false,
      reason: `Not allowed: this flow uses "Return for Revision" back to "${startLabel}" instead of permanent Rejection.`,
      suggestedQuickFix: returnQuickFix,
    };
  }

  // Detect backward approval-to-approval loop (e.g., wiring a lower approval stage back up to an upper approval stage)
  if (isForwardReachable(target.id, source.id, otherEdges)) {
    return {
      allowed: false,
      reason: `Not allowed: "${source.label}" cannot connect back up to "${target.label}" — that creates an approval loop. Return for Revision paths must go back to "${startLabel}" instead.`,
      suggestedQuickFix: returnQuickFix,
    };
  }

  let resolvedType: WorkflowEdgeType = requestedEdgeType ?? "approve";
  if (!requestedEdgeType) {
    if (target.nodeType === "terminal_rejected") {
      resolvedType = "reject";
    } else if (source.nodeType === "condition_gateway") {
      const hasConditional = otherEdges.some(
        (e) => e.sourceNodeId === source.id && e.edgeType === "conditional",
      );
      resolvedType = hasConditional ? "default" : "conditional";
    }
  }

  if (source.nodeType === "condition_gateway") {
    const siblingSameTarget = otherEdges.some(
      (e) =>
        e.sourceNodeId === source.id &&
        e.targetNodeId === target.id &&
        (e.edgeType === "conditional" || e.edgeType === "default") &&
        e.edgeType !== resolvedType,
    );
    if (siblingSameTarget) {
      return {
        allowed: false,
        reason: `Not allowed: both branches of "${source.label}" cannot point to the same stage ("${target.label}").`,
      };
    }
  }

  if (
    otherEdges.some(
      (e) =>
        e.sourceNodeId === source.id &&
        e.targetNodeId === target.id &&
        e.edgeType === resolvedType,
    )
  ) {
    return {
      allowed: false,
      reason: `A transition from "${source.label}" to "${target.label}" already exists.`,
    };
  }

  return { allowed: true, edgeType: resolvedType };
}

export interface WorkflowGraphValidationOptions {
  budgetMonetaryLock?: {
    locked: boolean;
    fiscalYear?: number;
    officePettyCashCap?: number;
    baselineNodes?: readonly WorkflowNodeRecord[];
    baselineEdges?: readonly WorkflowEdgeRecord[];
    publishedMonetarySignature?: string;
  };
  officePettyCashCap?: number;
  /** Effective permission sets per role key (built-in and custom) from Roles & Access. */
  rolePermissions?: ReadonlyMap<string, ReadonlySet<string>> | Record<string, ReadonlySet<string>>;
  /** Optional Role Hierarchy parent map (roleKey -> parentRoleKey) for Auto SoD escalation parity. */
  roleHierarchyParentMap?: ReadonlyMap<string, string | null>;
}

export interface ResolvedAutoEscalationTarget {
  targetNodeId: string | null;
  targetNodeLabel: string;
  shortBadge: string;
  targetRoleKey: string;
  source: "project_lead_then_head" | "nearest_lead_then_head" | "next_stage" | "root_head";
  explanation: string;
}

/**
 * Resolves the deterministic Auto-Escalation target for a static non-Head role_step
 * ("Office Head is the root to all"):
 *   - task_submission / project_closeout -> Project Lead -> Office Head (root)
 *   - subtask_submission / petty_cash_request -> Nearest Work Lead -> Office Head (root)
 *   - project_opening / project_funding / office_petty_cash -> Next stage -> Office Head (root)
 * Office Head is the root authority, so Auto returns null for targetRoleKey === "head".
 */
export function resolveNodeAutoEscalationTarget(
  node: Pick<WorkflowNodeRecord, "id" | "nodeType" | "targetRoleKey">,
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  entityType?: string | null,
): ResolvedAutoEscalationTarget | null {
  const primaryRole = node.targetRoleKey?.trim() || "";
  if (node.nodeType !== "role_step" || !primaryRole || primaryRole === "head") return null;

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const visited = new Set<string>([node.id]);
  let currId = node.id;
  let firstNextNode: WorkflowNodeRecord | null = null;
  let firstNextRole = "";

  for (let depth = 0; depth < 8; depth += 1) {
    const outgoing = edges
      .filter(
        (e) =>
          e.sourceNodeId === currId &&
          e.edgeType !== "return_for_revision" &&
          e.edgeType !== "reject",
      )
      .sort((a, b) => {
        const aDef = a.edgeType === "default" ? 1 : 0;
        const bDef = b.edgeType === "default" ? 1 : 0;
        if (aDef !== bDef) return aDef - bDef;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.id.localeCompare(b.id);
      });

    const nextEdge = outgoing[0];
    if (!nextEdge || visited.has(nextEdge.targetNodeId)) break;
    visited.add(nextEdge.targetNodeId);

    const nextNode = nodeById.get(nextEdge.targetNodeId);
    if (!nextNode) break;

    const nextRole = nextNode.targetRoleKey?.trim() || "";
    if (
      nextNode.nodeType === "role_step" &&
      nextRole &&
      nextRole !== "admin" &&
      nextRole !== primaryRole
    ) {
      firstNextNode = nextNode;
      firstNextRole = nextRole;
      break;
    }
    if (nextNode.nodeType === "terminal_approved" || nextNode.nodeType === "terminal_rejected") {
      break;
    }
    currId = nextNode.id;
  }

  if (entityType === "task_submission" || entityType === "project_closeout") {
    return {
      targetNodeId: firstNextNode && firstNextRole === "project_lead" ? firstNextNode.id : null,
      targetNodeLabel: "Project Lead → Office Head",
      shortBadge: "Auto → Project Lead / Head",
      targetRoleKey: "project_lead",
      source: "project_lead_then_head",
      explanation:
        entityType === "task_submission"
          ? "escalates to the Project Lead — or to Office Head (root) if the submitter is also the Project Lead or no project lead is assigned."
          : "escalates to the Project Lead — or to Office Head (root) if the submitter is the Project Lead.",
    };
  }

  if (entityType === "subtask_submission" || entityType === "petty_cash_request") {
    return {
      targetNodeId: firstNextNode && firstNextRole === "nearest_lead" ? firstNextNode.id : null,
      targetNodeLabel:
        entityType === "subtask_submission"
          ? "Nearest Lead → Office Head"
          : "Task/Project Lead → Office Head",
      shortBadge:
        entityType === "subtask_submission"
          ? "Auto → Nearest Lead / Head"
          : "Auto → Lead / Head",
      targetRoleKey: "nearest_lead",
      source: "nearest_lead_then_head",
      explanation:
        entityType === "subtask_submission"
          ? "escalates up the work lead chain (Parent Subtask → Task → Project Lead) — or to Office Head (root) if they lead the chain."
          : "escalates to the Task/Project Lead — or to Office Head (root) if none applies.",
    };
  }

  if (firstNextNode) {
    return {
      targetNodeId: firstNextNode.id,
      targetNodeLabel: firstNextNode.label,
      shortBadge: `Auto → ${firstNextNode.label}`,
      targetRoleKey: firstNextRole,
      source: "next_stage",
      explanation: `escalates to "${firstNextNode.label}" — with Office Head as the root fallback.`,
    };
  }

  return {
    targetNodeId: null,
    targetNodeLabel: "Office Head",
    shortBadge: "Auto → Office Head",
    targetRoleKey: "head",
    source: "root_head",
    explanation: "escalates directly to Office Head (root authority for all flows).",
  };
}

/** Preserves all 4 numeric threshold operators without collapsing gt/lte into gte/lt. */
export function normalizeConditionOp(raw: unknown): MonetaryConditionOp {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "gt" || s === "gte" || s === "lt" || s === "lte") return s;
  return "gte";
}

export function formatConditionOpSymbol(op: unknown): "≥" | ">" | "≤" | "<" {
  const norm = normalizeConditionOp(op);
  if (norm === "gt") return ">";
  if (norm === "lt") return "<";
  if (norm === "lte") return "≤";
  return "≥";
}

export function formatConditionBranchLabel(op: unknown, amount: number): string {
  const norm = normalizeConditionOp(op);
  const peso = formatPeso(amount);
  if (norm === "gt") return `Over ${peso}`;
  if (norm === "lt") return `Under ${peso}`;
  if (norm === "lte") return `Up to ${peso}`;
  return `At least ${peso}`;
}

function parseRoundedMonetaryValue(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const text = typeof raw === "number" ? String(raw) : String(raw).trim();
  if (!/^-?[0-9]+(?:\.[0-9]+)?$/.test(text)) return null;
  const num = Number(text);
  if (!Number.isFinite(num)) return null;
  return fromCentavos(toCentavos(num));
}

/**
 * Canonical monetary signature matching Postgres `wf_extract_monetary_signature`:
 * extracts every `condition_gateway` node's normalized `field`, `op`, rounded 2-decimal `value`,
 * and its outgoing `conditional` edges sorted deterministically.
 */
export function extractMonetarySignature(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): MonetaryGatewaySignatureEntry[] {
  const entries: MonetaryGatewaySignatureEntry[] = [];

  for (const node of nodes) {
    if (node.nodeType !== "condition_gateway") continue;
    const field = String(node.configJson?.field ?? "").trim() || "amount";
    const op = String(node.configJson?.op ?? "").trim() || "gte";
    const value = parseRoundedMonetaryValue(node.configJson?.value);

    const conditionalEdges: MonetaryEdgeSignatureEntry[] = edges
      .filter((e) => e.sourceNodeId === node.id && e.edgeType === "conditional")
      .map((e) => {
        const cond = (e.conditionJson ?? {}) as Record<string, unknown>;
        return {
          field: String(cond.field ?? "").trim() || "amount",
          op: String(cond.op ?? "").trim() || "gte",
          value: parseRoundedMonetaryValue(cond.value),
        };
      })
      .sort((a, b) => {
        if (a.field !== b.field) return a.field.localeCompare(b.field);
        if (a.op !== b.op) return a.op.localeCompare(b.op);
        return (a.value ?? -1) - (b.value ?? -1);
      });

    entries.push({ field, op, value, conditionalEdges });
  }

  entries.sort((a, b) => {
    if (a.field !== b.field) return a.field.localeCompare(b.field);
    if (a.op !== b.op) return a.op.localeCompare(b.op);
    if ((a.value ?? -1) !== (b.value ?? -1)) return (a.value ?? -1) - (b.value ?? -1);
    return JSON.stringify(a.conditionalEdges).localeCompare(JSON.stringify(b.conditionalEdges));
  });

  return entries;
}

export function serializeMonetarySignature(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): string {
  return JSON.stringify(extractMonetarySignature(nodes, edges));
}

/** Evaluates a structured condition rule against a runtime/simulation context without eval(). */
export function evaluateConditionRule(
  condition: WorkflowConditionRule | Record<string, unknown> | null | undefined,
  context: Record<string, unknown>,
): boolean {
  if (!condition || typeof condition !== "object") return true;

  if (Array.isArray((condition as { all?: unknown[] }).all)) {
    return ((condition as { all: Record<string, unknown>[] }).all).every((item) =>
      evaluateConditionRule(item, context),
    );
  }
  if (Array.isArray((condition as { any?: unknown[] }).any)) {
    return ((condition as { any: Record<string, unknown>[] }).any).some((item) =>
      evaluateConditionRule(item, context),
    );
  }

  const field = typeof condition.field === "string" ? condition.field : "";
  const op = typeof condition.op === "string" ? condition.op : "eq";
  const target = (condition as { value?: unknown }).value;
  if (!field) return true;

  const actual = context[field];
  if (op === "exists") return actual !== undefined && actual !== null && actual !== "";
  if (actual === undefined || actual === null || actual === "") return false;

  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    const aNum = Number(actual);
    const tNum = Number(target);
    if (!Number.isFinite(aNum) || !Number.isFinite(tNum)) return false;
    const a = field === "amount" ? toCentavos(aNum) : aNum;
    const t = field === "amount" ? toCentavos(tNum) : tNum;
    if (op === "gt") return a > t;
    if (op === "gte") return a >= t;
    if (op === "lt") return a < t;
    return a <= t;
  }

  const aText = String(actual).trim().toLowerCase();
  if (op === "eq") return aText === String(target ?? "").trim().toLowerCase();
  if (op === "neq") return aText !== String(target ?? "").trim().toLowerCase();
  if (op === "in" && Array.isArray(target)) {
    return target.some((entry) => String(entry).trim().toLowerCase() === aText);
  }
  if (op === "not_in" && Array.isArray(target)) {
    return !target.some((entry) => String(entry).trim().toLowerCase() === aText);
  }
  return false;
}

/** Resolves active non-admin LEDIPO staff eligible to act on an office-role approval stage. */
export function resolveStaffForNode(
  node: Pick<
    WorkflowNodeRecord,
    "nodeType" | "targetRoleKey" | "scopeResolution" | "specificOfficeId"
  >,
  staff: readonly WorkflowStaffMember[],
  _originOfficeId?: string | null,
  excludeUserId?: string | null,
): WorkflowStaffMember[] {
  if (
    node.nodeType !== "role_step" ||
    !node.targetRoleKey ||
    node.targetRoleKey === "admin" ||
    isProjectSubRoleKey(node.targetRoleKey)
  ) {
    return [];
  }

  return staff.filter((person) => {
    if (!person.isActive || person.role === "admin") return false;
    if (excludeUserId && person.id === excludeUserId) return false;
    return person.effectiveRoleKey === node.targetRoleKey;
  });
}

/** Formats an approval stage's scope in consistent LEDIPO copy. */
export function formatScopeLabel(
  _node: Pick<WorkflowNodeRecord, "scopeResolution" | "specificOfficeId">,
  _officeNameMap: Record<string, string> = {},
): string {
  return "LEDIPO";
}

/** Formats SLA hours cleanly (e.g. 24 -> "24h", 72 -> "3d (72h)"). */
export function formatSlaCompact(hours: number | null | undefined): string | null {
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 1) return null;
  if (hours >= 24 && hours % 24 === 0) {
    const days = hours / 24;
    return `${days}d`;
  }
  return `${hours}h`;
}

/**
 * Production validation engine:
 * 11 blocking structural/data rules + 4 operational advisories.
 */
export function validateWorkflowGraph(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  staff: readonly WorkflowStaffMember[] = [],
  roleLabels: Record<string, string> = {},
  _offices: readonly WorkflowOfficeOption[] = [],
  entityType?: string,
  options?: WorkflowGraphValidationOptions,
): GraphValidationResult {
  const errors: GraphValidationIssue[] = [];
  const warnings: GraphValidationIssue[] = [];

  const officePettyCashCap =
    options?.budgetMonetaryLock?.officePettyCashCap &&
    options.budgetMonetaryLock.officePettyCashCap > 0
      ? options.budgetMonetaryLock.officePettyCashCap
      : options?.officePettyCashCap && options.officePettyCashCap > 0
        ? options.officePettyCashCap
        : 30000;

  if (nodes.length === 0) {
    return {
      valid: false,
      errors: [
        {
          code: "empty",
          message: "Add a Submission stage and at least one Final Approval stage.",
        },
      ],
      warnings: [],
    };
  }

  // Rule 6 Monetary Lock check (client-side parity with Postgres wf_validate_version)
  if (isMonetaryWorkflowEntityType(entityType) && options?.budgetMonetaryLock?.locked) {
    const baselineSig =
      options.budgetMonetaryLock.publishedMonetarySignature ??
      (options.budgetMonetaryLock.baselineNodes
        ? serializeMonetarySignature(
            options.budgetMonetaryLock.baselineNodes,
            options.budgetMonetaryLock.baselineEdges ?? [],
          )
        : null);
    if (baselineSig !== null) {
      const currentSig = serializeMonetarySignature(nodes, edges);
      if (currentSig !== baselineSig) {
        const fy = options.budgetMonetaryLock.fiscalYear ?? new Date().getFullYear();
        errors.push({
          code: "budget_monetary_lock",
          nodeId: nodes.find((n) => n.nodeType === "condition_gateway")?.id,
          message: `Money thresholds and Amount Check rules are locked while the FY ${fy} Office Budget is locked. You can still edit approver roles, stages, and SLAs.`,
        });
      }
    }
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const validEdges = edges.filter(
    (edge) =>
      edge.sourceNodeId !== edge.targetNodeId &&
      nodeById.has(edge.sourceNodeId) &&
      nodeById.has(edge.targetNodeId),
  );

  // 1. Entry & exit cardinality (strictly 1 Submission, strictly 1 Final Approval, at most 1 Rejection where supported)
  const capabilities = entityType ? getWorkflowEntityCapabilities(entityType) : null;

  const starts = nodes.filter((node) => node.nodeType === "start");
  if (starts.length !== 1) {
    errors.push({
      code: "start_count",
      message: "An approval flow must have exactly one Submission stage.",
    });
  }

  const approvedTerminals = nodes.filter((node) => node.nodeType === "terminal_approved");
  if (approvedTerminals.length !== 1) {
    errors.push({
      code: approvedTerminals.length < 1 ? "missing_approved" : "duplicate_approved",
      nodeId: approvedTerminals.length > 1 ? approvedTerminals[1].id : undefined,
      message: "An approval flow must have exactly one Final Approval stage.",
    });
  }

  const rejectedTerminals = nodes.filter((node) => node.nodeType === "terminal_rejected");
  if (capabilities && !capabilities.allowRejection && rejectedTerminals.length > 0) {
    for (const rej of rejectedTerminals) {
      errors.push({
        code: "disallowed_rejection",
        nodeId: rej.id,
        message: `Remove "${rej.label}" — work reviews and closeouts use "Send back for revision" instead of permanent Rejection.`,
      });
    }
  } else if (rejectedTerminals.length > 1) {
    errors.push({
      code: "duplicate_rejected",
      nodeId: rejectedTerminals[1].id,
      message: "An approval flow can have at most one Rejection stage.",
    });
  }

  if (capabilities && !capabilities.allowRejection) {
    for (const edge of validEdges) {
      if (edge.edgeType === "reject") {
        errors.push({
          code: "disallowed_rejection",
          nodeId: edge.sourceNodeId,
          edgeId: edge.id,
          message: `Remove the Reject transition — this flow uses "Send back for revision" instead.`,
        });
      }
    }
  }

  if (capabilities && !capabilities.allowAmountCheck) {
    for (const gw of nodes.filter((n) => n.nodeType === "condition_gateway")) {
      errors.push({
        code: "disallowed_amount_check",
        nodeId: gw.id,
        message: `Remove Amount Check "${gw.label}" — this flow does not have a ₱ request amount.`,
      });
    }
  }

  const startLabel = starts[0]?.label || "Submission";
  const roleStepsInGraph = nodes.filter((node) => node.nodeType === "role_step");
  if (roleStepsInGraph.length === 0) {
    errors.push({
      code: "no_approval_stage",
      nodeId: starts[0]?.id,
      message: "Add at least one Approval Stage between Submission and Final Approval.",
    });
  }

  // 2. Duplicate transition guard (same source, target, and edgeType)
  const seenEdgeTriples = new Set<string>();
  for (const edge of validEdges) {
    const srcNode = nodeById.get(edge.sourceNodeId);
    const tgtNode = nodeById.get(edge.targetNodeId);
    const srcName = srcNode?.label || "Stage";
    const tgtName = tgtNode?.label || "Stage";

    if (
      edge.edgeType !== "return_for_revision" &&
      tgtNode?.nodeType === "start"
    ) {
      errors.push({
        code: "forward_to_start",
        nodeId: edge.sourceNodeId,
        edgeId: edge.id,
        message: `Not allowed: "${srcName}" → "${startLabel}" must use Transition Type "Return for Revision".`,
      });
    }

    if (
      srcNode?.nodeType === "start" &&
      edge.edgeType !== "return_for_revision" &&
      (tgtNode?.nodeType === "terminal_approved" || tgtNode?.nodeType === "terminal_rejected")
    ) {
      errors.push({
        code: "start_to_terminal_bypass",
        nodeId: edge.sourceNodeId,
        edgeId: edge.id,
        message: `Not allowed: "${srcName}" cannot connect directly to "${tgtName}". Route submissions through an Approval Stage first.`,
      });
    }

    const sig = `${edge.sourceNodeId}::${edge.targetNodeId}::${edge.edgeType}`;
    if (seenEdgeTriples.has(sig)) {
      errors.push({
        code: "duplicate_transition",
        nodeId: edge.sourceNodeId,
        edgeId: edge.id,
        message: `Duplicate transition from "${srcName}" to "${tgtName}".`,
      });
    } else {
      seenEdgeTriples.add(sig);
    }
  }

  // 3. Kahn's topological sort on forward edges (excluding return_for_revision)
  const forwardEdges = validEdges.filter((edge) => edge.edgeType !== "return_for_revision");
  const inDegree = new Map<string, number>();
  const forwardAdj = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    forwardAdj.set(node.id, []);
  }
  for (const edge of forwardEdges) {
    forwardAdj.get(edge.sourceNodeId)?.push(edge.targetNodeId);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let processed = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    processed += 1;
    for (const next of forwardAdj.get(current) || []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (processed < nodes.length) {
    const cyclicNodeIds = new Set(
      nodes.filter((n) => (inDegree.get(n.id) ?? 0) > 0).map((n) => n.id),
    );
    const cyclicEdge = forwardEdges.find(
      (e) => cyclicNodeIds.has(e.sourceNodeId) && cyclicNodeIds.has(e.targetNodeId),
    );
    const cyclicNode =
      (cyclicEdge ? nodeById.get(cyclicEdge.sourceNodeId) : undefined) ??
      nodes.find((n) => cyclicNodeIds.has(n.id));
    const cyclicTarget = cyclicEdge ? nodeById.get(cyclicEdge.targetNodeId) : undefined;
    errors.push({
      code: "cycle",
      nodeId: cyclicNode?.id,
      edgeId: cyclicEdge?.id,
      message:
        cyclicNode && cyclicTarget
          ? `Not allowed: forward loop between "${cyclicNode.label}" and "${cyclicTarget.label}". Approval stages cannot loop back up to earlier stages — use Return for Revision to "${startLabel}" instead.`
          : `Not allowed: forward transitions form a loop. Use "Return for Revision" back to "${startLabel}" instead.`,
    });
  }

  // 4. Reachability from Submission
  if (starts.length === 1) {
    const visited = new Set<string>([starts[0].id]);
    const bfs = [starts[0].id];
    while (bfs.length > 0) {
      const current = bfs.shift()!;
      for (const edge of validEdges) {
        if (edge.sourceNodeId === current && !visited.has(edge.targetNodeId)) {
          visited.add(edge.targetNodeId);
          bfs.push(edge.targetNodeId);
        }
      }
    }
    const disconnected = nodes.filter((node) => !visited.has(node.id));
    for (const orphan of disconnected) {
      errors.push({
        code: "unreachable",
        nodeId: orphan.id,
        message: `Connect "${orphan.label || "Untitled stage"}" from Submission.`,
      });
    }
  }

  // 5. Return-for-revision edges must originate from an Approval Stage and target Submission (never another approval stage)
  for (const edge of validEdges) {
    if (edge.edgeType !== "return_for_revision") continue;
    const source = nodeById.get(edge.sourceNodeId);
    const target = nodeById.get(edge.targetNodeId);
    const srcName = source?.label || "Stage";
    const tgtName = target?.label || "Stage";
    if (!source || source.nodeType !== "role_step") {
      errors.push({
        code: "invalid_return",
        nodeId: edge.sourceNodeId,
        edgeId: edge.id,
        message: `Not allowed: only Approval Stages can have a Return for Revision transition (remove from "${srcName}").`,
      });
      continue;
    }
    if (!target || target.nodeType !== "start") {
      errors.push({
        code: "invalid_return",
        nodeId: edge.sourceNodeId,
        edgeId: edge.id,
        message: `Not allowed: "${srcName}" cannot return for revision to "${tgtName}". Return paths must point back to "${startLabel}" so the submitter can revise and resubmit.`,
      });
    }
  }

  // Track duplicate stage labels for operational audit clarity
  const labelCounts = new Map<string, WorkflowNodeRecord[]>();

  // 6. Per-stage checks
  for (const node of nodes) {
    const trimmedLabel = node.label.trim();
    if (trimmedLabel.length < 2 || trimmedLabel.length > 80 || /[\x00-\x1f\x7f]/.test(node.label)) {
      errors.push({
        code: "invalid_label",
        nodeId: node.id,
        field: "label",
        message: `Stage name "${trimmedLabel || "Untitled"}" must be 2–80 valid characters.`,
      });
    } else if (node.nodeType === "role_step") {
      const norm = trimmedLabel.toLowerCase();
      const bucket = labelCounts.get(norm) ?? [];
      bucket.push(node);
      labelCounts.set(norm, bucket);
    }

    if (
      node.slaHours !== null &&
      (!Number.isInteger(node.slaHours) ||
        node.slaHours < WORKFLOW_SLA_MIN_HOURS ||
        node.slaHours > WORKFLOW_SLA_MAX_HOURS)
    ) {
      errors.push({
        code: "invalid_sla",
        nodeId: node.id,
        field: "slaHours",
        message: `Target SLA on "${node.label}" must be between ${WORKFLOW_SLA_MIN_HOURS} and ${WORKFLOW_SLA_MAX_HOURS.toLocaleString("en-US")} hours.`,
      });
    }

    const outgoingForward = forwardEdges.filter((edge) => edge.sourceNodeId === node.id);

    if (
      node.nodeType !== "terminal_approved" &&
      node.nodeType !== "terminal_rejected" &&
      outgoingForward.length === 0
    ) {
      errors.push({
        code: "dead_end",
        nodeId: node.id,
        message: `"${node.label}" needs a transition to a next stage.`,
      });
    }

    if (node.nodeType === "condition_gateway") {
      const condEdges = outgoingForward.filter((edge) => edge.edgeType === "conditional");
      const defaultEdges = outgoingForward.filter((edge) => edge.edgeType === "default");
      const rawValField = node.configJson?.value;
      const rawThreshold =
        rawValField === "" || rawValField === null || rawValField === undefined
          ? Number.NaN
          : Number(rawValField);
      const rawOp = String(node.configJson?.op ?? "gte").trim().toLowerCase();

      if (!["gt", "gte", "lt", "lte"].includes(rawOp)) {
        errors.push({
          code: "invalid_condition",
          nodeId: node.id,
          field: "op",
          message: `Amount Check "${node.label}" has an unsupported operator "${rawOp}".`,
        });
      }

      if (
        !Number.isFinite(rawThreshold) ||
        rawThreshold <= 0 ||
        rawThreshold > INPUT_LIMITS.MONEY_MAX_LINE
      ) {
        errors.push({
          code: "invalid_amount",
          nodeId: node.id,
          field: "amount",
          message: `Amount Check "${node.label}" needs a threshold above ₱0.00.`,
        });
      } else if (
        entityType === "office_petty_cash" &&
        toCentavos(rawThreshold) > toCentavos(officePettyCashCap)
      ) {
        errors.push({
          code: "exceeds_petty_cash_cap",
          nodeId: node.id,
          field: "amount",
          message: `Amount Check "${node.label}" (${formatPeso(rawThreshold)}) exceeds the Office Petty Cash Revolving Fund Cap (${formatPeso(officePettyCashCap)}) set in Office Budget.`,
        });
      }
      if (condEdges.length === 0) {
        errors.push({
          code: "missing_conditional",
          nodeId: node.id,
          message: `Amount Check "${node.label}" needs a matching rule branch.`,
        });
      } else {
        for (const ce of condEdges) {
          const ceCond = (ce.conditionJson ?? {}) as Record<string, unknown>;
          const ceVal =
            ceCond.value === "" || ceCond.value === null || ceCond.value === undefined
              ? Number.NaN
              : Number(ceCond.value);
          if (
            entityType === "office_petty_cash" &&
            Number.isFinite(ceVal) &&
            toCentavos(ceVal) > toCentavos(officePettyCashCap) &&
            !(Number.isFinite(rawThreshold) && toCentavos(rawThreshold) > toCentavos(officePettyCashCap))
          ) {
            errors.push({
              code: "exceeds_petty_cash_cap",
              nodeId: node.id,
              edgeId: ce.id,
              field: "amount",
              message: `Amount Check "${node.label}" branch (${formatPeso(ceVal)}) exceeds the Office Petty Cash Revolving Fund Cap (${formatPeso(officePettyCashCap)}).`,
            });
          }
        }
      }
      if (defaultEdges.length === 0) {
        errors.push({
          code: "missing_default",
          nodeId: node.id,
          message: `Amount Check "${node.label}" needs an "Otherwise (Default)" branch.`,
        });
      }
      if (condEdges.length > 0 && defaultEdges.length > 0) {
        const branchTargets = new Set([
          ...condEdges.map((e) => e.targetNodeId),
          ...defaultEdges.map((e) => e.targetNodeId),
        ]);
        if (branchTargets.size < 2) {
          errors.push({
            code: "gateway_same_target",
            nodeId: node.id,
            message: `Amount Check "${node.label}" routes both branches to the same stage.`,
          });
        }
      }
    }

    if (node.nodeType === "role_step") {
      // Every approval stage must have a Return for Revision transition back to Submission
      const outgoingReturns = validEdges.filter(
        (edge) => edge.sourceNodeId === node.id && edge.edgeType === "return_for_revision",
      );
      if (outgoingReturns.length === 0) {
        errors.push({
          code: "missing_return_path",
          nodeId: node.id,
          field: "return_for_revision",
          message: `"${node.label}" is missing a Return for Revision path to "${startLabel}". Add a "Request changes" transition so approvers can send work back instead of being forced to approve.`,
        });
      } else if (outgoingReturns.length > 1) {
        errors.push({
          code: "multiple_return_edges",
          nodeId: node.id,
          edgeId: outgoingReturns[1].id,
          field: "return_for_revision",
          message: `"${node.label}" has multiple Return for Revision paths. Keep only one return transition to "${startLabel}".`,
        });
      }

      // Blocking naming checks: catch generic placeholder names and misleading role-specific labels
      const assignedRoleLabel = node.targetRoleKey
        ? getProjectSubRoleMeta(node.targetRoleKey)?.label ||
          roleLabels[node.targetRoleKey] ||
          node.targetRoleKey
        : null;
      if (/^new approval stage$/i.test(trimmedLabel) || /\(copy\)\s*$/i.test(trimmedLabel)) {
        errors.push({
          code: "placeholder_stage_name",
          nodeId: node.id,
          field: "label",
          message: `Rename placeholder stage "${node.label}" to a clear review step name${
            assignedRoleLabel ? ` (e.g. "${assignedRoleLabel} Review")` : ""
          }.`,
        });
      } else if (
        node.targetRoleKey &&
        node.targetRoleKey !== "head" &&
        /\boffice\s+head\b|\bhead\s+(review|approval)\b/i.test(trimmedLabel)
      ) {
        errors.push({
          code: "role_label_mismatch",
          nodeId: node.id,
          roleKey: node.targetRoleKey,
          field: "label",
          message: `"${node.label}" is assigned to "${assignedRoleLabel}" instead of Office Head — rename the stage (e.g. "${assignedRoleLabel} Review") so notifications and audit logs match the actual approver.`,
        });
      } else if (
        node.targetRoleKey &&
        node.targetRoleKey !== "accounting_staff" &&
        /\baccounting\b/i.test(trimmedLabel)
      ) {
        errors.push({
          code: "role_label_mismatch",
          nodeId: node.id,
          roleKey: node.targetRoleKey,
          field: "label",
          message: `"${node.label}" is assigned to "${assignedRoleLabel}" instead of Accounting Staff — rename the stage so notifications and audit logs match the actual approver.`,
        });
      }

      if (!node.targetRoleKey) {
        errors.push({
          code: "missing_role",
          nodeId: node.id,
          field: "targetRoleKey",
          message: `Select an approver role for "${node.label}".`,
        });
      } else if (node.targetRoleKey === "admin") {
        errors.push({
          code: "admin_operational_block",
          nodeId: node.id,
          field: "targetRoleKey",
          message: `"${node.label}" cannot be assigned to Admin.`,
        });
      } else if (isProjectSubRoleKey(node.targetRoleKey)) {
        const subMeta = getProjectSubRoleMeta(node.targetRoleKey);
        if (capabilities && !capabilities.allowedSubRoles.includes(node.targetRoleKey)) {
          errors.push({
            code: "subrole_context_mismatch",
            nodeId: node.id,
            roleKey: node.targetRoleKey,
            message: `"${node.label}" cannot use ${subMeta?.label || node.targetRoleKey} on this flow type. Pick an approver role that exists for this request.`,
          });
        }
      } else {
        const roleName = roleLabels[node.targetRoleKey] || node.targetRoleKey;
        const permsSource = options?.rolePermissions;
        const rolePerms = permsSource
          ? typeof (permsSource as ReadonlyMap<string, ReadonlySet<string>>).get === "function"
            ? (permsSource as ReadonlyMap<string, ReadonlySet<string>>).get(node.targetRoleKey)
            : (permsSource as Record<string, ReadonlySet<string>>)[node.targetRoleKey]
          : undefined;
        const permAudit = auditApproverRolePermissions(
          node.targetRoleKey,
          rolePerms,
          roleName,
          entityType,
        );
        if (permAudit && !permAudit.hasRequiredAccess) {
          const missingLabels = permAudit.missingItems
            .map((item) => `"${item.label}"`)
            .join(" and ");
          warnings.push({
            code: "approver_missing_review_permissions",
            nodeId: node.id,
            roleKey: node.targetRoleKey,
            field: "targetRoleKey",
            message: `"${roleName}" on "${node.label}" has Review Queues ${permAudit.allowedCount}/${permAudit.totalCount} allowed (${missingLabels} denied). Enable Review Queues in Roles & Access so approvers can open Leader Reviews and verify submissions.`,
          });
        }

        const escConfig = getNodeSodEscalation(node);
        const rawMode =
          typeof node.configJson?.sod_escalation_mode === "string"
            ? node.configJson.sod_escalation_mode.trim().toLowerCase()
            : "none";
        const assigned = staff.length > 0 ? resolveStaffForNode(node, staff, null) : [];
        const soleOfficerId = assigned.length === 1 ? assigned[0].id : null;

        if (staff.length > 0 && assigned.length === 0) {
          errors.push({
            code: "unstaffed_role",
            nodeId: node.id,
            roleKey: node.targetRoleKey,
            field: "targetRoleKey",
            message: `No active LEDIPO staff currently match "${roleName}" for "${node.label}". Assign at least one active officer before publishing.`,
          });
        } else {
          if (rawMode && !["none", "auto", "manual"].includes(rawMode)) {
            errors.push({
              code: "invalid_escalation_config",
              nodeId: node.id,
              field: "sodEscalation",
              message: `Invalid escalation mode on "${node.label}". Choose None, Auto, or Manual.`,
            });
          } else if (
            staff.length > 0 &&
            assigned.length === 1 &&
            node.targetRoleKey !== "head" &&
            escConfig.mode === "none"
          ) {
            // Blocking error on non-Head 1-officer stages; Office Head (top authority) is NEVER forced to escalate downward.
            errors.push({
              code: "single_approver_sod_risk",
              nodeId: node.id,
              roleKey: node.targetRoleKey,
              field: "sodEscalation",
              message: `Only 1 active LEDIPO officer matches "${node.label}". Set Self-Submission Escalation to Auto or Manual, or assign a second officer to "${roleName}".`,
            });
          } else if (escConfig.mode === "auto") {
            if (node.targetRoleKey === "head") {
              errors.push({
                code: "invalid_escalation_config",
                nodeId: node.id,
                field: "sodEscalation",
                message: `Office Head is the root authority for all flows and cannot use Auto escalation on "${node.label}". Use None, or switch to Manual to delegate to a specific role.`,
              });
            } else {
              const autoTarget = resolveNodeAutoEscalationTarget(
                node,
                nodes,
                validEdges,
                entityType,
              );
              const headStaff =
                staff.length > 0
                  ? resolveStaffForNode(
                      {
                        nodeType: "role_step",
                        targetRoleKey: "head",
                        scopeResolution: node.scopeResolution,
                        specificOfficeId: node.specificOfficeId,
                      },
                      staff,
                      null,
                      soleOfficerId,
                    )
                  : [];

              if (!autoTarget) {
                errors.push({
                  code: "invalid_escalation_config",
                  nodeId: node.id,
                  field: "sodEscalation",
                  message: `Auto escalation on "${node.label}" could not resolve a fallback authority. Switch to Manual and pick who should approve.`,
                });
              } else if (
                staff.length > 0 &&
                (isProjectSubRoleKey(autoTarget.targetRoleKey) ||
                  autoTarget.targetRoleKey === "head")
              ) {
                if (headStaff.length === 0) {
                  errors.push({
                    code: "invalid_escalation_config",
                    nodeId: node.id,
                    field: "sodEscalation",
                    message: `Auto escalation on "${node.label}" needs an active Office Head as the root fallback, but no active Office Head was found.`,
                  });
                }
              } else if (staff.length > 0) {
                const targetStaff = resolveStaffForNode(
                  {
                    nodeType: "role_step",
                    targetRoleKey: autoTarget.targetRoleKey,
                    scopeResolution: node.scopeResolution,
                    specificOfficeId: node.specificOfficeId,
                  },
                  staff,
                  null,
                  soleOfficerId,
                );
                if (targetStaff.length === 0 && headStaff.length === 0) {
                  const targetRoleLabel =
                    roleLabels[autoTarget.targetRoleKey] || autoTarget.targetRoleKey;
                  errors.push({
                    code: "invalid_escalation_config",
                    nodeId: node.id,
                    field: "sodEscalation",
                    message: `Auto escalation target "${targetRoleLabel}" for "${node.label}" has no active independent LEDIPO officers.`,
                  });
                }
              }
            }
          } else if (escConfig.mode === "manual") {
            if (!escConfig.roleKey) {
              errors.push({
                code: "invalid_escalation_config",
                nodeId: node.id,
                field: "sodEscalationRoleKey",
                message: `Select an escalation role for "${node.label}" when Manual escalation is enabled.`,
              });
            } else if (
              escConfig.roleKey === "admin" ||
              escConfig.roleKey === node.targetRoleKey
            ) {
              errors.push({
                code: "invalid_escalation_config",
                nodeId: node.id,
                field: "sodEscalationRoleKey",
                message: `Manual escalation role on "${node.label}" must be a different non-Admin operational role.`,
              });
            } else if (staff.length > 0 && isProjectSubRoleKey(escConfig.roleKey)) {
              const headStaff = resolveStaffForNode(
                {
                  nodeType: "role_step",
                  targetRoleKey: "head",
                  scopeResolution: node.scopeResolution,
                  specificOfficeId: node.specificOfficeId,
                },
                staff,
                null,
                soleOfficerId,
              );
              if (headStaff.length === 0) {
                const escRoleLabel =
                  getProjectSubRoleMeta(escConfig.roleKey)?.label || escConfig.roleKey;
                errors.push({
                  code: "invalid_escalation_config",
                  nodeId: node.id,
                  field: "sodEscalationRoleKey",
                  message: `Selected escalation role "${escRoleLabel}" on "${node.label}" requires an active Office Head fallback.`,
                });
              }
            } else if (staff.length > 0) {
              const escStaff = resolveStaffForNode(
                {
                  nodeType: "role_step",
                  targetRoleKey: escConfig.roleKey,
                  scopeResolution: node.scopeResolution,
                  specificOfficeId: node.specificOfficeId,
                },
                staff,
                null,
                soleOfficerId,
              );
              if (escStaff.length === 0) {
                const escRoleLabel =
                  getProjectSubRoleMeta(escConfig.roleKey)?.label ||
                  roleLabels[escConfig.roleKey] ||
                  escConfig.roleKey;
                errors.push({
                  code: "invalid_escalation_config",
                  nodeId: node.id,
                  field: "sodEscalationRoleKey",
                  message: `Selected escalation role "${escRoleLabel}" on "${node.label}" has no active independent LEDIPO officers.`,
                });
              }
            }
          }

          if (staff.length > 0 && node.approvalPolicy === "all_in_scope" && assigned.length > 5) {
            warnings.push({
              code: "high_quorum_risk",
              nodeId: node.id,
              roleKey: node.targetRoleKey,
              message: `"${node.label}" requires unanimous approval from all ${assigned.length} eligible officers.`,
            });
          }
        }
      }
    }
  }

  for (const [, dupNodes] of labelCounts.entries()) {
    if (dupNodes.length > 1) {
      warnings.push({
        code: "duplicate_stage_name",
        nodeId: dupNodes[1].id,
        field: "label",
        message: `Multiple approval stages share the name "${dupNodes[0].label}". Use distinct stage names for clearer audit logs.`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/** Returns stages in topological execution order (Submission → Stages → Outcomes) for Table View. */
export function getTopologicalFlowOrder(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): WorkflowNodeRecord[] {
  if (nodes.length <= 1) return [...nodes];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const forwardEdges = edges.filter(
    (e) =>
      e.edgeType !== "return_for_revision" &&
      e.sourceNodeId !== e.targetNodeId &&
      nodeById.has(e.sourceNodeId) &&
      nodeById.has(e.targetNodeId),
  );

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of forwardEdges) {
    adj.get(e.sourceNodeId)?.push(e.targetNodeId);
    inDegree.set(e.targetNodeId, (inDegree.get(e.targetNodeId) ?? 0) + 1);
  }

  const typeRank = (t: WorkflowNodeRecord["nodeType"]): number => {
    if (t === "start") return 0;
    if (t === "condition_gateway") return 1;
    if (t === "role_step") return 2;
    if (t === "terminal_approved") return 4;
    if (t === "terminal_rejected") return 5;
    return 3;
  };

  const sortQueue = (ids: string[]) =>
    ids.sort((a, b) => {
      const na = nodeById.get(a)!;
      const nb = nodeById.get(b)!;
      return (
        typeRank(na.nodeType) - typeRank(nb.nodeType) ||
        na.positionY - nb.positionY ||
        na.positionX - nb.positionX
      );
    });

  const ready: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(id);
  }
  sortQueue(ready);

  const ordered: WorkflowNodeRecord[] = [];
  const placed = new Set<string>();
  while (ready.length > 0) {
    const id = ready.shift()!;
    if (placed.has(id)) continue;
    placed.add(id);
    const node = nodeById.get(id);
    if (node) ordered.push(node);
    for (const next of adj.get(id) || []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0 && !placed.has(next)) {
        ready.push(next);
        sortQueue(ready);
      }
    }
  }

  for (const n of nodes) {
    if (!placed.has(n.id)) ordered.push(n);
  }
  return ordered;
}

/** Returns strictly valid targets for a Return-for-Revision transition (Submission only — never another approval stage). */
export function getValidReturnTargets(
  sourceNodeId: string,
  nodes: readonly WorkflowNodeRecord[],
  _edges: readonly WorkflowEdgeRecord[],
): WorkflowNodeRecord[] {
  const source = nodes.find((n) => n.id === sourceNodeId);
  if (!source || source.nodeType !== "role_step") return [];
  return nodes.filter((node) => node.id !== sourceNodeId && node.nodeType === "start");
}

/**
 * Splices a newly created stage directly onto an existing transition (A → B becomes A → New → B),
 * preserving any condition metadata on the incoming edge and automatically wiring fallback paths.
 */
export function insertNodeOnEdge(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  edgeId: string,
  newNode: WorkflowNodeRecord,
): { nodes: WorkflowNodeRecord[]; edges: WorkflowEdgeRecord[] } {
  const targetEdge = edges.find((e) => e.id === edgeId);
  if (!targetEdge) {
    return { nodes: [...nodes, newNode], edges: [...edges] };
  }

  const updatedIncoming: WorkflowEdgeRecord = {
    ...targetEdge,
    targetNodeId: newNode.id,
  };

  const nextEdges: WorkflowEdgeRecord[] = edges.map((e) =>
    e.id === edgeId ? updatedIncoming : e,
  );

  if (newNode.nodeType === "condition_gateway") {
    const rawVal = Number(newNode.configJson?.value);
    const amount = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 5000;
    const op = normalizeConditionOp(newNode.configJson?.op);
    const approvedNode =
      nodes.find((n) => n.nodeType === "terminal_approved" && n.id !== targetEdge.targetNodeId) ||
      nodes.find((n) => n.nodeType === "terminal_approved");
    const fallbackTargetId =
      approvedNode && approvedNode.id !== targetEdge.targetNodeId
        ? approvedNode.id
        : targetEdge.targetNodeId;

    nextEdges.push(
      {
        id: crypto.randomUUID(),
        versionId: newNode.versionId,
        sourceNodeId: newNode.id,
        targetNodeId: targetEdge.targetNodeId,
        edgeType: "conditional",
        label: formatConditionBranchLabel(op, amount),
        priority: 10,
        conditionJson: { field: "amount", op, value: amount },
      },
      {
        id: crypto.randomUUID(),
        versionId: newNode.versionId,
        sourceNodeId: newNode.id,
        targetNodeId: fallbackTargetId,
        edgeType: "default",
        label: "Otherwise",
        priority: 20,
        conditionJson: null,
      },
    );
  } else if (
    newNode.nodeType !== "terminal_approved" &&
    newNode.nodeType !== "terminal_rejected"
  ) {
    nextEdges.push({
      id: crypto.randomUUID(),
      versionId: newNode.versionId,
      sourceNodeId: newNode.id,
      targetNodeId: targetEdge.targetNodeId,
      edgeType: "approve",
      label: "Approve",
      priority: 10,
      conditionJson: null,
    });
  }

  return {
    nodes: [...nodes, newNode],
    edges: nextEdges,
  };
}

/**
 * Removes a stage and safely auto-bridges A → C when removing a simple linear middle stage
 * (1 incoming forward edge & 1 outgoing forward edge) without breaking multi-branch gateways.
 */
export function removeNodeWithBridge(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  nodeId: string,
): { nodes: WorkflowNodeRecord[]; edges: WorkflowEdgeRecord[]; bridged: boolean } {
  const target = nodes.find((n) => n.id === nodeId);
  if (!target || target.nodeType === "start") {
    return { nodes: [...nodes], edges: [...edges], bridged: false };
  }
  // Protect the single Final Approval anchor unless a duplicate already exists
  if (
    target.nodeType === "terminal_approved" &&
    nodes.filter((n) => n.nodeType === "terminal_approved").length <= 1
  ) {
    return { nodes: [...nodes], edges: [...edges], bridged: false };
  }

  const incomingForward = edges.filter(
    (e) => e.targetNodeId === nodeId && e.edgeType !== "return_for_revision",
  );
  const outgoingForward = edges.filter(
    (e) =>
      e.sourceNodeId === nodeId &&
      e.edgeType !== "return_for_revision" &&
      e.edgeType !== "reject",
  );

  const remainingNodes = nodes.filter((n) => n.id !== nodeId);
  const remainingEdges = edges.filter(
    (e) => e.sourceNodeId !== nodeId && e.targetNodeId !== nodeId,
  );

  let bridged = false;
  if (
    target.nodeType === "role_step" &&
    incomingForward.length === 1 &&
    outgoingForward.length === 1
  ) {
    const inEdge = incomingForward[0];
    const outEdge = outgoingForward[0];
    if (inEdge.sourceNodeId !== outEdge.targetNodeId) {
      const alreadyExists = remainingEdges.some(
        (e) =>
          e.sourceNodeId === inEdge.sourceNodeId &&
          e.targetNodeId === outEdge.targetNodeId &&
          e.edgeType === inEdge.edgeType,
      );
      if (!alreadyExists) {
        remainingEdges.push({
          ...inEdge,
          id: crypto.randomUUID(),
          targetNodeId: outEdge.targetNodeId,
        });
        bridged = true;
      }
    }
  }

  return { nodes: remainingNodes, edges: remainingEdges, bridged };
}

/** Auto-arranges workflow nodes cleanly in Vertical (TB) or Horizontal (LR) layout using Dagre. */
export function autoLayoutWorkflowNodes(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  direction: WorkflowLayoutDirection,
): WorkflowNodeRecord[] {
  if (nodes.length === 0) return [];
  const graph = new dagre.graphlib.Graph();
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({
    rankdir: direction,
    nodesep: direction === "TB" ? 92 : 68,
    ranksep: direction === "TB" ? 116 : 136,
    marginx: 48,
    marginy: 40,
  });

  for (const node of nodes) {
    graph.setNode(node.id, {
      width: WORKFLOW_NODE_WIDTH,
      height: WORKFLOW_NODE_HEIGHT,
    });
  }

  for (const edge of edges) {
    if (edge.edgeType === "return_for_revision") continue;
    if (graph.hasNode(edge.sourceNodeId) && graph.hasNode(edge.targetNodeId)) {
      graph.setEdge(edge.sourceNodeId, edge.targetNodeId);
    }
  }

  dagre.layout(graph);

  return nodes.map((node) => {
    const pos = graph.node(node.id);
    if (!pos) return node;
    return {
      ...node,
      positionX: Math.round(pos.x - WORKFLOW_NODE_WIDTH / 2),
      positionY: Math.round(pos.y - WORKFLOW_NODE_HEIGHT / 2),
    };
  });
}

/** Dry-run route simulator with SoD requester simulation, SLA summation, and office-tagged eligible officers. */
export function simulateWorkflowRoute(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  staff: readonly WorkflowStaffMember[],
  input: {
    amount: number;
    officeId: string | null;
    entityType?: string | null;
    requesterRoleKey?: string | null;
    roleLabels?: Record<string, string>;
    officeNameMap?: Record<string, string>;
    roleHierarchyParentMap?: ReadonlyMap<string, string | null>;
  },
): RouteSimulationResult {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const start = nodes.find((node) => node.nodeType === "start");
  if (!start) {
    return {
      visitedNodeIds: [],
      visitedEdgeIds: [],
      steps: [],
      outcome: "incomplete",
      totalSlaHours: 0,
      sodBlockedNodeIds: [],
    };
  }

  const context: Record<string, unknown> = {
    amount: input.amount,
    office_id: input.officeId || "",
  };

  // Pick a representative simulated requester for Separation-of-Duties preview if requesterRoleKey is specified
  const simulatedRequester = input.requesterRoleKey
    ? staff.find(
        (person) =>
          person.isActive &&
          person.role !== "admin" &&
          person.effectiveRoleKey === input.requesterRoleKey &&
          (!input.officeId || person.orgId === input.officeId),
      ) || null
    : null;

  const visitedNodeIds: string[] = [];
  const visitedEdgeIds: string[] = [];
  const steps: RouteSimulationStep[] = [];
  const sodBlockedNodeIds: string[] = [];
  const visitedSet = new Set<string>();
  const queue: string[] = [start.id];
  let outcome: "approved" | "rejected" | "incomplete" = "incomplete";
  let totalSlaHours = 0;
  let guard = 0;

  while (queue.length > 0 && guard < 40) {
    guard += 1;
    const currentId = queue.shift()!;
    if (visitedSet.has(currentId)) continue;
    const node = nodeById.get(currentId);
    if (!node) continue;

    visitedSet.add(currentId);
    visitedNodeIds.push(currentId);

    const isSubRole = node.nodeType === "role_step" && isProjectSubRoleKey(node.targetRoleKey);
    const subMeta = isSubRole ? getProjectSubRoleMeta(node.targetRoleKey) : null;

    const rawAssignees =
      node.nodeType === "role_step" && !isSubRole
        ? resolveStaffForNode(node, staff, input.officeId, null)
        : [];
    let sodAssignees =
      node.nodeType === "role_step" && !isSubRole
        ? resolveStaffForNode(node, staff, input.officeId, simulatedRequester?.id ?? null)
        : [];
    let excludedRequesterCount = Math.max(0, rawAssignees.length - sodAssignees.length);
    let escalatedToLabel: string | undefined;
    let stepNote: string | undefined;

    if (isSubRole && node.targetRoleKey) {
      const reqKey = input.requesterRoleKey || "";
      if (node.targetRoleKey === "nearest_lead") {
        if (reqKey === "subtask_lead") {
          escalatedToLabel = "Escalates → Task Lead";
          stepNote = "Submitter is Subtask Lead; Nearest Work Lead automatically climbs to Task Lead.";
        } else if (reqKey === "task_lead") {
          escalatedToLabel = "Escalates → Project Lead";
          stepNote = "Submitter is Task Lead; Nearest Work Lead automatically climbs to Project Lead.";
        } else if (reqKey === "project_lead") {
          escalatedToLabel = "Escalates → Office Head";
          stepNote = "Submitter is Project Lead; Nearest Work Lead automatically climbs to Office Head.";
        } else if (reqKey === "head") {
          excludedRequesterCount = 1;
          sodBlockedNodeIds.push(node.id);
          stepNote = "Office Head is the top of the climb chain and cannot self-approve.";
        } else {
          escalatedToLabel = "Nearest independent lead";
          stepNote = subMeta?.description;
        }
      } else if (reqKey && reqKey === node.targetRoleKey) {
        if (node.targetRoleKey === "subtask_lead") {
          escalatedToLabel = "Escalates → Task/Project Lead → Office Head";
          stepNote = "Submitter is Subtask Lead; climbs to Parent/Task/Project Lead or Office Head (root).";
        } else if (node.targetRoleKey === "task_lead") {
          escalatedToLabel = "Escalates → Project Lead → Office Head";
          stepNote = "Submitter is Task Lead; climbs to Project Lead or Office Head (root).";
        } else if (node.targetRoleKey === "project_lead") {
          escalatedToLabel = "Escalates → Office Head";
          stepNote = "Submitter is Project Lead; automatically climbs to Office Head (root).";
        } else {
          excludedRequesterCount = 1;
          sodBlockedNodeIds.push(node.id);
          stepNote = `SoD clash: Submitter holds ${subMeta?.label || node.targetRoleKey} and cannot approve their own item.`;
        }
      } else {
        stepNote = subMeta?.description;
      }
    } else if (
      node.nodeType === "role_step" &&
      excludedRequesterCount > 0 &&
      sodAssignees.length === 0
    ) {
      const esc = getNodeSodEscalation(node);
      if (esc.mode === "auto") {
        const autoTarget = resolveNodeAutoEscalationTarget(
          node,
          nodes,
          edges,
          input.entityType,
        );
        const headStaff = resolveStaffForNode(
          {
            nodeType: "role_step",
            targetRoleKey: "head",
            scopeResolution: node.scopeResolution,
            specificOfficeId: node.specificOfficeId,
          },
          staff,
          input.officeId,
          simulatedRequester?.id ?? null,
        );
        if (autoTarget) {
          const targetLabel =
            autoTarget.targetNodeLabel ||
            getProjectSubRoleMeta(autoTarget.targetRoleKey)?.label ||
            input.roleLabels?.[autoTarget.targetRoleKey] ||
            autoTarget.targetRoleKey;
          const escStaff = isProjectSubRoleKey(autoTarget.targetRoleKey)
            ? headStaff
            : resolveStaffForNode(
                {
                  nodeType: "role_step",
                  targetRoleKey: autoTarget.targetRoleKey,
                  scopeResolution: node.scopeResolution,
                  specificOfficeId: node.specificOfficeId,
                },
                staff,
                input.officeId,
                simulatedRequester?.id ?? null,
              );
          const resolvedStaff = escStaff.length > 0 ? escStaff : headStaff;
          if (resolvedStaff.length > 0) {
            sodAssignees = resolvedStaff;
            escalatedToLabel = autoTarget.shortBadge;
            stepNote = `When the sole officer submits their own item, Auto ${autoTarget.explanation}`;
          } else {
            sodBlockedNodeIds.push(node.id);
            stepNote = `Auto-escalation target "${targetLabel}" has 0 independent officers (and no active Office Head fallback).`;
          }
        } else {
          sodBlockedNodeIds.push(node.id);
          stepNote =
            "Office Head is the root authority for all flows — Auto escalation cannot climb above Head.";
        }
      } else if (esc.mode === "manual" && esc.roleKey) {
        const escLabel =
          getProjectSubRoleMeta(esc.roleKey)?.label ||
          input.roleLabels?.[esc.roleKey] ||
          esc.roleKey;
        const headStaff = resolveStaffForNode(
          {
            nodeType: "role_step",
            targetRoleKey: "head",
            scopeResolution: node.scopeResolution,
            specificOfficeId: node.specificOfficeId,
          },
          staff,
          input.officeId,
          simulatedRequester?.id ?? null,
        );
        const escStaff = isProjectSubRoleKey(esc.roleKey)
          ? headStaff
          : resolveStaffForNode(
              {
                nodeType: "role_step",
                targetRoleKey: esc.roleKey,
                scopeResolution: node.scopeResolution,
                specificOfficeId: node.specificOfficeId,
              },
              staff,
              input.officeId,
              simulatedRequester?.id ?? null,
            );
        if (escStaff.length > 0) {
          sodAssignees = escStaff;
          escalatedToLabel = isProjectSubRoleKey(esc.roleKey)
            ? `Manual → ${escLabel} / Head`
            : `Manual → ${escLabel}`;
          stepNote = `Escalates to your selected role "${escLabel}" when the sole officer submits their own item.`;
        } else {
          sodBlockedNodeIds.push(node.id);
          stepNote = `Selected escalation role "${escLabel}" has 0 independent officers.`;
        }
      } else {
        sodBlockedNodeIds.push(node.id);
        stepNote =
          "SoD clash: Submitter is the only officer in this role and no Auto or Manual escalation is configured.";
      }
    }

    if (typeof node.slaHours === "number" && node.slaHours > 0) {
      totalSlaHours += node.slaHours;
    }

    let matchedBranchLabel: string | undefined;

    const outgoing = edges
      .filter((edge) => edge.sourceNodeId === node.id && edge.edgeType !== "return_for_revision")
      .sort((a, b) => {
        if (a.edgeType === "default" && b.edgeType !== "default") return 1;
        if (b.edgeType === "default" && a.edgeType !== "default") return -1;
        return a.priority - b.priority;
      });

    if (node.nodeType === "condition_gateway") {
      const matched =
        outgoing.find(
          (edge) =>
            edge.edgeType !== "default" &&
            evaluateConditionRule(edge.conditionJson, context),
        ) || outgoing.find((edge) => edge.edgeType === "default");

      if (matched) {
        matchedBranchLabel =
          matched.label || (matched.edgeType === "default" ? "Otherwise" : "Matched");
        visitedEdgeIds.push(matched.id);
        queue.push(matched.targetNodeId);
      }
    } else if (node.nodeType === "terminal_approved") {
      outcome = "approved";
    } else if (node.nodeType === "terminal_rejected") {
      outcome = "rejected";
    } else {
      const nextEdges = outgoing.filter((edge) => edge.edgeType !== "reject");
      for (const edge of nextEdges) {
        if (
          edge.edgeType === "conditional" &&
          !evaluateConditionRule(edge.conditionJson, context)
        ) {
          continue;
        }
        visitedEdgeIds.push(edge.id);
        queue.push(edge.targetNodeId);
      }
    }

    steps.push({
      nodeId: node.id,
      label: node.label,
      nodeType: node.nodeType,
      roleKey: node.targetRoleKey,
      roleLabel: node.targetRoleKey
        ? input.roleLabels?.[node.targetRoleKey] || subMeta?.label || node.targetRoleKey
        : undefined,
      isDynamicSubRole: isSubRole,
      dynamicBadge: subMeta?.shortBadge,
      escalatedToLabel,
      scopeResolution: node.scopeResolution,
      specificOfficeId: node.specificOfficeId,
      specificOfficeName: "LEDIPO",
      approvalPolicy: node.approvalPolicy,
      slaHours: node.slaHours,
      matchedBranchLabel,
      excludedRequesterCount,
      assignees: sodAssignees.map((p) => ({
        id: p.id,
        fullName: p.fullName,
        orgId: p.orgId,
        orgName: "LEDIPO",
      })),
      note: stepNote,
    });
  }

  return {
    visitedNodeIds,
    visitedEdgeIds,
    steps,
    outcome,
    totalSlaHours,
    sodBlockedNodeIds,
  };
}

/** Checks whether assigning `parentRoleKey` to `roleKey` would create a cycle in a tree. */
export function wouldCreateRoleCycle(
  roleKey: string,
  parentRoleKey: string | null,
  parentMap: ReadonlyMap<string, string | null>,
): boolean {
  if (!parentRoleKey) return false;
  if (parentRoleKey === roleKey) return true;
  const visited = new Set<string>([roleKey]);
  let cursor: string | null | undefined = parentRoleKey;
  while (cursor) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = parentMap.get(cursor);
  }
  return false;
}
