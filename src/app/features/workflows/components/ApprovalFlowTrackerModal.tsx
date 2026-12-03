import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Banknote,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Flag,
  Loader2,
  RotateCcw,
  Send,
  XCircle,
} from "lucide-react";
import { Modal } from "../../../components/ui/Modal";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import {
  WORKFLOWS_CHANGED_EVENT,
  fetchEntityApprovalJourney,
} from "../services/workflowService";
import type {
  WorkflowApprovalJourney,
  WorkflowApprovalJourneyLog,
  WorkflowApprovalJourneyStage,
  WorkflowFinancialSettlementSummary,
} from "../types";

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function logActionLabel(action: WorkflowApprovalJourneyLog["action"]): string {
  switch (action) {
    case "start":
      return "Submitted";
    case "approve":
      return "Approved";
    case "return":
      return "Returned for revision";
    case "reject":
      return "Declined";
    case "resubmit":
      return "Resubmitted";
    case "cancel":
      return "Cancelled";
    default:
      return "System update";
  }
}

function stageTone(stage: WorkflowApprovalJourneyStage, isNextUp: boolean) {
  if (stage.status === "completed") {
    return {
      card: "border-emerald-200/90 bg-emerald-50/40",
      dot: "border-emerald-600 bg-emerald-600 text-white",
      pill: "border-emerald-200 bg-emerald-50 text-emerald-800",
      pillLabel: "Approved",
    };
  }
  if (stage.status === "escalated_skip") {
    return {
      card: "border-teal-200/80 bg-teal-50/35",
      dot: "border-[#0d544f] bg-[#0d544f] text-white",
      pill: "border-teal-200 bg-teal-50 text-[#0d544f]",
      pillLabel: stage.sodEscalation?.deduped ? "Auto-satisfied" : "Auto-escalated",
    };
  }
  if (stage.status === "active") {
    return {
      card: "border-amber-300 bg-amber-50/45 shadow-[0_1px_3px_rgba(180,83,9,0.06)]",
      dot: "border-amber-500 bg-amber-500 text-white",
      pill: "border-amber-300 bg-amber-100/80 text-amber-900",
      pillLabel: "Waiting now",
    };
  }
  if (stage.status === "returned") {
    return {
      card: "border-amber-300 bg-amber-50/50",
      dot: "border-amber-600 bg-amber-600 text-white",
      pill: "border-amber-300 bg-amber-100 text-amber-900",
      pillLabel: "Returned",
    };
  }
  if (stage.status === "rejected") {
    return {
      card: "border-rose-200 bg-rose-50/50",
      dot: "border-rose-600 bg-rose-600 text-white",
      pill: "border-rose-200 bg-rose-100 text-rose-800",
      pillLabel: "Declined",
    };
  }
  return {
    card: isNextUp
      ? "border-slate-300/90 bg-slate-50/60"
      : "border-border bg-card",
    dot: isNextUp
      ? "border-slate-400 bg-white text-slate-700"
      : "border-border bg-muted/60 text-muted-foreground",
    pill: isNextUp
      ? "border-slate-300 bg-white text-slate-700"
      : "border-border bg-muted/50 text-muted-foreground",
    pillLabel: isNextUp ? "Up next" : "Queued",
  };
}

export interface ApprovalFlowTrackerModalProps {
  isOpen: boolean;
  onClose: () => void;
  entityType: string;
  entityId: string;
  entityTitle?: string;
  /** Optional already-loaded journey to render instantaneously while refreshing. */
  initialJourney?: WorkflowApprovalJourney | null;
  /** Optional financial settlement summary — rendered ONLY when hasFinancialActivity is true. */
  financialSettlement?: WorkflowFinancialSettlementSummary | null;
}

/**
 * Strictly read-only, native eFlow approval progress modal.
 * Scales cleanly from 1 stage to 10+ stages so task leads, members, requesters,
 * and reviewers can see every step, who is blocking now, and who is next.
 */
export function ApprovalFlowTrackerModal({
  isOpen,
  onClose,
  entityType,
  entityId,
  entityTitle,
  initialJourney = null,
  financialSettlement = null,
}: ApprovalFlowTrackerModalProps) {
  const [journey, setJourney] = useState<WorkflowApprovalJourney | null>(initialJourney);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    if (initialJourney) {
      setJourney(initialJourney);
    }
  }, [initialJourney]);

  useEffect(() => {
    if (!isOpen || !entityType || !entityId) return;
    let active = true;
    const load = async () => {
      if (!initialJourney) setLoading(true);
      setError("");
      try {
        const next = await fetchEntityApprovalJourney(entityType, entityId);
        if (active) setJourney(next);
      } catch {
        if (active) setError("Could not load approval steps right now.");
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    const handleChange = () => {
      void load();
    };
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, handleChange);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, handleChange);
    };
  }, [isOpen, entityType, entityId, initialJourney]);

  const progressPct = useMemo(() => {
    if (!journey || journey.totalSteps <= 0) return 0;
    if (journey.status === "completed") return 100;
    return Math.min(100, Math.round((journey.completedSteps / journey.totalSteps) * 100));
  }, [journey]);

  const nextUpcomingStepNumber = useMemo(() => {
    if (!journey || journey.status !== "in_progress") return null;
    const nextStage = journey.stages.find((s) => s.status === "upcoming");
    return nextStage ? nextStage.stepNumber : null;
  }, [journey]);

  const hasPastRounds = useMemo(() => {
    if (!journey) return false;
    return journey.logs.some((l) => l.action === "return" || l.action === "resubmit");
  }, [journey]);

  const showFinanceSection = Boolean(
    financialSettlement &&
      financialSettlement.hasFinancialActivity &&
      financialSettlement.state !== "not_applicable",
  );

  const modalSubtitle = journey
    ? `${entityTitle || journey.entityTitle} · ${journey.workflowName} v${journey.versionNumber}`
    : entityTitle || "Approval flow steps";

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Approval progress"
      description={modalSubtitle}
      width="max-w-xl"
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <span className="text-[11.5px] text-muted-foreground">
            Read-only tracker · updates live when stages are decided
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground hover:bg-muted/60"
          >
            Close
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        {loading && !journey ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            Loading approval flow steps…
          </div>
        ) : error && !journey ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-800"
          >
            <AlertCircle size={15} className="shrink-0" aria-hidden="true" />
            {error}
          </div>
        ) : !journey ? (
          <p className="rounded-lg border border-border bg-muted/30 px-3.5 py-4 text-center text-xs text-muted-foreground">
            No multi-stage approval instance is recorded for this item yet.
          </p>
        ) : (
          <>
            {/* Compact progress header */}
            <div className="rounded-xl border border-border bg-muted/25 px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  {journey.status === "completed"
                    ? `All ${journey.totalSteps} ${journey.totalSteps === 1 ? "stage" : "stages"} approved`
                    : journey.status === "rejected"
                      ? "Declined during approval"
                      : journey.status === "returned"
                        ? "Returned to submitter for revision"
                        : journey.currentStepIndex
                          ? `Stage ${journey.currentStepIndex} of ${journey.totalSteps} in progress`
                          : `${journey.completedSteps} of ${journey.totalSteps} stages completed`}
                </span>
                <span className="font-semibold tabular-nums text-[#0d544f]">
                  {journey.completedSteps}/{journey.totalSteps} done
                </span>
              </div>
              <div
                className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border/70"
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    journey.status === "rejected"
                      ? "bg-rose-500"
                      : journey.status === "returned"
                        ? "bg-amber-500"
                        : "bg-[#0d544f]"
                  }`}
                  style={{ width: `${Math.max(progressPct, journey.status === "in_progress" ? 8 : 0)}%` }}
                />
              </div>
            </div>

            {/* Vertical Connected Approval Timeline (scales cleanly 1..N) */}
            <ol className="relative space-y-2.5" aria-label="Approval stages">
              {/* Start / Submission row */}
              <li className="relative flex items-start gap-3">
                <span
                  className="relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-emerald-600 bg-emerald-600 text-white"
                  aria-hidden="true"
                >
                  <Send size={11} />
                </span>
                <span
                  className="pointer-events-none absolute left-[11px] top-6 bottom-[-10px] w-px bg-border"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 rounded-lg border border-border/80 bg-muted/20 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">{journey.startLabel}</span>
                    {journey.startedAt && (
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        {formatManilaDateTime(journey.startedAt)}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                    Submitted by <strong className="font-medium text-foreground">{journey.requesterName}</strong>
                  </p>
                </div>
              </li>

              {/* Dynamic Approval Stages 1..N */}
              {journey.stages.map((stage) => {
                const isNextUp = stage.stepNumber === nextUpcomingStepNumber;
                const tone = stageTone(stage, isNextUp);
                const showQuorum =
                  stage.approvalPolicy === "all_in_scope" && stage.approvalsRequired > 1;

                return (
                  <li key={stage.nodeId} className="relative flex items-start gap-3">
                    <span
                      className={`relative z-10 mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-bold tabular-nums ${tone.dot}`}
                      aria-hidden="true"
                    >
                      {stage.status === "completed" || stage.status === "escalated_skip" ? (
                        <Check size={12} />
                      ) : stage.status === "rejected" ? (
                        <XCircle size={12} />
                      ) : stage.status === "returned" ? (
                        <RotateCcw size={11} />
                      ) : stage.status === "active" ? (
                        <Clock3 size={12} />
                      ) : (
                        stage.stepNumber
                      )}
                    </span>
                    <span
                      className="pointer-events-none absolute left-[11px] top-7 bottom-[-10px] w-px bg-border"
                      aria-hidden="true"
                    />

                    <div className={`min-w-0 flex-1 rounded-xl border px-3.5 py-2.5 ${tone.card}`}>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[12.5px] font-semibold text-foreground">
                              {stage.stepNumber}. {stage.label}
                            </span>
                            <span
                              className={`inline-flex items-center rounded-[5px] border px-1.5 py-0.5 text-[10.5px] font-semibold ${tone.pill}`}
                            >
                              {tone.pillLabel}
                            </span>
                            {showQuorum && stage.status === "active" && (
                              <span className="inline-flex items-center rounded-[5px] border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-blue-800">
                                {stage.approvalsRecorded}/{stage.approvalsRequired} approved
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                            <span>{stage.targetRoleLabel || stage.targetRoleKey || "Approver"}</span>
                            {stage.approvalPolicy === "all_in_scope" && (
                              <span>· All required</span>
                            )}
                            {stage.dueAt && stage.status === "active" ? (
                              <span className="tabular-nums font-medium text-amber-900">
                                · Due {formatManilaDateTime(stage.dueAt)}
                              </span>
                            ) : stage.slaHours ? (
                              <span className="tabular-nums">· {stage.slaHours}h SLA</span>
                            ) : null}
                          </div>
                        </div>

                        {stage.decision?.actedAt && (
                          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                            {formatManilaDateTime(stage.decision.actedAt)}
                          </span>
                        )}
                      </div>

                      {/* SoD Escalation / Dedup Transparency Pill */}
                      {stage.sodEscalation?.triggered && (
                        <div className="mt-2 inline-flex flex-wrap items-center gap-1 rounded-md border border-teal-200 bg-teal-50/80 px-2 py-1 text-[11px] font-medium text-[#0d544f]">
                          <ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
                          <span>
                            {stage.sodEscalation.deduped
                              ? stage.sodEscalation.note || "Auto-satisfied via earlier SoD escalation."
                              : stage.sodEscalation.fromRoleLabel && stage.sodEscalation.toRoleLabel
                                ? `${stage.sodEscalation.mode === "auto" ? "Auto-escalated" : "Escalated"}: ${stage.sodEscalation.fromRoleLabel} → ${stage.sodEscalation.toRoleLabel} (Separation of Duties)`
                                : stage.sodEscalation.note || "Escalated for Separation of Duties"}
                          </span>
                        </div>
                      )}

                      {/* Completed / Returned / Rejected Decision Record */}
                      {stage.decision ? (
                        <div className="mt-2 text-[11.5px] text-foreground/90">
                          <span>
                            {stage.decision.action === "approve"
                              ? "Approved by "
                              : stage.decision.action === "return"
                                ? "Returned by "
                                : "Declined by "}
                            <strong className="font-semibold text-foreground">
                              {stage.decision.actorName}
                            </strong>
                            {stage.decision.actorRoleLabel
                              ? ` (${stage.decision.actorRoleLabel})`
                              : ""}
                          </span>
                          {stage.decision.remarks && (
                            <p className="mt-1 rounded-md border border-border/70 bg-background/80 px-2.5 py-1.5 text-[11.5px] italic text-foreground/85">
                              “{stage.decision.remarks}”
                            </p>
                          )}
                        </div>
                      ) : stage.status !== "escalated_skip" ? (
                        /* Real Approver People Chips for Active & Upcoming Stages */
                        <div className="mt-2">
                          <div className="text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">
                            {stage.status === "active"
                              ? "Waiting on"
                              : isNextUp
                                ? "Next approver"
                                : "Assigned approver"}
                          </div>
                          {stage.assignees.length > 0 ? (
                            <div className="mt-1 flex flex-wrap gap-1.5">
                              {stage.assignees.map((person) => (
                                <span
                                  key={person.userId}
                                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11.5px] font-medium ${
                                    person.hasApproved
                                      ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                                      : stage.status === "active"
                                        ? "border-amber-200/90 bg-white text-foreground"
                                        : "border-border bg-background text-foreground/85"
                                  }`}
                                >
                                  <span
                                    className={`inline-flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold ${
                                      person.hasApproved
                                        ? "bg-emerald-600 text-white"
                                        : stage.status === "active"
                                          ? "bg-[#0d544f] text-white"
                                          : "bg-slate-200 text-slate-700"
                                    }`}
                                    aria-hidden="true"
                                  >
                                    {person.hasApproved ? <Check size={9} /> : initialsOf(person.fullName)}
                                  </span>
                                  <span>{person.fullName}</span>
                                </span>
                              ))}
                            </div>
                          ) : (
                            <p className="mt-1 text-[11.5px] text-muted-foreground">
                              {stage.targetRoleLabel || "Assigned at runtime"}
                            </p>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}

              {/* Conditional Financial Settlement Section (ONLY when funding/petty cash exists!) */}
              {showFinanceSection && financialSettlement && (
                <li className="relative flex items-start gap-3">
                  <span
                    className={`relative z-10 mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${
                      financialSettlement.state === "cleared"
                        ? "border-emerald-600 bg-emerald-600 text-white"
                        : financialSettlement.state === "changes_requested"
                          ? "border-rose-600 bg-rose-600 text-white"
                          : "border-amber-500 bg-amber-500 text-white"
                    }`}
                    aria-hidden="true"
                  >
                    <Banknote size={12} />
                  </span>
                  <span
                    className="pointer-events-none absolute left-[11px] top-7 bottom-[-10px] w-px bg-border"
                    aria-hidden="true"
                  />
                  <div
                    className={`min-w-0 flex-1 rounded-xl border px-3.5 py-2.5 ${
                      financialSettlement.state === "cleared"
                        ? "border-emerald-200/90 bg-emerald-50/40"
                        : financialSettlement.state === "changes_requested"
                          ? "border-rose-200 bg-rose-50/45"
                          : "border-amber-200 bg-amber-50/45"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[12.5px] font-semibold text-foreground">
                        Accounting settlement
                      </span>
                      <span
                        className={`inline-flex items-center rounded-[5px] border px-1.5 py-0.5 text-[10.5px] font-semibold ${
                          financialSettlement.state === "cleared"
                            ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                            : financialSettlement.state === "changes_requested"
                              ? "border-rose-200 bg-rose-100 text-rose-800"
                              : "border-amber-300 bg-amber-100/80 text-amber-900"
                        }`}
                      >
                        {financialSettlement.state === "cleared"
                          ? "Cleared"
                          : financialSettlement.state === "pending_accounting"
                            ? "Pending Accounting"
                            : financialSettlement.state === "changes_requested"
                              ? "Corrections requested"
                              : "Receipts required"}
                      </span>
                    </div>
                    {financialSettlement.message && (
                      <p className="mt-1 text-[11.5px] text-foreground/85">
                        {financialSettlement.message}
                      </p>
                    )}
                  </div>
                </li>
              )}

              {/* Final Outcome Row */}
              <li className="relative flex items-start gap-3">
                <span
                  className={`relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${
                    journey.status === "completed"
                      ? "border-emerald-600 bg-emerald-600 text-white"
                      : journey.status === "rejected"
                        ? "border-rose-600 bg-rose-600 text-white"
                        : "border-border bg-muted text-muted-foreground"
                  }`}
                  aria-hidden="true"
                >
                  {journey.status === "completed" ? (
                    <CheckCircle2 size={12} />
                  ) : journey.status === "rejected" ? (
                    <XCircle size={12} />
                  ) : (
                    <Flag size={11} />
                  )}
                </span>
                <div className="min-w-0 flex-1 rounded-lg border border-dashed border-border bg-muted/15 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">
                      {journey.terminalLabel}
                    </span>
                    {journey.completedAt && (
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        {formatManilaDateTime(journey.completedAt)}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {journey.status === "completed"
                      ? "Final outcome reached."
                      : journey.status === "rejected"
                        ? "Flow ended without approval."
                        : "Final outcome once all approval stages are complete."}
                  </p>
                </div>
              </li>
            </ol>

            {/* Collapsible Previous Rounds / Audit Log */}
            {(hasPastRounds || journey.logs.length > 1) && (
              <div className="rounded-xl border border-border bg-card">
                <button
                  type="button"
                  onClick={() => setShowHistory((prev) => !prev)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-semibold text-foreground hover:bg-muted/35"
                >
                  <span>Approval activity log ({journey.logs.length})</span>
                  <ChevronDown
                    size={14}
                    className={`text-muted-foreground transition-transform ${showHistory ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  />
                </button>
                {showHistory && (
                  <ul className="divide-y divide-border border-t border-border px-3.5 py-1.5 text-[11.5px]">
                    {journey.logs.map((entry) => (
                      <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
                        <div className="min-w-0">
                          <span className="font-semibold text-foreground">
                            {logActionLabel(entry.action)}
                          </span>
                          <span className="text-muted-foreground"> · {entry.nodeLabel}</span>
                          {entry.actorName && (
                            <span className="text-muted-foreground">
                              {" "}
                              by {entry.actorName}
                              {entry.actorRoleLabel ? ` (${entry.actorRoleLabel})` : ""}
                            </span>
                          )}
                          {entry.remarks && (
                            <span className="text-foreground/85"> — “{entry.remarks}”</span>
                          )}
                        </div>
                        <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
                          {formatManilaDateTime(entry.actedAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
