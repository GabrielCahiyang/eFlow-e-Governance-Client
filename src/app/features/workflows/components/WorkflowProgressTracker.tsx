import "../workflows.css";
import "@xyflow/react/dist/style.css";
import { useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  MarkerType,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  GitBranch,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import { autoLayoutWorkflowNodes } from "../engine/graphValidator";
import type { WorkflowInstanceDetail } from "../types";
import {
  WORKFLOW_NODE_TYPES,
  type WorkflowCanvasNodeData,
} from "./WorkflowCanvasNodes";

function actionVerb(action: WorkflowInstanceDetail["logs"][number]["action"]): string {
  switch (action) {
    case "start":
      return "Submitted";
    case "approve":
      return "Approved";
    case "return":
      return "Sent back";
    case "reject":
      return "Rejected";
    case "resubmit":
      return "Resubmitted";
    case "cancel":
      return "Cancelled";
    default:
      return "Continued";
  }
}

export function WorkflowProgressTracker({
  detail,
  roleLabels = {},
  defaultExpanded = false,
}: {
  detail: WorkflowInstanceDetail;
  roleLabels?: Record<string, string>;
  defaultExpanded?: boolean;
}) {
  const [showGraph, setShowGraph] = useState(defaultExpanded);

  const completedNodeIds = useMemo(() => {
    const set = new Set<string>();
    for (const log of detail.logs) {
      if (log.action === "start" || log.action === "approve" || log.action === "system_advance") {
        set.add(log.nodeId);
      }
    }
    return set;
  }, [detail.logs]);

  const activeNodeIds = useMemo(() => {
    return new Set(
      detail.activeTokens
        .filter((t) => t.tokenStatus === "pending" || t.tokenStatus === "waiting_join")
        .map((t) => t.nodeId),
    );
  }, [detail.activeTokens]);

  const orderedSteps = useMemo(() => {
    const laidOut = autoLayoutWorkflowNodes(detail.nodes, detail.edges, "LR");
    return laidOut
      .filter((n) => n.nodeType !== "terminal_rejected" || detail.status === "rejected")
      .sort((a, b) => a.positionX - b.positionX || a.positionY - b.positionY);
  }, [detail.nodes, detail.edges, detail.status]);

  const { rfNodes, rfEdges } = useMemo(() => {
    const laidOut = autoLayoutWorkflowNodes(detail.nodes, detail.edges, "LR");
    const nodes: Node<WorkflowCanvasNodeData>[] = laidOut.map((node) => {
      const runtimeState: WorkflowCanvasNodeData["runtimeState"] =
        detail.status === "rejected" && node.nodeType === "terminal_rejected"
          ? "rejected"
          : activeNodeIds.has(node.id)
            ? "active"
            : completedNodeIds.has(node.id)
              ? "done"
              : "none";

      return {
        id: node.id,
        type: "workflowStep",
        position: { x: node.positionX, y: node.positionY },
        draggable: false,
        selectable: false,
        data: {
          label: node.label,
          nodeType: node.nodeType,
          roleLabel: node.targetRoleKey
            ? roleLabels[node.targetRoleKey] || node.targetRoleKey
            : undefined,
          direction: "LR",
          editable: false,
          simState: "none",
          runtimeState,
        },
      };
    });

    const takenEdges = new Set(
      detail.logs.map((l) => l.edgeTakenId).filter((id): id is string => Boolean(id)),
    );
    const edges: Edge[] = detail.edges.map((edge) => {
      const isReturn = edge.edgeType === "return_for_revision";
      const isTaken = takenEdges.has(edge.id);
      const color = isTaken
        ? "var(--eflow-positive-text)"
        : isReturn
          ? "var(--eflow-warning-text)"
          : "var(--eflow-border)";
      return {
        id: edge.id,
        source: edge.sourceNodeId,
        target: edge.targetNodeId,
        type: "smoothstep",
        label: edge.label || undefined,
        style: {
          stroke: color,
          strokeWidth: isTaken ? 2.2 : 1.4,
          strokeDasharray: isReturn ? "5 4" : undefined,
        },
        labelStyle: { fontSize: 10.5, fontWeight: 600, fill: "var(--eflow-text-secondary)" },
        labelBgStyle: { fill: "var(--eflow-surface)", fillOpacity: 0.92 },
        labelBgPadding: [5, 2],
        labelBgBorderRadius: 5,
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 13, height: 13 },
      };
    });

    return { rfNodes: nodes, rfEdges: edges };
  }, [detail, activeNodeIds, completedNodeIds, roleLabels]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="eflow-wf-steps" aria-label="Approval progress">
          {orderedSteps.map((step, index) => {
            const isActive = activeNodeIds.has(step.id);
            const isDone =
              completedNodeIds.has(step.id) &&
              (!isActive || detail.status === "completed");
            const isRejected =
              detail.status === "rejected" && step.nodeType === "terminal_rejected";
            const chipClass = isRejected
              ? "eflow-wf-step-chip eflow-wf-step-chip--rejected"
              : isActive
                ? "eflow-wf-step-chip eflow-wf-step-chip--active"
                : isDone
                  ? "eflow-wf-step-chip eflow-wf-step-chip--done"
                  : "eflow-wf-step-chip";
            return (
              <span key={step.id} className="inline-flex items-center gap-1.5">
                {index > 0 && (
                  <span className="text-[11px] text-[var(--eflow-text-muted)]" aria-hidden="true">
                    →
                  </span>
                )}
                <span className={chipClass}>
                  {isRejected ? (
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : isDone ? (
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : isActive ? (
                    <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : null}
                  {step.label}
                </span>
              </span>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setShowGraph((current) => !current)}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--eflow-text-secondary)] hover:bg-[var(--eflow-subtle)]"
        >
          <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
          {showGraph ? "Hide flow" : "View flow"}
          {showGraph ? (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {showGraph && (
        <div className="eflow-wf-canvas-shell eflow-wf-canvas-shell--compact">
          <ReactFlow
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={WORKFLOW_NODE_TYPES}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            fitView
            fitViewOptions={{ padding: 0.2 }}
            proOptions={{ hideAttribution: true }}
          >
            <Background
              variant={BackgroundVariant.Dots}
              gap={16}
              size={1}
              color="var(--eflow-border)"
            />
          </ReactFlow>
        </div>
      )}

      {detail.logs.length > 0 && (
        <ul className="eflow-wf-log-list" aria-label="Approval history">
          {detail.logs.map((entry) => (
            <li key={entry.id} className="eflow-wf-log-row">
              <div className="flex flex-wrap items-center gap-1.5">
                {entry.action === "return" && (
                  <RotateCcw className="h-3.5 w-3.5 text-[var(--eflow-warning-text)]" aria-hidden="true" />
                )}
                <strong className="font-semibold text-[var(--eflow-text)]">
                  {actionVerb(entry.action)}
                </strong>
                <span className="text-[var(--eflow-text-secondary)]">
                  · {entry.nodeLabelSnapshot}
                </span>
                {entry.actorName && (
                  <span className="text-[var(--eflow-text-muted)]">
                    by {entry.actorName}
                    {entry.actorRoleNameSnapshot ? ` (${entry.actorRoleNameSnapshot})` : ""}
                  </span>
                )}
                {entry.remarks && (
                  <span className="text-[var(--eflow-text)]">— “{entry.remarks}”</span>
                )}
              </div>
              <span className="text-[11px] text-[var(--eflow-text-muted)] tabular-nums">
                {formatManilaDateTime(entry.actedAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
