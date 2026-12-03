import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Banknote,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  GitBranch,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import {
  WORKFLOWS_CHANGED_EVENT,
  fetchEntityApprovalJourney,
} from "../services/workflowService";
import type {
  WorkflowActiveEntityState,
  WorkflowApprovalJourney,
  WorkflowFinancialSettlementSummary,
} from "../types";
import { ApprovalFlowTrackerModal } from "./ApprovalFlowTrackerModal";

function formatNameList(names: readonly string[], fallback: string): string {
  if (names.length === 0) return fallback;
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} or ${names[1]}`;
  return `${names[0]}, ${names[1]} +${names.length - 2}`;
}

export interface ApprovalJourneyStripProps {
  entityType: string;
  entityId: string;
  entityTitle?: string;
  /** Optional pre-fetched journey (avoids duplicate fetches if parent already holds it). */
  journey?: WorkflowApprovalJourney | null;
  /** Optional financial clearance summary — ONLY shown when hasFinancialActivity is true. */
  financialSettlement?: WorkflowFinancialSettlementSummary | null;
  /** Optional compact styling when embedded inside a tight card or header. */
  compact?: boolean;
  /** Optional callback when journey state updates. */
  onJourneyLoaded?: (journey: WorkflowApprovalJourney | null) => void;
}

/**
 * Compact, pressable approval progress card that scales automatically from 1 to 10+ stages.
 * Clicking anywhere on the card opens the strictly read-only ApprovalFlowTrackerModal.
 */
export function ApprovalJourneyStrip({
  entityType,
  entityId,
  entityTitle,
  journey: externalJourney,
  financialSettlement = null,
  compact = false,
  onJourneyLoaded,
}: ApprovalJourneyStripProps) {
  const [loadedJourney, setLoadedJourney] = useState<WorkflowApprovalJourney | null>(
    externalJourney ?? null,
  );
  const [modalOpen, setModalOpen] = useState(false);

  const isControlled = externalJourney !== undefined;
  const journey = isControlled ? externalJourney : loadedJourney;

  useEffect(() => {
    if (isControlled) {
      setLoadedJourney(externalJourney ?? null);
      return;
    }
    if (!entityType || !entityId) {
      setLoadedJourney(null);
      return;
    }
    let active = true;
    const load = () => {
      if (typeof fetchEntityApprovalJourney !== "function") return;
      void fetchEntityApprovalJourney(entityType, entityId)
        .then((next) => {
          if (!active) return;
          setLoadedJourney(next);
          onJourneyLoaded?.(next);
        })
        .catch(() => {
          if (active) setLoadedJourney(null);
        });
    };
    load();
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, load);
    };
  }, [isControlled, externalJourney, entityType, entityId, onJourneyLoaded]);

  const activeStage = useMemo(
    () => journey?.stages.find((s) => s.status === "active") ?? null,
    [journey],
  );
  const nextStage = useMemo(
    () => journey?.stages.find((s) => s.status === "upcoming") ?? null,
    [journey],
  );
  const remainingAfterNext = useMemo(() => {
    if (!journey || !nextStage) return 0;
    return journey.stages.filter(
      (s) => s.status === "upcoming" && s.stepNumber > nextStage.stepNumber,
    ).length;
  }, [journey, nextStage]);

  const showFinanceRow = Boolean(
    financialSettlement &&
      financialSettlement.hasFinancialActivity &&
      financialSettlement.state !== "not_applicable",
  );

  if (!journey) return null;

  const totalSteps = Math.max(journey.totalSteps, journey.stages.length);
  const useCompactRail = totalSteps > 3;

  const statusPill =
    journey.status === "completed"
      ? {
          label: "Approved",
          cls: "border-emerald-200 bg-emerald-50 text-emerald-800",
        }
      : journey.status === "rejected"
        ? {
            label: "Declined",
            cls: "border-rose-200 bg-rose-50 text-rose-800",
          }
        : journey.status === "returned"
          ? {
              label: "Changes requested",
              cls: "border-amber-300 bg-amber-50 text-amber-900",
            }
          : activeStage && totalSteps > 1
            ? {
                label: `Stage ${activeStage.stepNumber} of ${totalSteps}`,
                cls: "border-amber-200 bg-amber-50 text-amber-900",
              }
            : {
                label: "Pending approval",
                cls: "border-amber-200 bg-amber-50 text-amber-900",
              };

  const activeNames = activeStage
    ? formatNameList(
        activeStage.assignees.map((a) => a.fullName),
        activeStage.targetRoleLabel || "Assigned reviewer",
      )
    : "";
  const nextNames = nextStage
    ? formatNameList(
        nextStage.assignees.map((a) => a.fullName),
        nextStage.targetRoleLabel || "Next reviewer",
      )
    : "";

  const headline =
    journey.status === "completed"
      ? `All ${totalSteps} ${totalSteps === 1 ? "approval stage" : "approval stages"} completed`
      : journey.status === "rejected"
        ? `Declined · ${journey.terminalLabel}`
        : journey.status === "returned"
          ? "Returned to submitter for revisions"
          : activeStage
            ? `${totalSteps > 1 ? `${activeStage.stepNumber}. ` : ""}${activeStage.label} — Waiting on ${activeNames}`
            : "Approval in progress";

  const sublineParts: string[] = [];
  if (journey.status === "in_progress") {
    if (journey.completedSteps > 0) {
      sublineParts.push(`${journey.completedSteps} approved`);
    }
    if (nextStage) {
      sublineParts.push(
        `Next: ${nextStage.stepNumber}. ${nextStage.label} (${nextNames}${
          nextStage.slaHours ? ` · ${nextStage.slaHours}h SLA` : ""
        })`,
      );
      if (remainingAfterNext > 0) {
        sublineParts.push(
          `+${remainingAfterNext} more ${remainingAfterNext === 1 ? "stage" : "stages"}`,
        );
      }
    } else if (activeStage) {
      sublineParts.push(`Final step before ${journey.terminalLabel}`);
    }
    if (activeStage?.dueAt) {
      sublineParts.push(`Due ${formatManilaDateTime(activeStage.dueAt)}`);
    }
  } else if (journey.status === "completed" && journey.completedAt) {
    sublineParts.push(`Completed ${formatManilaDateTime(journey.completedAt)}`);
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        aria-label={`View approval progress for ${entityTitle || journey.entityTitle}`}
        className={`group block w-full rounded-xl border border-border bg-card text-left transition-colors hover:border-[#0d544f]/40 hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0d544f]/30 ${
          compact ? "p-3" : "p-4"
        }`}
      >
        {/* Top Row: Eyebrow + Stage Count Pill + Pressable Affordance */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-foreground">
              <GitBranch size={12} className="text-[#0d544f]" aria-hidden="true" />
              {showFinanceRow ? "Approval & financial clearance" : "Approval progress"}
            </span>
            <span
              className={`inline-flex items-center rounded-[6px] border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${statusPill.cls}`}
            >
              {statusPill.label}
            </span>
            {activeStage?.sodEscalation?.triggered && (
              <span className="inline-flex items-center gap-0.5 rounded-[5px] border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#0d544f]">
                <ArrowUpRight size={11} aria-hidden="true" />
                Escalated
              </span>
            )}
          </div>
          <span className="inline-flex items-center gap-0.5 text-[11.5px] font-medium text-[#0d544f] group-hover:underline">
            View steps
            <ChevronRight size={13} aria-hidden="true" />
          </span>
        </div>

        {/* 2-Line Hero Summary: Who Now + Who Next */}
        <div className="mt-2.5 space-y-0.5">
          <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
            {journey.status === "completed" ? (
              <CheckCircle2 size={14} className="shrink-0 text-emerald-600" aria-hidden="true" />
            ) : journey.status === "rejected" ? (
              <XCircle size={14} className="shrink-0 text-rose-600" aria-hidden="true" />
            ) : journey.status === "returned" ? (
              <RotateCcw size={14} className="shrink-0 text-amber-600" aria-hidden="true" />
            ) : (
              <Clock3 size={14} className="shrink-0 text-amber-600" aria-hidden="true" />
            )}
            <span className="truncate">{headline}</span>
          </div>
          {sublineParts.length > 0 && (
            <p className="pl-5 text-[11.5px] leading-snug text-muted-foreground">
              {sublineParts.join(" · ")}
            </p>
          )}
        </div>

        {/* Dynamic Scalable Progress Rail (1-3 labeled chips, 4+ sleek numbered rail) */}
        {journey.stages.length > 0 && (
          <div className="mt-3">
            {useCompactRail ? (
              <div
                className="flex items-center gap-1 overflow-x-auto pb-0.5"
                aria-label={`${totalSteps} approval stages`}
              >
                {journey.stages.map((stage, idx) => {
                  const isDone =
                    stage.status === "completed" || stage.status === "escalated_skip";
                  const isActive = stage.status === "active";
                  const isError =
                    stage.status === "rejected" || stage.status === "returned";
                  const tooltip = `${stage.stepNumber}. ${stage.label}${
                    stage.assignees.length > 0
                      ? ` (${stage.assignees.map((a) => a.fullName).join(", ")})`
                      : ""
                  }`;
                  return (
                    <div
                      key={stage.nodeId}
                      className="flex min-w-0 flex-1 items-center gap-1"
                      title={tooltip}
                    >
                      <span
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-bold tabular-nums ${
                          isDone
                            ? "border-emerald-600 bg-emerald-600 text-white"
                            : isActive
                              ? "border-amber-500 bg-amber-500 text-white ring-2 ring-amber-200"
                              : isError
                                ? "border-rose-500 bg-rose-500 text-white"
                                : "border-border bg-muted/70 text-muted-foreground"
                        }`}
                      >
                        {isDone ? <Check size={10} /> : stage.stepNumber}
                      </span>
                      {idx < journey.stages.length - 1 && (
                        <span
                          className={`h-0.5 flex-1 rounded-full ${
                            isDone ? "bg-emerald-500" : "bg-border"
                          }`}
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {journey.stages.map((stage, idx) => {
                  const isDone =
                    stage.status === "completed" || stage.status === "escalated_skip";
                  const isActive = stage.status === "active";
                  const isError =
                    stage.status === "rejected" || stage.status === "returned";
                  return (
                    <span
                      key={stage.nodeId}
                      className="inline-flex items-center gap-1.5"
                    >
                      {idx > 0 && (
                        <ChevronRight
                          size={12}
                          className="shrink-0 text-muted-foreground/60"
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                          isDone
                            ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                            : isActive
                              ? "border-amber-300 bg-amber-50/90 font-semibold text-amber-950"
                              : isError
                                ? "border-rose-200 bg-rose-50 text-rose-800"
                                : "border-border bg-muted/35 text-muted-foreground"
                        }`}
                      >
                        {isDone ? (
                          <Check size={11} className="text-emerald-600" aria-hidden="true" />
                        ) : isActive ? (
                          <Clock3 size={11} className="text-amber-600" aria-hidden="true" />
                        ) : null}
                        <span>
                          {totalSteps > 1 ? `${stage.stepNumber}. ` : ""}
                          {stage.label}
                        </span>
                      </span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Conditional Financial Settlement Row — ONLY when task/subtask actually has funding/cash */}
        {showFinanceRow && financialSettlement && (
          <div
            className={`mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px] ${
              financialSettlement.state === "cleared"
                ? "border-emerald-200/80 bg-emerald-50/50 text-emerald-900"
                : financialSettlement.state === "changes_requested"
                  ? "border-rose-200 bg-rose-50/60 text-rose-900"
                  : "border-amber-200 bg-amber-50/60 text-amber-950"
            }`}
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              {financialSettlement.state === "cleared" ? (
                <CheckCircle2 size={13} className="text-emerald-600" aria-hidden="true" />
              ) : financialSettlement.state === "changes_requested" ? (
                <AlertCircle size={13} className="text-rose-600" aria-hidden="true" />
              ) : (
                <Banknote size={13} className="text-amber-700" aria-hidden="true" />
              )}
              Accounting settlement
            </span>
            <span className="font-semibold">
              {financialSettlement.state === "cleared"
                ? "Cleared"
                : financialSettlement.state === "pending_accounting"
                  ? "Pending Accounting"
                  : financialSettlement.state === "changes_requested"
                    ? "Corrections requested"
                    : "Submit receipts in Funding"}
            </span>
          </div>
        )}
      </button>

      <ApprovalFlowTrackerModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        entityType={entityType}
        entityId={entityId}
        entityTitle={entityTitle || journey.entityTitle}
        initialJourney={journey}
        financialSettlement={financialSettlement}
      />
    </>
  );
}

/**
 * Compact pressable pill for queue rows, review headers, and tables across all 7 flows.
 * Opens the read-only ApprovalFlowTrackerModal on click.
 */
export function ApprovalStageBadgeButton({
  entityType,
  entityId,
  entityTitle,
  workflowState,
  instanceId,
  stageLabel: stageLabelOverride,
  className = "",
}: {
  entityType: string;
  entityId: string;
  entityTitle?: string;
  workflowState?: WorkflowActiveEntityState | null;
  instanceId?: string | null;
  stageLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);

  const effectiveInstanceId = workflowState?.instanceId || instanceId;
  if (!effectiveInstanceId) return null;

  const total = workflowState?.totalSteps ?? 0;
  const current = workflowState?.currentStepIndex ?? null;
  const stageLabel = workflowState?.nodeLabel || stageLabelOverride || "Approval flow";
  const nextHint = workflowState?.nextNodeLabel
    ? ` · Next: ${workflowState.nextNodeLabel}${
        workflowState.nextAssignees && workflowState.nextAssignees.length > 0
          ? ` (${workflowState.nextAssignees[0]})`
          : ""
      }`
    : "";

  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        title={`Click to view all approval steps${nextHint}`}
        className={`inline-flex items-center gap-1 rounded-md border border-[#0d544f]/25 bg-teal-50/70 px-2 py-0.5 text-[11px] font-semibold text-[#0d544f] transition-colors hover:border-[#0d544f]/50 hover:bg-teal-50 ${className}`}
      >
        <GitBranch size={11} aria-hidden="true" />
        <span className="tabular-nums">
          {current && total > 1 ? `Stage ${current}/${total} · ` : ""}
          {stageLabel}
        </span>
        <ChevronRight size={11} className="opacity-70" aria-hidden="true" />
      </button>

      <ApprovalFlowTrackerModal
        isOpen={open}
        onClose={() => setOpen(false)}
        entityType={entityType}
        entityId={entityId}
        entityTitle={entityTitle}
      />
    </>
  );
}
