import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Copy,
  GitBranch,
  Lock,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UserCheck,
  XCircle,
} from "lucide-react";
import { Button } from "../../../components/ui/button";
import { formatPeso } from "../../../shared/currency";
import {
  formatConditionOpSymbol,
  formatSlaCompact,
  getTopologicalFlowOrder,
  resolveNodeAutoEscalationTarget,
  resolveStaffForNode,
} from "../engine/graphValidator";
import {
  WORKFLOW_PROJECT_SUBROLES,
  getNodeSodEscalation,
  getProjectSubRoleMeta,
  getWorkflowEntityCapabilities,
  isProjectSubRoleKey,
  type GraphValidationIssue,
  type WorkflowApprovalPolicy,
  type WorkflowEdgeRecord,
  type WorkflowNodeRecord,
  type WorkflowNodeType,
  type WorkflowStaffMember,
} from "../types";
import { EligibleApproversPopover } from "./EligibleApproversPopover";

function stageTypeLabel(nodeType: WorkflowNodeType): {
  label: string;
  Icon: typeof Play;
  tone: string;
} {
  switch (nodeType) {
    case "start":
      return { label: "Submission", Icon: Play, tone: "eflow-wf-pill--info" };
    case "condition_gateway":
      return { label: "Amount Check", Icon: GitBranch, tone: "eflow-wf-pill--warning" };
    case "terminal_approved":
      return { label: "Final Approval", Icon: CheckCircle2, tone: "eflow-wf-pill--positive" };
    case "terminal_rejected":
      return { label: "Rejection", Icon: XCircle, tone: "eflow-wf-pill--negative" };
    default:
      return { label: "Approval Stage", Icon: UserCheck, tone: "eflow-wf-pill--neutral" };
  }
}

export interface WorkflowTableViewProps {
  nodes: readonly WorkflowNodeRecord[];
  edges: readonly WorkflowEdgeRecord[];
  staff: readonly WorkflowStaffMember[];
  entityType?: string;
  assignableRoles: ReadonlyArray<{ key: string; label: string }>;
  roleLabelMap: Record<string, string>;
  isDraft: boolean;
  monetaryLocked?: boolean;
  monetaryLockTooltip?: string;
  selectedNodeId: string | null;
  errorsByNodeId: Map<string, GraphValidationIssue[]>;
  warningsByNodeId: Map<string, GraphValidationIssue[]>;
  onSelectNode: (nodeId: string) => void;
  onUpdateNode: (nodeId: string, patch: Partial<WorkflowNodeRecord>) => void;
  onSetPrimaryForwardTarget: (sourceNodeId: string, targetNodeId: string) => void;
  onInsertAfterNode: (sourceNodeId: string, nodeType: WorkflowNodeType) => void;
  onDuplicateNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
}

/**
 * Production-grade topological Step Table view synced live with the visual Flow Canvas.
 * LEDIPO-native: supports Project & Work Sub-Roles alongside LEDIPO Office Roles.
 */
export function WorkflowTableView({
  nodes,
  edges,
  staff,
  entityType,
  assignableRoles,
  roleLabelMap,
  isDraft,
  monetaryLocked = false,
  monetaryLockTooltip,
  selectedNodeId,
  errorsByNodeId,
  warningsByNodeId,
  onSelectNode,
  onUpdateNode,
  onSetPrimaryForwardTarget,
  onInsertAfterNode,
  onDuplicateNode,
  onDeleteNode,
}: WorkflowTableViewProps) {
  const [query, setQuery] = useState("");
  const capabilities = useMemo(
    () => getWorkflowEntityCapabilities(entityType),
    [entityType],
  );
  const allowedSubRoles = useMemo(
    () =>
      WORKFLOW_PROJECT_SUBROLES.filter((sr) => capabilities.allowedSubRoles.includes(sr.key)),
    [capabilities.allowedSubRoles],
  );
  const approvedTerminalCount = useMemo(
    () => nodes.filter((n) => n.nodeType === "terminal_approved").length,
    [nodes],
  );

  const orderedNodes = useMemo(
    () => getTopologicalFlowOrder(nodes, edges),
    [nodes, edges],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return orderedNodes;
    return orderedNodes.filter((node) => {
      const subMeta = getProjectSubRoleMeta(node.targetRoleKey);
      const roleName =
        subMeta?.label ||
        (node.targetRoleKey ? roleLabelMap[node.targetRoleKey] || node.targetRoleKey : "");
      return (
        node.label.toLowerCase().includes(q) ||
        roleName.toLowerCase().includes(q)
      );
    });
  }, [orderedNodes, query, roleLabelMap]);

  return (
    <div className="eflow-wf-table-card" aria-label="Approval flow stage table">
      <div className="eflow-wf-table-bar">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--eflow-text)]">
            Stage Matrix
          </span>
          <span className="eflow-wf-pill eflow-wf-pill--neutral tabular-nums">
            {filteredNodes.length} {filteredNodes.length === 1 ? "stage" : "stages"}
          </span>
        </div>

        <div className="eflow-wf-table-search">
          <Search className="h-3.5 w-3.5" aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter workflow stages"
            placeholder="Filter stages or approvers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="eflow-wf-table-wrap">
        <table className="eflow-wf-table">
          <thead>
            <tr>
              <th style={{ width: 42 }}>#</th>
              <th>Stage</th>
              <th>Approver Role / Sub-Role</th>
              <th>Approval Policy</th>
              <th>SLA</th>
              <th>Transitions</th>
              <th style={{ textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filteredNodes.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-6 text-center text-[var(--eflow-text-muted)]">
                  No matching stages.
                </td>
              </tr>
            ) : (
              filteredNodes.map((node, index) => {
                const meta = stageTypeLabel(node.nodeType);
                const TypeIcon = meta.Icon;
                const nodeErrors = errorsByNodeId.get(node.id) ?? [];
                const nodeWarnings = warningsByNodeId.get(node.id) ?? [];
                const isSelected = node.id === selectedNodeId;
                const forwardEdges = edges.filter(
                  (e) =>
                    e.sourceNodeId === node.id &&
                    e.edgeType !== "return_for_revision" &&
                    e.edgeType !== "reject",
                );
                const returnEdges = edges.filter(
                  (e) => e.sourceNodeId === node.id && e.edgeType === "return_for_revision",
                );
                const rejectEdges = edges.filter(
                  (e) => e.sourceNodeId === node.id && e.edgeType === "reject",
                );
                const primaryForward = forwardEdges[0] || null;
                const isSubRole =
                  node.nodeType === "role_step" && isProjectSubRoleKey(node.targetRoleKey);
                const subMeta = isSubRole ? getProjectSubRoleMeta(node.targetRoleKey) : null;
                const eligibleStaff =
                  node.nodeType === "role_step" && !isSubRole
                    ? resolveStaffForNode(node, staff, null).map((p) => ({
                        id: p.id,
                        fullName: p.fullName,
                        orgId: p.orgId,
                        orgName: "LEDIPO",
                      }))
                    : [];
                const roleLabel =
                  subMeta?.label ||
                  (node.targetRoleKey
                    ? roleLabelMap[node.targetRoleKey] || node.targetRoleKey
                    : "Unassigned");
                const slaCompact = formatSlaCompact(node.slaHours);
                const forwardTargets = nodes.filter(
                  (candidate) => candidate.id !== node.id && candidate.nodeType !== "start",
                );

                return (
                  <tr
                    key={node.id}
                    className={`${isSelected ? "is-selected" : ""} ${
                      nodeErrors.length > 0 ? "is-error" : ""
                    }`}
                    onClick={() => onSelectNode(node.id)}
                  >
                    <td className="tabular-nums font-semibold text-[var(--eflow-text-muted)]">
                      {index + 1}
                    </td>

                    <td>
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5">
                          <span className={`eflow-wf-pill ${meta.tone}`}>
                            <TypeIcon className="h-3 w-3" aria-hidden="true" />
                            {meta.label}
                          </span>
                          {nodeErrors.length > 0 && (
                            <span
                              className="eflow-wf-pill eflow-wf-pill--negative"
                              title={nodeErrors.map((e) => e.message).join(" • ")}
                            >
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                              {nodeErrors.length}
                            </span>
                          )}
                          {nodeErrors.length === 0 && nodeWarnings.length > 0 && (
                            <span
                              className="eflow-wf-pill eflow-wf-pill--warning"
                              title={nodeWarnings.map((w) => w.message).join(" • ")}
                            >
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                            </span>
                          )}
                        </div>
                        <strong className="text-[13px] font-semibold text-[var(--eflow-text)]">
                          {node.label}
                        </strong>
                      </div>
                    </td>

                    <td onClick={(e) => e.stopPropagation()}>
                      {node.nodeType === "role_step" ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isDraft ? (
                            <select
                              aria-label={`Approver role for ${node.label}`}
                              className="eflow-wf-table-select"
                              value={node.targetRoleKey || ""}
                              onChange={(e) => {
                                const nextRole = e.target.value || null;
                                onUpdateNode(node.id, {
                                  targetRoleKey: nextRole,
                                  scopeResolution: "same_office_as_requester",
                                  specificOfficeId: null,
                                  ...(isProjectSubRoleKey(nextRole)
                                    ? { approvalPolicy: "any_one" as WorkflowApprovalPolicy }
                                    : {}),
                                });
                              }}
                            >
                              <option value="">Select approver…</option>
                              {allowedSubRoles.length > 0 && (
                                <optgroup label="Project & Work Sub-Roles (Dynamic)">
                                  {allowedSubRoles.map((sr) => (
                                    <option key={sr.key} value={sr.key}>
                                      {sr.label} ({sr.shortBadge})
                                    </option>
                                  ))}
                                </optgroup>
                              )}
                              {isSubRole &&
                                node.targetRoleKey &&
                                !capabilities.allowedSubRoles.includes(node.targetRoleKey as never) && (
                                  <option value={node.targetRoleKey}>
                                    {roleLabel} (Not valid on this flow)
                                  </option>
                                )}
                              <optgroup label="LEDIPO Office Roles">
                                {assignableRoles.map((r) => (
                                  <option key={r.key} value={r.key}>
                                    {r.label}
                                  </option>
                                ))}
                              </optgroup>
                            </select>
                          ) : (
                            <span className="eflow-wf-pill eflow-wf-pill--info">{roleLabel}</span>
                          )}
                          {isSubRole ? (
                            <span
                              className="eflow-wf-pill eflow-wf-pill--neutral"
                              title={subMeta?.description}
                            >
                              <Sparkles className="h-3 w-3" aria-hidden="true" />
                              {subMeta?.shortBadge || "Dynamic"}
                            </span>
                          ) : (
                            <>
                              <EligibleApproversPopover
                                roleLabel={roleLabel}
                                assignees={eligibleStaff}
                                approvalPolicy={node.approvalPolicy}
                              />
                              {(() => {
                                const esc = getNodeSodEscalation(node);
                                if (esc.mode === "none") return null;
                                const autoTarget =
                                  esc.mode === "auto"
                                    ? resolveNodeAutoEscalationTarget(node, nodes, edges, entityType)
                                    : null;
                                const escLabel =
                                  esc.mode === "auto"
                                    ? autoTarget?.shortBadge || "Auto → Office Head"
                                    : esc.roleKey
                                      ? `Manual → ${getProjectSubRoleMeta(esc.roleKey)?.label || roleLabelMap[esc.roleKey] || esc.roleKey}`
                                      : "Manual (pick role)";
                                return (
                                  <span
                                    className="eflow-wf-pill eflow-wf-pill--info"
                                    title={
                                      autoTarget
                                        ? `Self-submission escalation: ${autoTarget.explanation}`
                                        : "Self-submission escalation (Separation of Duties)"
                                    }
                                  >
                                    ↗ {escLabel}
                                  </span>
                                );
                              })()}
                            </>
                          )}
                        </div>
                      ) : node.nodeType === "condition_gateway" ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(() => {
                            const rawAmt = Number(node.configJson?.value);
                            const hasAmt = Number.isFinite(rawAmt) && rawAmt > 0;
                            return (
                              <span
                                className={`eflow-wf-pill tabular-nums ${
                                  hasAmt ? "eflow-wf-pill--warning" : "eflow-wf-pill--negative"
                                }`}
                              >
                                {hasAmt
                                  ? `Amount ${formatConditionOpSymbol(node.configJson?.op)} ${formatPeso(rawAmt)}`
                                  : "Set ₱ threshold"}
                              </span>
                            );
                          })()}
                          {monetaryLocked && (
                            <span
                              className="eflow-wf-pill eflow-wf-pill--neutral"
                              title={
                                monetaryLockTooltip ||
                                "Office Budget is locked — ₱ threshold is read-only"
                              }
                            >
                              <Lock className="h-3 w-3" aria-hidden="true" />
                              Locked
                            </span>
                          )}
                        </div>
                      ) : node.nodeType === "start" ? (
                        <span className="text-[var(--eflow-text-muted)]">Request Submitter</span>
                      ) : (
                        <span className="text-[var(--eflow-text-muted)]">
                          {node.actionHook ? node.actionHook.replace(/_/g, " ") : "Terminal state"}
                        </span>
                      )}
                    </td>

                    <td onClick={(e) => e.stopPropagation()}>
                      {node.nodeType === "role_step" ? (
                        isSubRole ? (
                          <span className="eflow-wf-pill eflow-wf-pill--neutral">
                            Assigned lead
                          </span>
                        ) : isDraft ? (
                          <select
                            aria-label={`Approval policy for ${node.label}`}
                            className="eflow-wf-table-select"
                            value={node.approvalPolicy}
                            onChange={(e) =>
                              onUpdateNode(node.id, {
                                approvalPolicy: e.target.value as WorkflowApprovalPolicy,
                              })
                            }
                          >
                            <option value="any_one">Any 1 approver</option>
                            <option value="all_in_scope">All required</option>
                          </select>
                        ) : (
                          <span className="eflow-wf-pill eflow-wf-pill--info">
                            {node.approvalPolicy === "all_in_scope" ? "All required" : "Any 1"}
                          </span>
                        )
                      ) : (
                        <span className="text-[var(--eflow-text-muted)]">—</span>
                      )}
                    </td>

                    <td className="tabular-nums whitespace-nowrap">
                      {slaCompact ? (
                        <span className="eflow-wf-pill eflow-wf-pill--info">
                          <Clock3 className="h-3 w-3" aria-hidden="true" />
                          {slaCompact}
                        </span>
                      ) : (
                        <span className="text-[var(--eflow-text-muted)]">—</span>
                      )}
                    </td>

                    <td onClick={(e) => e.stopPropagation()}>
                      {node.nodeType === "terminal_approved" ||
                      node.nodeType === "terminal_rejected" ? (
                        <span className="text-[var(--eflow-text-muted)]">Ends flow</span>
                      ) : node.nodeType === "condition_gateway" ? (
                        <div className="flex flex-col gap-1 text-[11.5px]">
                          {forwardEdges.map((edge) => (
                            <span key={edge.id} className="inline-flex items-center gap-1">
                              <span
                                className={`eflow-wf-pill ${
                                  edge.edgeType === "default"
                                    ? "eflow-wf-pill--neutral"
                                    : "eflow-wf-pill--warning"
                                }`}
                              >
                                {edge.label || (edge.edgeType === "default" ? "Otherwise" : "Match")}
                              </span>
                              <span>→</span>
                              <strong className="font-medium text-[var(--eflow-text)]">
                                {nodeById.get(edge.targetNodeId)?.label || "Stage"}
                              </strong>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <div className="flex flex-col gap-1">
                          {isDraft && forwardEdges.length <= 1 ? (
                            <select
                              aria-label={`Next stage after ${node.label}`}
                              className="eflow-wf-table-select"
                              value={primaryForward?.targetNodeId || ""}
                              onChange={(e) => {
                                if (e.target.value) {
                                  onSetPrimaryForwardTarget(node.id, e.target.value);
                                }
                              }}
                            >
                              <option value="">Select next stage…</option>
                              {forwardTargets.map((target) => (
                                <option key={target.id} value={target.id}>
                                  → {target.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1">
                              {forwardEdges.map((edge) => (
                                <span key={edge.id} className="eflow-wf-pill eflow-wf-pill--neutral">
                                  → {nodeById.get(edge.targetNodeId)?.label || "Stage"}
                                </span>
                              ))}
                            </div>
                          )}

                          {(returnEdges.length > 0 || rejectEdges.length > 0) && (
                            <div className="flex flex-wrap gap-1">
                              {returnEdges.map((e) => (
                                <span key={e.id} className="eflow-wf-pill eflow-wf-pill--warning">
                                  Return → {nodeById.get(e.targetNodeId)?.label || "Submission"}
                                </span>
                              ))}
                              {rejectEdges.map((e) => (
                                <span key={e.id} className="eflow-wf-pill eflow-wf-pill--negative">
                                  Reject → {nodeById.get(e.targetNodeId)?.label || "Rejected"}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </td>

                    <td style={{ textAlign: "right" }} onClick={(e) => e.stopPropagation()}>
                      <div className="inline-flex items-center justify-end gap-1">
                        {isDraft &&
                          node.nodeType !== "terminal_approved" &&
                          node.nodeType !== "terminal_rejected" && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              title="Insert approval stage right after this stage"
                              onClick={() => onInsertAfterNode(node.id, "role_step")}
                            >
                              <Plus className="h-3 w-3" aria-hidden="true" />
                              Insert
                            </Button>
                          )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Inspect ${node.label}`}
                          title="Open Inspector"
                          onClick={() => onSelectNode(node.id)}
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                        {isDraft &&
                          (node.nodeType === "role_step" ||
                            node.nodeType === "condition_gateway") && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              disabled={monetaryLocked && node.nodeType === "condition_gateway"}
                              aria-label={`Duplicate ${node.label}`}
                              title={
                                monetaryLocked && node.nodeType === "condition_gateway"
                                  ? monetaryLockTooltip ||
                                    "Unlock Office Budget to duplicate Amount Check"
                                  : "Duplicate stage"
                              }
                              onClick={() => onDuplicateNode(node.id)}
                            >
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          )}
                        {isDraft &&
                          node.nodeType !== "start" &&
                          !(
                            node.nodeType === "terminal_approved" &&
                            approvedTerminalCount <= 1
                          ) && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              disabled={monetaryLocked && node.nodeType === "condition_gateway"}
                              aria-label={`Delete ${node.label}`}
                              title={
                                monetaryLocked && node.nodeType === "condition_gateway"
                                  ? monetaryLockTooltip ||
                                    "Unlock Office Budget to delete Amount Check"
                                  : "Delete stage"
                              }
                              className="text-[var(--eflow-negative-text)] hover:bg-[var(--eflow-negative-bg)]"
                              onClick={() => onDeleteNode(node.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
