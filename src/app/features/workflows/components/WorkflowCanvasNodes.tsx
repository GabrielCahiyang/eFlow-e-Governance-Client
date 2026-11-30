import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Copy,
  GitBranch,
  Play,
  Plus,
  Trash2,
  UserCheck,
  Users,
  XCircle,
} from "lucide-react";
import { formatPeso } from "../../../shared/currency";
import type {
  WorkflowApprovalPolicy,
  WorkflowJoinPolicy,
  WorkflowLayoutDirection,
  WorkflowNodeType,
} from "../types";

export interface WorkflowCanvasNodeData extends Record<string, unknown> {
  label: string;
  nodeType: WorkflowNodeType;
  roleLabel?: string;
  staffCount?: number;
  scopeLabel?: string;
  showScopeBadge?: boolean;
  approvalPolicy?: WorkflowApprovalPolicy;
  slaLabel?: string | null;
  joinPolicy?: WorkflowJoinPolicy;
  incomingCount?: number;
  thresholdAmount?: number | null;
  thresholdOp?: string;
  actionHookLabel?: string;
  direction: WorkflowLayoutDirection;
  editable: boolean;
  simState?: "none" | "hit" | "dim";
  simOrder?: number | null;
  runtimeState?: "none" | "done" | "active" | "rejected";
  hasError?: boolean;
  hasWarning?: boolean;
  issueTooltip?: string;
  onQuickAddAfter?: (nodeId: string) => void;
  onDuplicateNode?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
}

function getKindMeta(nodeType: WorkflowNodeType) {
  switch (nodeType) {
    case "start":
      return { label: "Submission", Icon: Play, toneClass: "eflow-wf-node--start" };
    case "condition_gateway":
      return { label: "Amount Check", Icon: GitBranch, toneClass: "eflow-wf-node--condition" };
    case "terminal_approved":
      return { label: "Final Approval", Icon: CheckCircle2, toneClass: "eflow-wf-node--approved" };
    case "terminal_rejected":
      return { label: "Rejection", Icon: XCircle, toneClass: "eflow-wf-node--rejected" };
    default:
      return { label: "Approval", Icon: UserCheck, toneClass: "" };
  }
}

export function WorkflowStepNode({
  id,
  data,
  selected,
}: NodeProps<Node<WorkflowCanvasNodeData>>) {
  const { label: kindLabel, Icon, toneClass } = getKindMeta(data.nodeType);
  const isLR = data.direction === "LR";
  const targetPos = isLR ? Position.Left : Position.Top;
  const sourcePos = isLR ? Position.Right : Position.Bottom;
  const isTerminal =
    data.nodeType === "terminal_approved" || data.nodeType === "terminal_rejected";
  const isUnstaffed =
    data.nodeType === "role_step" &&
    typeof data.staffCount === "number" &&
    data.staffCount === 0;

  const classes = [
    "eflow-wf-node",
    toneClass,
    selected ? "eflow-wf-node--selected" : "",
    data.editable ? "eflow-wf-node--editable" : "eflow-wf-node--readonly",
    data.hasError ? "eflow-wf-node--error" : data.hasWarning ? "eflow-wf-node--warning" : "",
    data.simState === "hit" ? "eflow-wf-node--sim-hit" : "",
    data.simState === "dim" ? "eflow-wf-node--sim-dim" : "",
    data.runtimeState === "active" ? "eflow-wf-node--active-token" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes} title={data.issueTooltip || undefined}>
      {data.nodeType !== "start" ? (
        <Handle
          type="target"
          position={targetPos}
          className={`eflow-wf-handle ${data.editable ? "" : "eflow-wf-handle--hidden"}`}
        />
      ) : (
        <Handle
          type="target"
          position={isLR ? Position.Top : Position.Left}
          className={`eflow-wf-handle ${data.editable ? "" : "eflow-wf-handle--hidden"}`}
        />
      )}

      {/* Subtle hover quick-actions in Draft mode */}
      {data.editable && data.nodeType !== "start" && (
        <div className="eflow-wf-node__quickbar nodrag nopan">
          <button
            type="button"
            className="eflow-wf-node__quickbtn"
            title="Duplicate stage"
            aria-label={`Duplicate ${data.label}`}
            onClick={(e) => {
              e.stopPropagation();
              data.onDuplicateNode?.(id);
            }}
          >
            <Copy className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="eflow-wf-node__quickbtn eflow-wf-node__quickbtn--danger"
            title="Delete stage"
            aria-label={`Delete ${data.label}`}
            onClick={(e) => {
              e.stopPropagation();
              data.onDeleteNode?.(id);
            }}
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="eflow-wf-node__head">
        <span className="eflow-wf-node__kind">
          {typeof data.simOrder === "number" && data.simOrder > 0 && (
            <span className="eflow-wf-sim-badge">{data.simOrder}</span>
          )}
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          {kindLabel}
        </span>

        <div className="flex items-center gap-1">
          {data.slaLabel && data.runtimeState === "none" && (
            <span className="eflow-wf-pill eflow-wf-pill--info tabular-nums" title="Target SLA">
              <Clock3 className="h-2.5 w-2.5" aria-hidden="true" />
              {data.slaLabel}
            </span>
          )}
          {data.hasError && data.runtimeState === "none" && (
            <span
              className="eflow-wf-pill eflow-wf-pill--negative"
              title={data.issueTooltip || "Validation error"}
            >
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              Fix
            </span>
          )}
          {data.runtimeState === "done" && (
            <span className="eflow-wf-pill eflow-wf-pill--positive">Done</span>
          )}
          {data.runtimeState === "active" && (
            <span className="eflow-wf-pill eflow-wf-pill--info">Current</span>
          )}
          {data.runtimeState === "rejected" && (
            <span className="eflow-wf-pill eflow-wf-pill--negative">Rejected</span>
          )}
        </div>
      </div>

      <div className="eflow-wf-node__title" title={data.label}>
        {data.label}
      </div>

      <div className="eflow-wf-node__meta">
        {data.nodeType === "role_step" && (
          <>
            <span className="eflow-wf-pill eflow-wf-pill--info max-w-[116px] truncate">
              {data.roleLabel || "Select role"}
            </span>
            {typeof data.staffCount === "number" && (
              <span
                className={`eflow-wf-pill tabular-nums ${
                  isUnstaffed ? "eflow-wf-pill--warning" : "eflow-wf-pill--neutral"
                }`}
                title={
                  isUnstaffed
                    ? "No active staff assigned in this scope"
                    : `${data.staffCount} eligible officers`
                }
              >
                {isUnstaffed ? (
                  <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                ) : (
                  <Users className="h-2.5 w-2.5" aria-hidden="true" />
                )}
                {data.staffCount} eligible
              </span>
            )}
            {data.showScopeBadge && data.scopeLabel && (
              <span className="eflow-wf-pill eflow-wf-pill--neutral max-w-[130px] truncate">
                {data.scopeLabel}
              </span>
            )}
            {data.approvalPolicy === "all_in_scope" && (
              <span className="eflow-wf-pill eflow-wf-pill--warning">All req.</span>
            )}
            {(data.incomingCount ?? 0) > 1 && data.joinPolicy === "all_incoming" && (
              <span className="eflow-wf-pill eflow-wf-pill--info">Wait all</span>
            )}
          </>
        )}

        {data.nodeType === "condition_gateway" && typeof data.thresholdAmount === "number" && (
          <span className="eflow-wf-pill eflow-wf-pill--warning tabular-nums">
            {data.thresholdOp === "lt" ? "Amount < " : "Amount ≥ "}
            {formatPeso(data.thresholdAmount)}
          </span>
        )}

        {data.nodeType === "terminal_approved" && data.actionHookLabel && (
          <span className="eflow-wf-pill eflow-wf-pill--positive max-w-full truncate">
            {data.actionHookLabel}
          </span>
        )}

        {data.nodeType === "start" && <span>Request Submitted</span>}
      </div>

      {!isTerminal && (
        <>
          <Handle
            type="source"
            position={sourcePos}
            className={`eflow-wf-handle ${data.editable ? "" : "eflow-wf-handle--hidden"}`}
          />
          {data.editable && data.onQuickAddAfter && (
            <button
              type="button"
              className={`eflow-wf-node__addbtn nodrag nopan ${
                isLR ? "eflow-wf-node__addbtn--lr" : "eflow-wf-node__addbtn--tb"
              }`}
              title="Add next approval stage"
              aria-label={`Add stage after ${data.label}`}
              onClick={(e) => {
                e.stopPropagation();
                data.onQuickAddAfter?.(id);
              }}
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </>
      )}
    </div>
  );
}

export const WORKFLOW_NODE_TYPES = {
  workflowStep: WorkflowStepNode,
};
