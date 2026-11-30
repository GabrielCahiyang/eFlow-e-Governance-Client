import { useEffect, useRef, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
} from "@xyflow/react";
import { GitBranch, Plus, UserCheck, X } from "lucide-react";
import type { WorkflowEdgeType, WorkflowNodeType } from "../types";

export interface WorkflowTransitionEdgeData extends Record<string, unknown> {
  edgeType: WorkflowEdgeType;
  label: string;
  editable: boolean;
  simHit?: boolean;
  simDim?: boolean;
  hasError?: boolean;
  onSelectEdge?: (edgeId: string) => void;
  onInsertOnEdge?: (edgeId: string, nodeType: WorkflowNodeType) => void;
  onDeleteEdge?: (edgeId: string) => void;
}

function getTransitionTone(edgeType: WorkflowEdgeType, simHit?: boolean, hasError?: boolean) {
  if (hasError) return "negative";
  if (simHit) return "positive";
  if (edgeType === "return_for_revision") return "warning";
  if (edgeType === "reject") return "negative";
  if (edgeType === "conditional") return "warning";
  if (edgeType === "default") return "neutral";
  return "primary";
}

export function WorkflowStepEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  selected,
  data,
}: EdgeProps<Edge<WorkflowTransitionEdgeData>>) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as globalThis.Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen]);

  const edgeType = data?.edgeType ?? "approve";
  const isReturn = edgeType === "return_for_revision";
  const tone = getTransitionTone(edgeType, data?.simHit, data?.hasError);

  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 14,
    offset: isReturn ? 34 : 20,
  });

  const strokeColor =
    tone === "positive"
      ? "var(--eflow-positive-text)"
      : tone === "negative"
        ? "var(--eflow-negative-text)"
        : tone === "warning"
          ? "var(--eflow-warning-text)"
          : tone === "neutral"
            ? "var(--eflow-text-muted)"
            : "var(--eflow-primary)";

  const canInsert = Boolean(data?.editable && !isReturn && edgeType !== "reject");
  const displayLabel =
    data?.label?.trim() ||
    (edgeType === "return_for_revision"
      ? "Return"
      : edgeType === "reject"
        ? "Reject"
        : edgeType === "default"
          ? "Otherwise"
          : "Approve");

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        interactionWidth={24}
        style={{
          stroke: strokeColor,
          strokeWidth: data?.simHit ? 2.6 : selected ? 2.4 : 1.75,
          strokeDasharray: isReturn ? "5 4" : undefined,
          opacity: data?.simDim ? 0.25 : 1,
        }}
      />

      <EdgeLabelRenderer>
        <div
          ref={menuRef}
          className={`eflow-wf-edge-pill-wrap nodrag nopan ${selected ? "is-selected" : ""} ${
            data?.simDim ? "is-dim" : ""
          }`}
          style={{
            transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
          }}
        >
          <div
            className={`eflow-wf-edge-pill eflow-wf-edge-pill--${tone} ${
              selected ? "is-selected" : ""
            }`}
            onClick={(e) => {
              e.stopPropagation();
              data?.onSelectEdge?.(id);
            }}
          >
            <span className="eflow-wf-edge-pill__dot" aria-hidden="true" />
            <span className="eflow-wf-edge-pill__text">{displayLabel}</span>

            {canInsert && (
              <button
                type="button"
                className="eflow-wf-edge-pill__btn"
                title="Insert stage on this transition"
                aria-label={`Insert stage on ${displayLabel}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen((prev) => !prev);
                }}
              >
                <Plus className="h-3 w-3" aria-hidden="true" />
              </button>
            )}

            {data?.editable && (
              <button
                type="button"
                className="eflow-wf-edge-pill__btn eflow-wf-edge-pill__btn--danger"
                title="Delete transition"
                aria-label={`Delete ${displayLabel} transition`}
                onClick={(e) => {
                  e.stopPropagation();
                  data?.onDeleteEdge?.(id);
                }}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
          </div>

          {menuOpen && canInsert && (
            <div className="eflow-wf-edge-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                className="eflow-wf-menu__item"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(false);
                  data?.onInsertOnEdge?.(id, "role_step");
                }}
              >
                <UserCheck className="h-3.5 w-3.5 text-[var(--eflow-primary)]" />
                Insert Approval Stage
              </button>
              <button
                type="button"
                role="menuitem"
                className="eflow-wf-menu__item"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(false);
                  data?.onInsertOnEdge?.(id, "condition_gateway");
                }}
              >
                <GitBranch className="h-3.5 w-3.5 text-[var(--eflow-warning-text)]" />
                Insert Amount Check
              </button>
            </div>
          )}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

export const WORKFLOW_EDGE_TYPES = {
  workflowTransition: WorkflowStepEdge,
};
