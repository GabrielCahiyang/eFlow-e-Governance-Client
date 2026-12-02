import dagre from "@dagrejs/dagre";
import { formatPeso, fromCentavos, toCentavos } from "../../../shared/currency";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import {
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

  // 2. Duplicate transition guard (same source, target, and edgeType)
  const seenEdgeTriples = new Set<string>();
  for (const edge of validEdges) {
    const sig = `${edge.sourceNodeId}::${edge.targetNodeId}::${edge.edgeType}`;
    if (seenEdgeTriples.has(sig)) {
      const srcName = nodeById.get(edge.sourceNodeId)?.label || "Stage";
      const tgtName = nodeById.get(edge.targetNodeId)?.label || "Stage";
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
    const cyclicNode = nodes.find((n) => (inDegree.get(n.id) ?? 0) > 0);
    errors.push({
      code: "cycle",
      nodeId: cyclicNode?.id,
      message:
        'Forward transitions form a loop. Use "Return for Revision" for revision paths.',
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

  // 5. Return-for-revision edges must only target Submission or an upstream ancestor
  for (const edge of validEdges) {
    if (edge.edgeType !== "return_for_revision") continue;
    const target = nodeById.get(edge.targetNodeId);
    if (!target || target.nodeType === "start") continue;
    const seen = new Set<string>([edge.targetNodeId]);
    const walk = [edge.targetNodeId];
    let isAncestor = false;
    while (walk.length > 0) {
      const curr = walk.shift()!;
      if (curr === edge.sourceNodeId) {
        isAncestor = true;
        break;
      }
      for (const next of forwardAdj.get(curr) || []) {
        if (!seen.has(next)) {
          seen.add(next);
          walk.push(next);
        }
      }
    }
    if (!isAncestor) {
      errors.push({
        code: "invalid_return",
        nodeId: edge.sourceNodeId,
        edgeId: edge.id,
        message: `Return path from "${nodeById.get(edge.sourceNodeId)?.label || "Stage"}" must point to Submission or an earlier stage.`,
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
      } else if (staff.length > 0) {
        const assigned = resolveStaffForNode(node, staff, null);
        const roleName = roleLabels[node.targetRoleKey] || node.targetRoleKey;
        if (assigned.length === 0) {
          warnings.push({
            code: "unstaffed_role",
            nodeId: node.id,
            roleKey: node.targetRoleKey,
            message: `No active LEDIPO staff match "${roleName}" for "${node.label}".`,
          });
        } else {
          if (assigned.length === 1) {
            warnings.push({
              code: "single_approver_sod_risk",
              nodeId: node.id,
              roleKey: node.targetRoleKey,
              message: `Only 1 active LEDIPO officer matches "${node.label}" — add a backup if that officer may submit requests.`,
            });
          }
          if (node.approvalPolicy === "all_in_scope" && assigned.length > 5) {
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

/** Returns strictly valid targets for a Return-for-Revision transition (Submission + upstream ancestors). */
export function getValidReturnTargets(
  sourceNodeId: string,
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): WorkflowNodeRecord[] {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const reverseAdj = new Map<string, string[]>();
  for (const n of nodes) reverseAdj.set(n.id, []);
  for (const e of edges) {
    if (e.edgeType === "return_for_revision") continue;
    if (nodeById.has(e.sourceNodeId) && nodeById.has(e.targetNodeId)) {
      reverseAdj.get(e.targetNodeId)?.push(e.sourceNodeId);
    }
  }

  const ancestors = new Set<string>();
  const walk = [...(reverseAdj.get(sourceNodeId) || [])];
  while (walk.length > 0) {
    const curr = walk.shift()!;
    if (curr === sourceNodeId || ancestors.has(curr)) continue;
    ancestors.add(curr);
    for (const parent of reverseAdj.get(curr) || []) {
      if (!ancestors.has(parent)) walk.push(parent);
    }
  }

  return nodes.filter((node) => {
    if (node.id === sourceNodeId) return false;
    if (node.nodeType === "start") return true;
    return node.nodeType === "role_step" && ancestors.has(node.id);
  });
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
    requesterRoleKey?: string | null;
    roleLabels?: Record<string, string>;
    officeNameMap?: Record<string, string>;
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
    const sodAssignees =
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
        excludedRequesterCount = 1;
        sodBlockedNodeIds.push(node.id);
        stepNote = `SoD clash: Submitter holds ${subMeta?.label || node.targetRoleKey} and cannot approve their own item.`;
      } else {
        stepNote = subMeta?.description;
      }
    } else if (
      node.nodeType === "role_step" &&
      excludedRequesterCount > 0 &&
      sodAssignees.length === 0
    ) {
      sodBlockedNodeIds.push(node.id);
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
