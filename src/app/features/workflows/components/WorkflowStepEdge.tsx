import { useEffect, useRef, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
} from "@xyflow/react";
import { GitBranch, Plus, UserCheck, X } from "lucide-react";
import type {
  WorkflowEdgeType,
  WorkflowLayoutDirection,
  WorkflowNodeType,
} from "../types";

export interface WorkflowNodeRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WorkflowTransitionEdgeData extends Record<string, unknown> {
  edgeType: WorkflowEdgeType;
  label: string;
  editable: boolean;
  allowAmountCheck?: boolean;
  direction?: WorkflowLayoutDirection;
  returnCorridorX?: number;
  returnCorridorY?: number;
  returnLaneIndex?: number;
  siblingIndex?: number;
  siblingTotal?: number;
  nodeRects?: WorkflowNodeRect[];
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

/** Builds a smooth orthogonal SVG path with rounded corners through ordered waypoints. */
function buildRoundedOrthoPath(
  points: ReadonlyArray<{ x: number; y: number }>,
  radius = 12,
): string {
  if (points.length < 2) return "";
  const cleaned: Array<{ x: number; y: number }> = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const prev = cleaned[cleaned.length - 1];
    const curr = points[i];
    if (Math.hypot(curr.x - prev.x, curr.y - prev.y) > 0.5) {
      cleaned.push(curr);
    }
  }
  if (cleaned.length < 2) return "";

  let d = `M ${cleaned[0].x} ${cleaned[0].y}`;
  for (let i = 1; i < cleaned.length - 1; i += 1) {
    const p0 = cleaned[i - 1];
    const p1 = cleaned[i];
    const p2 = cleaned[i + 1];
    const d1 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const d2 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) {
      d += ` L ${p1.x} ${p1.y}`;
      continue;
    }
    const ax = p1.x - ((p1.x - p0.x) / d1) * r;
    const ay = p1.y - ((p1.y - p0.y) / d1) * r;
    const bx = p1.x + ((p2.x - p1.x) / d2) * r;
    const by = p1.y + ((p2.y - p1.y) / d2) * r;
    d += ` L ${ax} ${ay} Q ${p1.x} ${p1.y} ${bx} ${by}`;
  }
  const last = cleaned[cleaned.length - 1];
  d += ` L ${last.x} ${last.y}`;
  return d;
}

/** Checks if a transition pill centered at (cx, cy) overlaps any stage card (+ margin). */
function pillOverlapsAnyNode(
  cx: number,
  cy: number,
  rects: readonly WorkflowNodeRect[],
  pillHalfW = 62,
  pillHalfH = 16,
  pad = 10,
): boolean {
  const left = cx - pillHalfW;
  const right = cx + pillHalfW;
  const top = cy - pillHalfH;
  const bottom = cy + pillHalfH;
  for (const r of rects) {
    if (
      right > r.x - pad &&
      left < r.x + r.w + pad &&
      bottom > r.y - pad &&
      top < r.y + r.h + pad
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Nudges a non-return edge pill clear of any stage box so pills never get stuck inside
 * or clipping a card border (especially on long skip-edges or dual sibling branches).
 */
function resolveSafePillPosition(
  baseX: number,
  baseY: number,
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  direction: WorkflowLayoutDirection,
  siblingIndex: number,
  siblingTotal: number,
  rects: readonly WorkflowNodeRect[],
): { x: number; y: number } {
  let x = baseX;
  let y = baseY;

  // Separate sibling outgoing edges (e.g., Approve & Release vs Reject from same node)
  if (siblingTotal > 1) {
    const spread = siblingIndex - (siblingTotal - 1) / 2;
    if (direction === "TB") {
      // Pull pill closer to target branch column so sibling pills sit cleanly above their target
      x = sourceX + (targetX - sourceX) * 0.62 + spread * 14;
      y = sourceY + (targetY - sourceY) * 0.56;
    } else {
      x = sourceX + (targetX - sourceX) * 0.56;
      y = sourceY + (targetY - sourceY) * 0.62 + spread * 14;
    }
  }

  if (rects.length === 0 || !pillOverlapsAnyNode(x, y, rects)) {
    return { x, y };
  }

  // Try clean candidate positions along the connector & slight lateral offsets
  const candidates: Array<{ x: number; y: number }> = [
    { x: (sourceX + targetX) / 2, y: sourceY + (targetY - sourceY) * 0.34 },
    { x: (sourceX + targetX) / 2, y: sourceY + (targetY - sourceY) * 0.68 },
    { x: targetX, y: targetY - 34 },
    { x: sourceX, y: sourceY + 34 },
    { x: x + 48, y },
    { x: x - 48, y },
    { x, y: y - 34 },
    { x, y: y + 34 },
    { x: x + 76, y: y - 24 },
    { x: x - 76, y: y - 24 },
  ];

  for (const pt of candidates) {
    if (!pillOverlapsAnyNode(pt.x, pt.y, rects)) {
      return pt;
    }
  }

  return { x, y };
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
  const direction: WorkflowLayoutDirection = data?.direction ?? "TB";
  const tone = getTransitionTone(edgeType, data?.simHit, data?.hasError);
  const rects = data?.nodeRects ?? [];

  let edgePath = "";
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;

  if (isReturn) {
    // Dedicated outer-corridor routing strictly outside ALL stage boxes!
    const lane = data?.returnLaneIndex ?? 0;
    if (direction === "TB") {
      const baseLeft =
        typeof data?.returnCorridorX === "number"
          ? Math.min(data.returnCorridorX, sourceX, targetX)
          : Math.min(sourceX, targetX);
      const corridorX = baseLeft - 54 - lane * 56;
      edgePath = buildRoundedOrthoPath(
        [
          { x: sourceX, y: sourceY },
          { x: corridorX, y: sourceY },
          { x: corridorX, y: targetY },
          { x: targetX, y: targetY },
        ],
        14,
      );
      const stagger = 0.44 + (lane % 3) * 0.14;
      labelX = corridorX;
      labelY = targetY + (sourceY - targetY) * stagger;
    } else {
      const baseTop =
        typeof data?.returnCorridorY === "number"
          ? Math.min(data.returnCorridorY, sourceY, targetY)
          : Math.min(sourceY, targetY);
      const corridorY = baseTop - 50 - lane * 42;
      edgePath = buildRoundedOrthoPath(
        [
          { x: sourceX, y: sourceY },
          { x: sourceX, y: corridorY },
          { x: targetX, y: corridorY },
          { x: targetX, y: targetY },
        ],
        14,
      );
      const stagger = 0.44 + (lane % 3) * 0.14;
      labelX = targetX + (sourceX - targetX) * stagger;
      labelY = corridorY;
    }
  } else {
    const [smoothPath, rawLabelX, rawLabelY] = getSmoothStepPath({
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
      borderRadius: 14,
      offset: 24,
    });
    edgePath = smoothPath;
    const safe = resolveSafePillPosition(
      rawLabelX,
      rawLabelY,
      sourceX,
      sourceY,
      targetX,
      targetY,
      direction,
      data?.siblingIndex ?? 0,
      data?.siblingTotal ?? 1,
      rects,
    );
    labelX = safe.x;
    labelY = safe.y;
  }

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
      ? "Send back"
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
                title={
                  data?.allowAmountCheck
                    ? "Insert stage on this transition"
                    : "Insert approval stage on this transition"
                }
                aria-label={`Insert stage on ${displayLabel}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!data?.allowAmountCheck) {
                    data?.onInsertOnEdge?.(id, "role_step");
                  } else {
                    setMenuOpen((prev) => !prev);
                  }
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

          {menuOpen && canInsert && data?.allowAmountCheck && (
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
