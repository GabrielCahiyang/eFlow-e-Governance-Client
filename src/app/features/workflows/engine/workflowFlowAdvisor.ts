import {
  getProjectSubRoleMeta,
  getWorkflowEntityCapabilities,
  isProjectSubRoleKey,
  type GraphValidationResult,
  type WorkflowEdgeRecord,
  type WorkflowNodeRecord,
  type WorkflowStaffMember,
} from "../types";
import { resolveStaffForNode } from "./graphValidator";

export type AdvisorCategory = "useless" | "weird" | "optimization";
export type AdvisorSeverity = "high" | "medium" | "low";

export type WorkflowAdvisorQuickFix =
  | { type: "remove_node"; nodeId: string; label: string }
  | { type: "switch_any_one"; nodeId: string; label: string }
  | { type: "add_return_loop"; nodeId: string; label: string }
  | { type: "rename_stage"; nodeId: string; nextLabel: string; label: string }
  | { type: "apply_default_sla"; nodeIds: string[]; hours: number; label: string }
  | { type: "add_accounting_stage"; label: string }
  | { type: "set_recommended_hook"; nodeId: string; hook: string; label: string };

export interface WorkflowAdvisorFinding {
  id: string;
  category: AdvisorCategory;
  severity: AdvisorSeverity;
  title: string;
  detail: string;
  nodeId?: string;
  quickFix?: WorkflowAdvisorQuickFix;
}

export interface WorkflowHealthReport {
  score: number;
  verdict: "clean" | "needs_cleanup" | "issues_found";
  headline: string;
  findings: WorkflowAdvisorFinding[];
  uselessCount: number;
  weirdCount: number;
  optimizationCount: number;
}

const NON_FINANCIAL_ENTITY_TYPES = new Set([
  "task_submission",
  "subtask_submission",
  "project_opening",
  "project_closeout",
]);

const WORK_REVIEW_ENTITY_TYPES = new Set(["task_submission", "subtask_submission"]);

const RECOMMENDED_HOOK_BY_ENTITY: Record<string, { hook: string; label: string }> = {
  petty_cash_request: {
    hook: "release_cash_and_post_ledger",
    label: "Prepare cash release & ledger",
  },
  office_petty_cash: {
    hook: "release_cash_and_post_ledger",
    label: "Prepare cash release & ledger",
  },
  project_funding: {
    hook: "certify_project_funding",
    label: "Certify & commit project funding",
  },
  project_opening: {
    hook: "approve_project_opening",
    label: "Open & activate project",
  },
  task_submission: {
    hook: "complete_work_item",
    label: "Mark task completed",
  },
  subtask_submission: {
    hook: "approve_subtask_output",
    label: "Mark subtask verified",
  },
  project_closeout: {
    hook: "archive_and_seal_project",
    label: "Ready project for archive & seal",
  },
};

function roleAuthorityRank(roleKey: string | null | undefined): number | null {
  switch (roleKey) {
    case "subtask_lead":
      return 1;
    case "task_lead":
      return 2;
    case "nearest_lead":
      return 2;
    case "project_lead":
      return 3;
    case "head":
      return 5;
    default:
      return null;
  }
}

function getRoleDisplayName(
  roleKey: string | null | undefined,
  roleLabels: Record<string, string>,
): string {
  if (!roleKey) return "Unassigned";
  const sub = getProjectSubRoleMeta(roleKey);
  if (sub) return sub.label;
  return roleLabels[roleKey] || roleKey;
}

/**
 * Real-time Flow Critic & Optimization Advisor.
 * Inspects the active workflow graph and calls out useless blocks, weird approval order,
 * weak financial controls, missing revision loops, and practical LEDIPO optimizations.
 */
export function analyzeWorkflowHealth(input: {
  nodes: readonly WorkflowNodeRecord[];
  edges: readonly WorkflowEdgeRecord[];
  staff: readonly WorkflowStaffMember[];
  entityType?: string | null;
  roleLabels?: Record<string, string>;
  validation?: GraphValidationResult;
}): WorkflowHealthReport {
  const { nodes, edges, staff, entityType = "", roleLabels = {}, validation } = input;
  const findings: WorkflowAdvisorFinding[] = [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const forwardEdges = edges.filter((e) => e.edgeType !== "return_for_revision");
  const returnEdges = edges.filter((e) => e.edgeType === "return_for_revision");
  const roleSteps = nodes.filter((n) => n.nodeType === "role_step");

  // 1. Useless duplicate consecutive role stages (e.g., Head -> Head)
  const seenConsecutivePair = new Set<string>();
  for (const edge of forwardEdges) {
    if (edge.edgeType === "reject") continue;
    const src = nodeById.get(edge.sourceNodeId);
    const tgt = nodeById.get(edge.targetNodeId);
    if (
      src &&
      tgt &&
      src.nodeType === "role_step" &&
      tgt.nodeType === "role_step" &&
      src.targetRoleKey &&
      src.targetRoleKey === tgt.targetRoleKey
    ) {
      const pairKey = `${src.id}->${tgt.id}`;
      if (seenConsecutivePair.has(pairKey)) continue;
      seenConsecutivePair.add(pairKey);
      const roleName = getRoleDisplayName(src.targetRoleKey, roleLabels);
      findings.push({
        id: `dup-role-${tgt.id}`,
        category: "useless",
        severity: "high",
        title: `Useless duplicate stage: "${tgt.label}"`,
        detail: `Both "${src.label}" and "${tgt.label}" ask the exact same role (${roleName}) back-to-back. Remove "${tgt.label}" or assign a different approver.`,
        nodeId: tgt.id,
        quickFix: {
          type: "remove_node",
          nodeId: tgt.id,
          label: `Remove "${tgt.label}"`,
        },
      });
    }
  }

  // 2. Useless Amount Check on non-financial flows (Task/Subtask/Project Opening/Closeout)
  if (entityType && NON_FINANCIAL_ENTITY_TYPES.has(entityType)) {
    for (const gw of nodes.filter((n) => n.nodeType === "condition_gateway")) {
      findings.push({
        id: `useless-gw-${gw.id}`,
        category: "useless",
        severity: "high",
        title: `Useless Amount Check: "${gw.label}"`,
        detail: `This flow does not carry a ₱ request amount, so "${gw.label}" will always fall through to the default branch. Remove it and route directly between approval stages.`,
        nodeId: gw.id,
        quickFix: {
          type: "remove_node",
          nodeId: gw.id,
          label: "Remove Amount Check",
        },
      });
    }
  }

  // 3. Useless duplicate Final Approval blocks — keep strictly one
  const approvedTerminals = nodes.filter((n) => n.nodeType === "terminal_approved");
  if (approvedTerminals.length > 1) {
    for (const extra of approvedTerminals.slice(1)) {
      findings.push({
        id: `dup-term-${extra.id}`,
        category: "useless",
        severity: "high",
        title: `Duplicate Final Approval block: "${extra.label}"`,
        detail: `A flow must have only ONE Final Approval endpoint. Remove "${extra.label}" and route every approval path to "${approvedTerminals[0].label}".`,
        nodeId: extra.id,
        quickFix: {
          type: "remove_node",
          nodeId: extra.id,
          label: `Remove "${extra.label}"`,
        },
      });
    }
  }

  // 4. Disallowed, duplicate, or unused Rejection block
  const caps = getWorkflowEntityCapabilities(entityType);
  const rejectedTerminals = nodes.filter((n) => n.nodeType === "terminal_rejected");
  for (let i = 0; i < rejectedTerminals.length; i += 1) {
    const rej = rejectedTerminals[i];
    if (!caps.allowRejection) {
      findings.push({
        id: `disallowed-reject-${rej.id}`,
        category: "useless",
        severity: "high",
        title: `Invalid Rejection block: "${rej.label}"`,
        detail: `This flow uses "Send back for revision" instead of permanent Rejection. Remove "${rej.label}".`,
        nodeId: rej.id,
        quickFix: {
          type: "remove_node",
          nodeId: rej.id,
          label: `Remove "${rej.label}"`,
        },
      });
      continue;
    }
    if (i > 0) {
      findings.push({
        id: `dup-reject-${rej.id}`,
        category: "useless",
        severity: "high",
        title: `Duplicate Rejection block: "${rej.label}"`,
        detail: `Only one Rejection endpoint is allowed. Remove "${rej.label}".`,
        nodeId: rej.id,
        quickFix: {
          type: "remove_node",
          nodeId: rej.id,
          label: `Remove "${rej.label}"`,
        },
      });
      continue;
    }
    const incomingCount = forwardEdges.filter((e) => e.targetNodeId === rej.id).length;
    if (incomingCount === 0) {
      findings.push({
        id: `dead-reject-${rej.id}`,
        category: "useless",
        severity: "medium",
        title: `Unused Rejection block: "${rej.label}"`,
        detail: `No stage routes to "${rej.label}". Connect a stage's Reject path to it, or remove the unused box.`,
        nodeId: rej.id,
        quickFix: {
          type: "remove_node",
          nodeId: rej.id,
          label: "Remove unused block",
        },
      });
    }
  }

  // 5. Weird inverted hierarchy (e.g., Office Head reviewing BEFORE Project/Task/Subtask Lead)
  for (const edge of forwardEdges) {
    if (edge.edgeType === "reject") continue;
    const src = nodeById.get(edge.sourceNodeId);
    const tgt = nodeById.get(edge.targetNodeId);
    if (!src || !tgt || src.nodeType !== "role_step" || tgt.nodeType !== "role_step") continue;
    const srcRank = roleAuthorityRank(src.targetRoleKey);
    const tgtRank = roleAuthorityRank(tgt.targetRoleKey);
    if (srcRank !== null && tgtRank !== null && srcRank > tgtRank) {
      const srcName = getRoleDisplayName(src.targetRoleKey, roleLabels);
      const tgtName = getRoleDisplayName(tgt.targetRoleKey, roleLabels);
      findings.push({
        id: `inverted-order-${src.id}-${tgt.id}`,
        category: "weird",
        severity: "high",
        title: `Weird approval order: ${srcName} before ${tgtName}`,
        detail: `"${src.label}" (${srcName}) approves before "${tgt.label}" (${tgtName}). Lower work leads should verify output first, then escalate upward to higher authority.`,
        nodeId: src.id,
      });
    }
  }

  // 6. Missing Accounting Staff separation of duties on Project Funding & Task Cash Request
  // (Office Petty Cash defaults to 1-stage Office Head Approval -> Accounting physical cash release.)
  if (entityType === "project_funding" || entityType === "petty_cash_request") {
    const hasAccounting = roleSteps.some((n) => n.targetRoleKey === "accounting_staff");
    if (!hasAccounting) {
      findings.push({
        id: "missing-accounting-sod",
        category: "weird",
        severity: "high",
        title: "Missing Accounting Staff verification",
        detail:
          entityType === "project_funding"
            ? "Project Funding requires an independent Accounting Staff verification stage for maker-checker separation of duties before funds are committed."
            : "Task Cash Requests route directly to Accounting Staff Verification by default for maker-checker financial control before cash release.",
        quickFix: {
          type: "add_accounting_stage",
          label: "Add Accounting stage",
        },
      });
    }
  }

  // 7. Work sub-role mismatch grounded strictly in entity capabilities
  if (entityType) {
    for (const step of roleSteps) {
      if (
        isProjectSubRoleKey(step.targetRoleKey) &&
        !caps.allowedSubRoles.includes(step.targetRoleKey)
      ) {
        const name = getRoleDisplayName(step.targetRoleKey, roleLabels);
        findings.push({
          id: `subrole-mismatch-${step.id}`,
          category: "weird",
          severity: "medium",
          title: `Weird approver on "${step.label}": ${name}`,
          detail: `${name} is not available on this flow type. Switch this stage to an allowed LEDIPO role or dynamic lead for this request.`,
          nodeId: step.id,
        });
      }
    }
  }

  // 7b. Approver role missing Review Queues permissions in Roles & Access
  for (const warn of validation?.warnings ?? []) {
    if (warn.code !== "approver_missing_review_permissions") continue;
    const roleName = getRoleDisplayName(warn.roleKey, roleLabels);
    findings.push({
      id: `missing-review-perms-${warn.nodeId || warn.roleKey || findings.length}`,
      category: "weird",
      severity: "high",
      title: `${roleName} lacks Review Queues access`,
      detail: warn.message,
      nodeId: warn.nodeId,
    });
  }

  // 8. Smart stage naming checks (placeholder or misleading role-specific stage names)
  for (const step of roleSteps) {
    const trimmed = step.label.trim();
    const roleName = getRoleDisplayName(step.targetRoleKey, roleLabels);
    const suggestedName = `${roleName} Review`.slice(0, 80);
    if (/^new approval stage$/i.test(trimmed) || /\(copy\)\s*$/i.test(trimmed)) {
      findings.push({
        id: `placeholder-name-${step.id}`,
        category: "optimization",
        severity: "low",
        title: `Rename placeholder stage "${step.label}"`,
        detail: `Give this stage a clear operational name so approvers and notifications identify the exact step (e.g. "${suggestedName}").`,
        nodeId: step.id,
        quickFix: step.targetRoleKey
          ? {
              type: "rename_stage",
              nodeId: step.id,
              nextLabel: suggestedName,
              label: `Rename to "${suggestedName}"`,
            }
          : undefined,
      });
    } else if (
      (step.targetRoleKey &&
        step.targetRoleKey !== "head" &&
        /\boffice\s+head\b|\bhead\s+(review|approval)\b/i.test(trimmed)) ||
      (step.targetRoleKey &&
        step.targetRoleKey !== "accounting_staff" &&
        /\baccounting\b/i.test(trimmed))
    ) {
      findings.push({
        id: `role-label-mismatch-${step.id}`,
        category: "weird",
        severity: "medium",
        title: `Stage name doesn't match role (${roleName})`,
        detail: `"${step.label}" routes to ${roleName}, which can confuse approvers and audit logs. Rename it to match the assigned role.`,
        nodeId: step.id,
        quickFix: {
          type: "rename_stage",
          nodeId: step.id,
          nextLabel: suggestedName,
          label: `Rename to "${suggestedName}"`,
        },
      });
    }
  }

  // 8b. Per-stage missing Return-for-Revision fallback when validation wasn't passed in
  if (!validation) {
    const returnSources = new Set(returnEdges.map((e) => e.sourceNodeId));
    for (const step of roleSteps) {
      if (!returnSources.has(step.id)) {
        findings.push({
          id: `missing-return-loop-${step.id}`,
          category: "weird",
          severity: "high",
          title: `"${step.label}" has no Return for Revision path`,
          detail:
            "Reviewers at this stage have no way to return work for revisions and would be forced to approve. Add a Return for Revision transition back to Submission.",
          nodeId: step.id,
          quickFix: {
            type: "add_return_loop",
            nodeId: step.id,
            label: 'Add "Request changes" path',
          },
        });
      }
    }
  }

  // 9. Pointless "All Required" quorum on single-holder sub-role or 1-officer LEDIPO role
  for (const step of roleSteps) {
    if (step.approvalPolicy !== "all_in_scope") continue;
    if (isProjectSubRoleKey(step.targetRoleKey)) {
      findings.push({
        id: `quorum-subrole-${step.id}`,
        category: "optimization",
        severity: "low",
        title: `Pointless 'All Required' on "${step.label}"`,
        detail: `${getRoleDisplayName(step.targetRoleKey, roleLabels)} resolves to a single assigned lead, so "All Required" has no effect. Switch to "Any 1 Approver".`,
        nodeId: step.id,
        quickFix: {
          type: "switch_any_one",
          nodeId: step.id,
          label: "Switch to Any 1",
        },
      });
    } else if (staff.length > 0) {
      const count = resolveStaffForNode(step, staff, null).length;
      if (count === 1) {
        findings.push({
          id: `quorum-single-${step.id}`,
          category: "optimization",
          severity: "low",
          title: `'All Required' on 1-person role ("${step.label}")`,
          detail: `LEDIPO currently has only 1 active officer in ${getRoleDisplayName(step.targetRoleKey, roleLabels)}. "Any 1 Approver" keeps the flow clear unless you plan to require unanimous sign-off from multiple officers.`,
          nodeId: step.id,
          quickFix: {
            type: "switch_any_one",
            nodeId: step.id,
            label: "Switch to Any 1",
          },
        });
      }
    }
  }

  // 10. Bloated approval chain on routine task/subtask review or > 5 days SLA
  const totalSlaHours = roleSteps.reduce(
    (sum, n) => sum + (typeof n.slaHours === "number" && n.slaHours > 0 ? n.slaHours : 0),
    0,
  );
  if (entityType && WORK_REVIEW_ENTITY_TYPES.has(entityType) && roleSteps.length >= 4) {
    findings.push({
      id: "bloated-work-chain",
      category: "optimization",
      severity: "medium",
      title: `Heavy work review chain (${roleSteps.length} stages)`,
      detail:
        "Routine task/subtask outputs rarely need 4+ consecutive sign-offs. Using Nearest Work Lead (with an optional Office Head sign-off) avoids approval bottlenecks.",
      nodeId: roleSteps[roleSteps.length - 1].id,
    });
  } else if (totalSlaHours > 120) {
    findings.push({
      id: "high-sla-chain",
      category: "optimization",
      severity: "low",
      title: `Long combined SLA (${Math.round(totalSlaHours / 24)} days total)`,
      detail: `All approval stages add up to ${totalSlaHours} hours. Consider trimming redundant stages or tightening SLA targets so LEDIPO requests finish faster.`,
    });
  }

  // 11. Missing SLA targets on approval stages
  const missingSlaNodes = roleSteps.filter((n) => n.slaHours == null);
  if (missingSlaNodes.length > 0) {
    findings.push({
      id: "missing-sla",
      category: "optimization",
      severity: "low",
      title: `${missingSlaNodes.length} ${missingSlaNodes.length === 1 ? "stage has" : "stages have"} no Target SLA`,
      detail:
        "Setting a Target SLA (e.g., 24h) lets Process Mining track turnaround time and flag overdue approvals automatically.",
      nodeId: missingSlaNodes[0].id,
      quickFix: {
        type: "apply_default_sla",
        nodeIds: missingSlaNodes.map((n) => n.id),
        hours: 24,
        label: "Set 24h SLA",
      },
    });
  }

  // 12. Missing automatic system action on Final Approval
  const recHook = entityType ? RECOMMENDED_HOOK_BY_ENTITY[entityType] : undefined;
  if (recHook && approvedTerminals.length > 0) {
    const unhooked = approvedTerminals.find((t) => !t.actionHook);
    if (unhooked) {
      findings.push({
        id: `missing-hook-${unhooked.id}`,
        category: "optimization",
        severity: "low",
        title: `Final Approval has no automatic system action`,
        detail: `"${unhooked.label}" is set to "None (mark approved only)". Hook it to "${recHook.label}" so LEDIPO doesn't have to trigger the next step manually.`,
        nodeId: unhooked.id,
        quickFix: {
          type: "set_recommended_hook",
          nodeId: unhooked.id,
          hook: recHook.hook,
          label: `Use "${recHook.label}"`,
        },
      });
    }
  }

  const uselessCount = findings.filter((f) => f.category === "useless").length;
  const weirdCount = findings.filter((f) => f.category === "weird").length;
  const optimizationCount = findings.filter((f) => f.category === "optimization").length;
  const blockingErrors = validation?.errors.length ?? 0;

  let penalty = blockingErrors * 20;
  for (const f of findings) {
    penalty += f.severity === "high" ? 16 : f.severity === "medium" ? 10 : 5;
  }
  const score = Math.max(0, Math.min(100, 100 - penalty));

  const verdict: WorkflowHealthReport["verdict"] =
    blockingErrors > 0 || uselessCount > 0 || findings.some((f) => f.severity === "high")
      ? "issues_found"
      : findings.length > 0
        ? "needs_cleanup"
        : "clean";

  const headline =
    verdict === "clean"
      ? "Clean & optimized for LEDIPO"
      : blockingErrors > 0
        ? `${blockingErrors} blocking ${blockingErrors === 1 ? "error" : "errors"} & ${findings.length} ${findings.length === 1 ? "tip" : "tips"} found`
        : uselessCount > 0
          ? `${uselessCount} useless ${uselessCount === 1 ? "block" : "blocks"} found`
          : `${findings.length} ${findings.length === 1 ? "improvement" : "improvements"} suggested`;

  return {
    score,
    verdict,
    headline,
    findings,
    uselessCount,
    weirdCount,
    optimizationCount,
  };
}
