import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronDown, Search, ShieldCheck, Users } from "lucide-react";
import type { RouteSimulationAssignee, WorkflowApprovalPolicy } from "../types";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export interface EligibleApproversPopoverProps {
  roleLabel: string;
  assignees: readonly RouteSimulationAssignee[];
  approvalPolicy?: WorkflowApprovalPolicy;
  excludedRequesterCount?: number;
  compact?: boolean;
}

/**
 * Production-safe multi-assignee badge + portal popover.
 * Displays compact "N eligible" instead of dumping comma-separated name lists.
 */
export function EligibleApproversPopover({
  roleLabel,
  assignees,
  approvalPolicy = "any_one",
  excludedRequesterCount = 0,
  compact = false,
}: EligibleApproversPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popW = 288;
    const popH = 260;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(12, Math.min(rect.left, vw - popW - 12));
    const preferBelow = rect.bottom + 6 + popH <= vh - 12;
    const top = preferBelow ? rect.bottom + 6 : Math.max(12, rect.top - popH - 6);
    setCoords({ top, left });
  };

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as globalThis.Node;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onScrollOrResize = () => updatePosition();

    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return assignees;
    return assignees.filter(
      (person) =>
        person.fullName.toLowerCase().includes(q) ||
        (person.orgName || "").toLowerCase().includes(q),
    );
  }, [assignees, query]);

  const count = assignees.length;
  const sodBlocked = count === 0 && excludedRequesterCount > 0;
  const toneClass = sodBlocked
    ? "eflow-wf-pill--negative"
    : count === 0
      ? "eflow-wf-pill--warning"
      : "eflow-wf-pill--neutral";

  const policyText =
    approvalPolicy === "all_in_scope"
      ? `All ${count} required`
      : "Any 1 approves";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`eflow-wf-eligible-trigger eflow-wf-pill ${toneClass}`}
        onClick={(e) => {
          e.stopPropagation();
          setQuery("");
          setOpen((prev) => !prev);
        }}
        title={
          sodBlocked
            ? "Requester excluded by Separation of Duties — 0 remaining approvers"
            : `${count} eligible ${roleLabel} (${policyText})`
        }
      >
        {count === 0 ? (
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
        ) : (
          <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
        )}
        <span className="tabular-nums">
          {sodBlocked
            ? "0 eligible (SoD)"
            : compact
              ? `${count}`
              : `${count} eligible`}
        </span>
        <ChevronDown className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`Eligible approvers for ${roleLabel}`}
            className="eflow-wf-approver-pop"
            style={{ top: coords.top, left: coords.left }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="eflow-wf-approver-pop__head">
              <div className="min-w-0">
                <div className="truncate text-[12.5px] font-semibold text-[var(--eflow-text)]">
                  {roleLabel}
                </div>
                <div className="text-[11px] text-[var(--eflow-text-muted)] tabular-nums">
                  {count} eligible · {policyText}
                </div>
              </div>
              <span
                className={`eflow-wf-pill ${
                  approvalPolicy === "all_in_scope"
                    ? "eflow-wf-pill--info"
                    : "eflow-wf-pill--neutral"
                }`}
              >
                {approvalPolicy === "all_in_scope" ? "Unanimous" : "Any 1"}
              </span>
            </div>

            {count > 4 && (
              <div className="eflow-wf-approver-pop__search">
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Filter eligible approvers"
                  placeholder="Filter by name or office…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  autoFocus
                />
              </div>
            )}

            <div className="eflow-wf-approver-pop__list">
              {count === 0 ? (
                <div className="eflow-wf-approver-pop__empty">
                  {sodBlocked
                    ? "The simulated requester is the only officer in this role and cannot self-approve."
                    : "No active staff currently match this role and office scope."}
                </div>
              ) : filtered.length === 0 ? (
                <div className="eflow-wf-approver-pop__empty">No matching officers.</div>
              ) : (
                filtered.map((person) => (
                  <div key={person.id} className="eflow-wf-approver-row">
                    <span className="eflow-wf-approver-avatar" aria-hidden="true">
                      {initials(person.fullName)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--eflow-text)]">
                      {person.fullName}
                    </span>
                    {person.orgName && (
                      <span className="eflow-wf-pill eflow-wf-pill--neutral max-w-[100px] truncate">
                        {person.orgName}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>

            {excludedRequesterCount > 0 && (
              <div className="eflow-wf-approver-pop__foot">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Requester excluded automatically (Separation of Duties).
                </span>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

/** Compact scrollable/searchable approver list embedded inside the Stage Inspector. */
export function EligibleApproversList({
  assignees,
  approvalPolicy = "any_one",
}: {
  assignees: readonly RouteSimulationAssignee[];
  approvalPolicy?: WorkflowApprovalPolicy;
}) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return assignees;
    return assignees.filter(
      (p) =>
        p.fullName.toLowerCase().includes(q) ||
        (p.orgName || "").toLowerCase().includes(q),
    );
  }, [assignees, query]);

  const count = assignees.length;
  const visible = expanded || query.trim() ? filtered : filtered.slice(0, 3);
  const hiddenCount = Math.max(0, filtered.length - visible.length);

  return (
    <div className="eflow-wf-approver-card">
      <div className="eflow-wf-approver-card__head">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--eflow-text)]">
          <Users className="h-3.5 w-3.5 text-[var(--eflow-primary)]" aria-hidden="true" />
          Eligible Approvers
          <span className="eflow-wf-pill eflow-wf-pill--neutral tabular-nums">{count}</span>
        </span>
        <span className="text-[11px] text-[var(--eflow-text-muted)]">
          {approvalPolicy === "all_in_scope" ? "All required" : "Any 1 approves"}
        </span>
      </div>

      {count > 4 && (
        <div className="eflow-wf-approver-pop__search">
          <Search className="h-3 w-3" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search eligible approvers"
            placeholder="Search approvers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      {count === 0 ? (
        <div className="flex items-start gap-2 rounded-md bg-[var(--eflow-warning-bg)] px-2.5 py-2 text-[11.5px] text-[var(--eflow-warning-text)]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>No active staff match this role and office scope.</span>
        </div>
      ) : (
        <>
          <div className="eflow-wf-approver-card__list">
            {visible.map((person) => (
              <div key={person.id} className="eflow-wf-approver-row">
                <span className="eflow-wf-approver-avatar" aria-hidden="true">
                  {initials(person.fullName)}
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--eflow-text)]">
                  {person.fullName}
                </span>
                {person.orgName && (
                  <span className="max-w-[92px] truncate text-[10.5px] text-[var(--eflow-text-muted)]">
                    {person.orgName}
                  </span>
                )}
              </div>
            ))}
            {filtered.length === 0 && (
              <div className="py-2 text-center text-[11.5px] text-[var(--eflow-text-muted)]">
                No matching officers.
              </div>
            )}
          </div>
          {hiddenCount > 0 && (
            <button
              type="button"
              className="eflow-wf-link-btn"
              onClick={() => setExpanded(true)}
            >
              Show all {filtered.length} officers
            </button>
          )}
          {expanded && filtered.length > 3 && !query.trim() && (
            <button
              type="button"
              className="eflow-wf-link-btn"
              onClick={() => setExpanded(false)}
            >
              Show fewer
            </button>
          )}
        </>
      )}
    </div>
  );
}
