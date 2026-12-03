import { useReviewedMutation } from "../../../shared/useReviewedMutation";
import { FeedbackState } from "../../../components/ui/FeedbackState";
import { useToast } from "../../../components/ui/Toast";
import { readableUiError } from "../../../shared/userFacingError";
import { formatManilaDate, formatManilaDateTime } from "../../../shared/calendarDisplay";
import type { ConfirmationOptions } from "../../../components/ui/useConfirmation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Clock3,
  FileText,
  ReceiptText,
  RotateCcw,
  XCircle,
} from "lucide-react";
import type { DepartmentBudgetBundle, PettyCashRequest } from "../types";
import type { WorkflowActiveEntityState } from "../../workflows/types";
import {
  fetchActiveEntityStates,
  WORKFLOWS_CHANGED_EVENT,
} from "../../workflows/services/workflowService";
import {
  ApprovalJourneyStrip,
  ApprovalStageBadgeButton,
} from "../../workflows/components/ApprovalJourneyStrip";
import {
  acknowledgePettyCashRelease,
  cancelContextualCashRequest,
  createReceiptSignedUrl,
} from "../services/budgetService";
import { peso, StatusPill } from "./budgetUi";
import { CashLiquidationDialog } from "./CashLiquidationDialog";
import {
  formatCashStatusLabel,
  getCashWorkflowProgress,
  isLiquidationCurrentlyOverdue,
} from "../selectors/cashWorkflowRules";
import { LiquidationStageNotice } from "./LiquidationStageNotice";
import { usePendingAction } from '../../../shared/usePendingAction';
import { pendingActionKey } from '../../../shared/pendingActionStore';
import type { LiquidationAttempt } from '../services/budgetService';

export function CashRequestTimeline({
  data,
  requests,
  currentUserId,
  orgId,
  onCorrect,
  onChanged,
  canCorrect: allowCorrection = true,
  workCompleted = false,
  completionSubmitted = false,
  bentoCard = false,
  workflowStates: suppliedWorkflowStates,
}: {
  data: DepartmentBudgetBundle;
  requests: PettyCashRequest[];
  currentUserId: string;
  orgId: string;
  onCorrect: (request: PettyCashRequest) => void;
  onChanged: () => Promise<void>;
  canCorrect?: boolean;
  workCompleted?: boolean;
  completionSubmitted?: boolean;
  bentoCard?: boolean;
  workflowStates?: Record<string, WorkflowActiveEntityState>;
}) {
  const { toast } = useToast();
  const [busy, setBusy] = useState("");
  const safety = useReviewedMutation(`${orgId}:${currentUserId}`);
  const latestRequests = useRef(requests);
  latestRequests.current = requests;
  const [liquidating, setLiquidating] = useState<PettyCashRequest>();
  const [liveWorkflowStates, setLiveWorkflowStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const activeWorkflowRequestKey = useMemo(
    () =>
      requests
        .filter((item) =>
          [
            "pending",
            "pending_leader_review",
            "pending_department_approval",
            "leader_changes_requested",
            "department_changes_requested",
          ].includes(item.status),
        )
        .map((item) => item.id)
        .sort()
        .join(","),
    [requests],
  );
  useEffect(() => {
    if (suppliedWorkflowStates) return;
    const ids = activeWorkflowRequestKey ? activeWorkflowRequestKey.split(",") : [];
    if (!ids.length) {
      setLiveWorkflowStates({});
      return;
    }
    let active = true;
    const loadStates = () => {
      void fetchActiveEntityStates("petty_cash_request", ids)
        .then((states) => {
          if (active) setLiveWorkflowStates(states);
        })
        .catch(() => {});
    };
    loadStates();
    if (typeof window === "undefined") return () => { active = false; };
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadStates);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadStates);
    };
  }, [activeWorkflowRequestKey, suppliedWorkflowStates]);
  const resolvedWorkflowStates = suppliedWorkflowStates ?? liveWorkflowStates;
  const lineById = useMemo(
    () => new Map(data.allocationLines.map((line) => [line.id, line])),
    [data.allocationLines],
  );

  const act = async (
    id: string,
    operation: () => Promise<void>,
    confirmation?: ConfirmationOptions,
    validate?: () => void,
    successToast = "Funding action saved.",
  ) => {
    if (safety.pending) return;
    setBusy(id);
    try {
      await safety.run({
        key: id,
        confirmation,
        validate,
        operation,
        success: "Funding action recorded.",
        onSaved: () => toast(successToast, "success"),
        refresh: onChanged,
      });
    } finally {
      setBusy("");
    }
  };
  const cancel = (request: PettyCashRequest) => {
    let reason = "";
    void act(
      request.id,
      () => cancelContextualCashRequest(request.id, reason),
      {
        title: "Cancel cash request?",
        description: `FR-${String(request.requestNumber).padStart(5, "0")} · ${request.purpose}. Cancelling withdraws this request; existing server checks protect released funds.`,
        actionLabel: "Cancel request",
        danger: true,
        impact: `Requested ${peso.format(request.requestedAmount)} · current status ${formatCashStatusLabel(request.status)}`,
        reason: {
          label: "Cancellation reason",
          onAccept: (value) => {
            reason = value;
          },
        },
      },
      () => {
        const current = latestRequests.current.find(
          (item) => item.id === request.id,
        );
        if (
          !current ||
          current.status !== request.status ||
          current.updatedAt !== request.updatedAt ||
          current.requesterId !== currentUserId
        )
          throw new Error(
            "The cash request changed. Review its current status before cancelling.",
          );
      },
    );
  };

  if (!requests.length && !(safety.message && safety.tone !== "success") && !safety.pending) return null;
  return (
    <div
      className={
        bentoCard
          ? "flex h-full flex-col overflow-hidden rounded-[12px] border border-[var(--eflow-border)] bg-[var(--eflow-surface)] shadow-[0_1px_2px_rgb(12_36_33/4%)]"
          : "space-y-2.5"
      }
    >
      <div
        className={
          bentoCard
            ? "flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5"
            : "flex items-center justify-between gap-2"
        }
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Clock3 size={13} className="text-muted-foreground" aria-hidden="true" />
          <span>Cash requests</span>
        </div>
        {requests.length > 0 && (
          <span className="rounded-[5px] border border-border bg-background px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
            {requests.length}
          </span>
        )}
      </div>
      {safety.dialog}
      {safety.message && safety.tone !== "success" && (
        <div className={bentoCard ? "border-b border-border p-3.5" : undefined}>
          <FeedbackState tone={safety.tone} title="Funding result">
            <p>{safety.message}</p>
            <button
              type="button"
              onClick={() =>
                void onChanged().catch((caught) =>
                  toast(
                    readableUiError(caught, "Could not refresh funding status.", "read"),
                    "error",
                  ),
                )
              }
            >
              Refresh funding
            </button>
          </FeedbackState>
        </div>
      )}
      <div className={bentoCard ? "flex-1 divide-y divide-border" : "space-y-2.5"}>
      {requests.map((request) => {
        const line = request.allocationLineId
          ? lineById.get(request.allocationLineId)
          : undefined;
        const releases = data.releases.filter(
          (item) => item.requestId === request.id,
        );
        const latest = data.liquidations
          .filter((item) => item.requestId === request.id)
          .sort((left, right) => right.version - left.version)[0];
        const attachments = data.requestAttachments.filter(
          (item) => item.requestId === request.id,
        );
        const unacknowledged = workCompleted
          ? undefined
          : releases.find(
              (item) =>
                item.status === "released" &&
                item.recipientId === currentUserId &&
                !item.acknowledgedAt,
            );
        const hasUnacknowledgedRelease = releases.some(
          (item) => item.status === "released" && !item.acknowledgedAt,
        );
        const cashAcknowledged =
          !unacknowledged &&
          !hasUnacknowledgedRelease &&
          (!releases.length || releases.some((item) => item.status === "released" && !!item.acknowledgedAt));
        const canCorrect = allowCorrection &&
          request.requesterId === currentUserId &&
          ["leader_changes_requested", "department_changes_requested"].includes(
            request.status,
          );
        const canCancel =
          request.requesterId === currentUserId &&
          ![
            "partially_released",
            "released",
            "liquidation_submitted",
            "pending_leader_liquidation_review",
            "pending_department_settlement",
            "changes_requested",
            "overdue_liquidation",
            "settled",
            "rejected",
            "cancelled",
            "expired",
          ].includes(request.status);
        const eligibleToLiquidateWhenSubmitted =
          !workCompleted &&
          cashAcknowledged &&
          request.cashRecipientId === currentUserId &&
          ["released", "changes_requested", "overdue_liquidation"].includes(
            request.status,
          );
        const canLiquidate =
          eligibleToLiquidateWhenSubmitted && completionSubmitted;
        const liquidationOverdue =
          isLiquidationCurrentlyOverdue(request) &&
          request.status !== "settled";
        const wfState = resolvedWorkflowStates[request.id] ?? null;
        const workflow = getCashWorkflowProgress(request, {
          unacknowledgedRelease: Boolean(unacknowledged || hasUnacknowledgedRelease),
          workflowState: wfState,
        });
        const isPendingApprovalStatus = [
          "pending",
          "pending_leader_review",
          "pending_department_approval",
        ].includes(request.status);
        const liveDueLabel = wfState?.dueAt
          ? formatManilaDateTime(wfState.dueAt, "")
          : "";
        return (
          <article
            key={request.id}
            className={bentoCard ? "p-4" : "rounded-xl border border-border bg-card p-3.5"}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-[13px] text-foreground">
                    FR-{String(request.requestNumber).padStart(5, "0")}
                  </strong>
                  {wfState?.instanceId && isPendingApprovalStatus && typeof ApprovalStageBadgeButton === "function" ? (
                    <ApprovalStageBadgeButton
                      entityType="petty_cash_request"
                      entityId={request.id}
                      entityTitle={`FR-${String(request.requestNumber).padStart(5, "0")} · ${request.purpose}`}
                      workflowState={wfState}
                    />
                  ) : wfState?.nodeLabel && isPendingApprovalStatus ? (
                    <span className="inline-flex items-center rounded-[5px] border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                      {wfState.nodeLabel}
                    </span>
                  ) : (
                    <StatusPill status={request.status} />
                  )}
                  {wfState?.targetRoleLabel && isPendingApprovalStatus && (
                    <span className="inline-flex items-center rounded-[5px] border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-foreground">
                      {wfState.targetRoleLabel}
                    </span>
                  )}
                  {wfState &&
                    isPendingApprovalStatus &&
                    wfState.approvalPolicy === "all_in_scope" &&
                    wfState.approvalsRequired > 1 && (
                      <span className="inline-flex items-center rounded-[5px] border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-blue-800">
                        {wfState.approvalsRecorded} of {wfState.approvalsRequired} approved
                      </span>
                    )}
                </div>
                <div className="mt-1.5 text-[13px] font-medium text-foreground">
                  {request.purpose}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-muted-foreground">
                  {line && <span>{line.category} · {line.particular} · {line.fundSource}</span>}
                  {request.neededBy && (
                    <span>{line ? '· ' : ''}Needed by {formatManilaDate(request.neededBy, request.neededBy)}</span>
                  )}
                  {liveDueLabel && isPendingApprovalStatus && (
                    <span>· Review due {liveDueLabel}</span>
                  )}
                </div>
              </div>
              <strong className="shrink-0 text-[14px] font-semibold tabular-nums text-foreground">
                {peso.format(request.approvedAmount ?? request.requestedAmount)}
              </strong>
            </div>
            {isPendingApprovalStatus && wfState?.instanceId && typeof ApprovalJourneyStrip === "function" ? (
              <div className="mt-3">
                <ApprovalJourneyStrip
                  entityType="petty_cash_request"
                  entityId={request.id}
                  entityTitle={`FR-${String(request.requestNumber).padStart(5, "0")} · ${request.purpose}`}
                  compact
                />
              </div>
            ) : (
              <div className="mt-3 rounded-lg border border-border bg-muted/25 p-2.5" aria-label="Approval progress">
                <ol className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11.5px]">
                  {workflow.steps.map((step, index) => (
                    <li key={step.id} className="inline-flex items-center gap-1.5">
                      <span
                        className={`inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] text-[10px] font-semibold ${
                          step.state === "complete"
                            ? "bg-emerald-600 text-white"
                            : step.state === "current"
                              ? "bg-[var(--eflow-primary)] text-[var(--eflow-on-primary)]"
                              : step.state === "attention"
                                ? "bg-amber-600 text-white"
                                : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {step.state === "complete" ? "✓" : index + 1}
                      </span>
                      <span
                        className={
                          step.state === "current"
                            ? "font-semibold text-foreground"
                            : step.state === "attention"
                              ? "font-semibold text-amber-800"
                              : step.state === "complete"
                                ? "text-foreground"
                                : "text-muted-foreground"
                        }
                      >
                        {step.label}
                      </span>
                      {index < workflow.steps.length - 1 && (
                        <span className="text-muted-foreground/60" aria-hidden="true">→</span>
                      )}
                    </li>
                  ))}
                </ol>
                <p className="mt-1.5 text-[12px] text-muted-foreground">{workflow.nextAction}</p>
              </div>
            )}
            <LiquidationStageNotice request={request} liquidation={latest}/>
            {["rejected", "leader_changes_requested", "department_changes_requested"].includes(request.status) &&
              (request.departmentDecisionReason || request.leaderDecisionReason || request.approvalReason) && (
                <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-[12px] text-amber-900">
                  <strong>Reviewer feedback: </strong>{request.departmentDecisionReason || request.leaderDecisionReason || request.approvalReason}
                  {request.status === "rejected" && <span className="mt-1 block">This request is closed. Submit a new request after addressing the feedback.</span>}
                </p>
              )}
            {request.reservationExpiresAt &&
              [
                "pending",
                "pending_leader_review",
                "pending_department_approval",
              ].includes(request.status) && (
                <div className="mt-1 text-[12px] text-amber-700">
                  Temporary hold—not approved spending · expires{" "}
                  {formatManilaDate(request.reservationExpiresAt, "—")}
                </div>
              )}
            {[
              "leader_changes_requested",
              "department_changes_requested",
            ].includes(request.status) && (
              <div className="mt-1 text-[12px] text-blue-700">
                No funds are held while this request is waiting for correction.
              </div>
            )}
            {attachments.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {attachments.map((attachment) => (
                  <button
                    key={attachment.id}
                    type="button"
                    onClick={async () => {
                      try {
                        window.open(
                          await createReceiptSignedUrl(attachment.filePath),
                          "_blank",
                          "noopener,noreferrer",
                        );
                      } catch (caught) {
                        toast(
                          readableUiError(caught, "Could not open attachment.", "read"),
                          "error",
                        );
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2 py-1 text-[12px] text-neutral-600"
                  >
                    <FileText size={9} /> {attachment.fileName}
                  </button>
                ))}
              </div>
            )}
            {releases.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {releases.map((release) => (
                  <span
                    key={release.id}
                    className="rounded-md bg-blue-50 px-2 py-1 text-[12px] text-blue-700"
                  >
                    {peso.format(release.amount)} · {formatManilaDate(release.scheduledDate, release.scheduledDate)} ·{" "}
                    {release.acknowledgedAt ? "received" : release.status}
                  </span>
                ))}
              </div>
            )}
            {request.liquidationDueAt &&
              !["settled", "cancelled", "rejected", "expired"].includes(
                request.status,
              ) && (
                <div
                  className={`mt-2 rounded-md px-2 py-1.5 text-[12px] ${liquidationOverdue ? "bg-rose-50 text-rose-700" : "bg-amber-50 text-amber-800"}`}
                >
                  {liquidationOverdue
                    ? "Liquidation is overdue. Submission remains open, but Head approval is required."
                    : `Receipts due ${formatManilaDate(request.liquidationDueAt, "—")} (${data.summary?.liquidationDueDays || 15}-day window).`}
                </div>
              )}
            {latest && (
              <div className="mt-2 rounded-lg bg-neutral-50 p-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-neutral-500">
                  <span>Liquidation {latest.version}</span>
                  <StatusPill status={latest.status} />
                  <span>{peso.format(latest.declaredSpent)} spent</span>
                  <span>{peso.format(latest.returnedAmount)} returned</span>
                </div>
                {latest.status === "changes_requested" && latest.decisionReason && <p className="mt-2 text-[12px] text-amber-900"><strong>Receipt review feedback: </strong>{latest.decisionReason}</p>}
                {latest.receipts.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {latest.receipts.map((receipt) => (
                      <button
                        key={receipt.id}
                        type="button"
                        onClick={async () => {
                          try {
                            window.open(
                              await createReceiptSignedUrl(receipt.filePath),
                              "_blank",
                              "noopener,noreferrer",
                            );
                          } catch (caught) {
                            toast(
                              readableUiError(caught, "Could not open receipt file.", "read"),
                              "error",
                            );
                          }
                        }}
                        className="rounded-md border border-neutral-200 bg-white px-2 py-1 text-[12px] text-neutral-600"
                      >
                        <ReceiptText size={9} className="mr-1 inline" />
                        {receipt.vendor} · {peso.format(receipt.amount)}
                      </button>
                    ))}
                  </div>
                )}
                {latest.returnedAmount > 0 && ["pending_leader_review", "pending_department_settlement"].includes(latest.status) && (
                  <p className="mt-2 rounded-md border border-blue-200 bg-blue-50/70 px-2.5 py-1.5 text-[11.5px] text-blue-950">
                    Includes <strong>{peso.format(latest.returnedAmount)}</strong> unused cash return — Accounting verifies the receipts and returned cash together during settlement.
                  </p>
                )}
              </div>
            )}
            {(canCorrect || canCancel || unacknowledged || canLiquidate || eligibleToLiquidateWhenSubmitted || request.cashRecipientId === currentUserId) && (
              <div className="mt-2 flex flex-wrap justify-end gap-1.5">
                {canCancel && (
                  <button
                    type="button"
                    disabled={safety.pending || busy === request.id}
                    onClick={() => cancel(request)}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-rose-200 px-2 text-[12px] text-rose-700"
                  >
                    <XCircle size={9} /> Cancel
                  </button>
                )}
                {canCorrect && (
                  <button
                    type="button"
                    disabled={!canCorrect}
                    onClick={() => {if(canCorrect)onCorrect(request);}}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 text-[12px] text-amber-800"
                  >
                    <RotateCcw size={9} /> Correct
                  </button>
                )}
                {unacknowledged && (
                  <button
                    type="button"
                    disabled={safety.pending || busy === unacknowledged.id}
                    onClick={() =>
                      void act(
                        unacknowledged.id,
                        () => acknowledgePettyCashRelease(unacknowledged.id),
                        undefined,
                        undefined,
                        "Cash receipt acknowledged.",
                      )
                    }
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-blue-600 px-2 text-[12px] text-white"
                  >
                    <CheckCircle2 size={9} /> Acknowledge cash
                  </button>
                )}
                {!canLiquidate && request.cashRecipientId === currentUserId && (
                  <SavedLiquidationLink actor={currentUserId} orgId={orgId} requestId={request.id} open={() => setLiquidating(request)} />
                )}
                {eligibleToLiquidateWhenSubmitted && !completionSubmitted && (
                  <p
                    role="status"
                    className="mr-auto text-[11.5px] font-medium text-muted-foreground"
                  >
                    {request.subtaskId
                      ? "Send Mark as complete on this subtask first to unlock receipt submission and unused cash return."
                      : "Submit this task as complete first to unlock receipt submission and unused cash return."}
                  </p>
                )}
                {canLiquidate && (
                  <button
                    type="button"
                    onClick={() => setLiquidating(request)}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition hover:bg-primary/90"
                  >
                    <ReceiptText size={10} />{" "}
                    {request.status === "changes_requested"
                      ? "Correct receipts"
                      : "Submit receipts & return cash"}
                  </button>
                )}
              </div>
            )}
          </article>
        );
      })}
      </div>
      {liquidating && (
        <CashLiquidationDialog
          key={`${currentUserId}:${liquidating.id}`}
          request={liquidating}
          orgId={orgId}
          perReceiptLimit={data.summary?.perReceiptLimit || 0}
          liquidationDueDays={data.summary?.liquidationDueDays || 15}
          allowReceiptOverride={Boolean(
            data.summary?.allowReceiptLimitOverride,
          )}
          onClose={() => setLiquidating(undefined)}
          onSaved={async () => {
            await onChanged();
            setLiquidating(undefined);
          }}
        />
      )}
    </div>
  );
}

function SavedLiquidationLink({ actor, orgId, requestId, open }: { actor: string; orgId: string; requestId: string; open: () => void }) {
  const pending = usePendingAction<LiquidationAttempt>(pendingActionKey(actor, 'cash-liquidation', orgId, requestId));
  return pending.value ? <button type="button" className="text-xs underline" onClick={open}>Check saved liquidation</button> : null;
}
