import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Copy,
  GitBranch,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  UserCheck,
  XCircle,
} from "lucide-react";
import { Button } from "../../../components/ui/button";
import { formatPeso } from "../../../shared/currency";
import {
  formatScopeLabel,
  formatSlaCompact,
  getTopologicalFlowOrder,
  resolveStaffForNode,
} from "../engine/graphValidator";
import type {
  GraphValidationIssue,
  WorkflowApprovalPolicy,
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowNodeType,
  WorkflowOfficeOption,
  WorkflowScopeResolution,
  WorkflowStaffMember,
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
  offices: readonly WorkflowOfficeOption[];
  officeNameMap: Record<string, string>;
  assignableRoles: ReadonlyArray<{ key: string; label: string }>;
  roleLabelMap: Record<string, string>;
  isDraft: boolean;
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
 * Lets office workers inspect & update roles, office scopes, quorum policies, and next stages inline.
 */
export function WorkflowTableView({
  nodes,
  edges,
  staff,
  offices,
  officeNameMap,
  assignableRoles,
  roleLabelMap,
  isDraft,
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

  const orderedNodes = useMemo(
    () => getTopologicalFlowOrder(nodes, edges),
    [nodes, edges],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return orderedNodes;
    return orderedNodes.filter((node) => {
      const roleName = node.targetRoleKey ? roleLabelMap[node.targetRoleKey] || node.targetRoleKey : "";
      const scopeName = formatScopeLabel(node, officeNameMap);
      return (
        node.label.toLowerCase().includes(q) ||
        roleName.toLowerCase().includes(q) ||
        scopeName.toLowerCase().includes(q)
      );
    });
  }, [orderedNodes, query, roleLabelMap, officeNameMap]);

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
            placeholder="Filter stages, roles, or offices…"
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
              <th>Approver Role &amp; Eligible</th>
              <th>Scope &amp; Policy</th>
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
                const eligibleStaff =
                  node.nodeType === "role_step"
                    ? resolveStaffForNode(node, staff, null).map((p) => ({
                        id: p.id,
                        fullName: p.fullName,
                        orgId: p.orgId,
                        orgName: p.orgId ? officeNameMap[p.orgId] || null : null,
                      }))
                    : [];
                const roleLabel = node.targetRoleKey
                  ? roleLabelMap[node.targetRoleKey] || node.targetRoleKey
                  : "Unassigned";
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
                              onChange={(e) =>
                                onUpdateNode(node.id, { targetRoleKey: e.target.value || null })
                              }
                            >
                              <option value="">Select role…</option>
                              {assignableRoles.map((r) => (
                                <option key={r.key} value={r.key}>
                                  {r.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="eflow-wf-pill eflow-wf-pill--info">{roleLabel}</span>
                          )}
                          <EligibleApproversPopover
                            roleLabel={roleLabel}
                            assignees={eligibleStaff}
                            approvalPolicy={node.approvalPolicy}
                          />
                        </div>
                      ) : node.nodeType === "condition_gateway" ? (
                        <span className="eflow-wf-pill eflow-wf-pill--warning tabular-nums">
                          {node.configJson?.op === "lt" ? "Amount < " : "Amount ≥ "}
                          {formatPeso(Number(node.configJson?.value) || 0)}
                        </span>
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
                        <div className="flex flex-col gap-1.5">
                          {isDraft ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <select
                                aria-label={`Approver scope for ${node.label}`}
                                className="eflow-wf-table-select"
                                value={
                                  node.scopeResolution === "specific_office" ||
                                  node.scopeResolution === "any_office_global"
                                    ? node.scopeResolution
                                    : "same_office_as_requester"
                                }
                                onChange={(e) => {
                                  const nextScope = e.target.value as WorkflowScopeResolution;
                                  onUpdateNode(node.id, {
                                    scopeResolution: nextScope,
                                    specificOfficeId:
                                      nextScope === "specific_office"
                                        ? node.specificOfficeId || offices[0]?.id || null
                                        : null,
                                  });
                                }}
                              >
                                <option value="same_office_as_requester">Requester's Office</option>
                                <option value="specific_office">Specific Office</option>
                                <option value="any_office_global">All Offices</option>
                              </select>

                              {node.scopeResolution === "specific_office" && (
                                <select
                                  aria-label={`Specific office for ${node.label}`}
                                  className="eflow-wf-table-select"
                                  value={node.specificOfficeId || ""}
                                  onChange={(e) =>
                                    onUpdateNode(node.id, {
                                      specificOfficeId: e.target.value || null,
                                    })
                                  }
                                >
                                  <option value="">Select office…</option>
                                  {offices.map((o) => (
                                    <option key={o.id} value={o.id}>
                                      {o.name}
                                    </option>
                                  ))}
                                </select>
                              )}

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
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="eflow-wf-pill eflow-wf-pill--neutral">
                                {formatScopeLabel(node, officeNameMap)}
                              </span>
                              <span className="eflow-wf-pill eflow-wf-pill--info">
                                {node.approvalPolicy === "all_in_scope" ? "All required" : "Any 1"}
                              </span>
                            </div>
                          )}
                        </div>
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
                        {isDraft && node.nodeType !== "start" && (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`Duplicate ${node.label}`}
                              title="Duplicate stage"
                              onClick={() => onDuplicateNode(node.id)}
                            >
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`Delete ${node.label}`}
                              title="Delete stage"
                              className="text-[var(--eflow-negative-text)] hover:bg-[var(--eflow-negative-bg)]"
                              onClick={() => onDeleteNode(node.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </>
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
