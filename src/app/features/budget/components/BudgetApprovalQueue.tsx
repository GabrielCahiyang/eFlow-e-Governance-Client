import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { formatManilaDate, formatManilaDateTime } from "../../../shared/calendarDisplay";
import { Button } from "@vibe/core";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { Banknote, Check, Clock3, FileCheck2, WalletCards, RotateCcw, X } from "lucide-react";
import {DecisionModal, DecisionResultModal} from '../../../components/ui/DecisionModal';
import { ActionBlockerGroup } from "../../../components/ui/action-blockers";
import { WorkspaceTooltip } from "../../../components/ui/workspace/WorkspaceTooltip";
import { useToast } from "../../../components/ui/Toast";
import { readableUiError } from "../../../shared/userFacingError";
import { useAuth } from "../../../contexts/AuthContext";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { isAdminRole } from "../../../shared/roles";
import { motionTransition } from "../../../shared/motion/motionTokens";
import type { DepartmentBudgetBundle } from "../types";
import type { WorkflowActiveEntityState } from "../../workflows/types";
import {
  advanceWorkflowToken,
  fetchActiveEntityStates,
  WORKFLOWS_CHANGED_EVENT,
} from "../../workflows/services/workflowService";
import { ApprovalStageBadgeButton } from "../../workflows/components/ApprovalJourneyStrip";
import {
  createReceiptSignedUrl,
  authorizeLateLiquidation,
  decidePettyCashLiquidation,
  decidePettyCashLiquidationLeaderReview,
  decidePettyCashLeaderReview,
  decidePettyCashRequest,
  decideWorkBudgetAllocation,
  markPettyCashReleased,
} from "../services/budgetService";
import { BudgetEmpty, StatusPill } from "./budgetUi";
import { formatPeso } from "../../../shared/currency";
import { CashReturnPanel } from "./CashReturnPanel";
import { DEFAULT_BUDGET_PAGE_SIZE, useBudgetPagination } from "../hooks/useBudgetPagination";
import { BudgetPagination } from "./BudgetPagination";
import {
  formatEvidenceCount,
  formatFundingRequestCode,
  getPhilippineCalendarDate,
  isLiquidationLate,
} from "../selectors/cashWorkflowRules";

import { useConfirmation } from "../../../components/ui/useConfirmation";
import { useExplicitDraft } from "../../../shared/useExplicitDraft";
import { requestNavigation } from "../../../shared/navigationGuard";
import {
  financialOutcome,
  recordFinancialOutcome,
  financialFailureIsUncertain,
  financialWriteFeedback,
} from "../financialReceipts";
type RejectionTarget = {
  id: string;
  tokenId?: string;
  kind:
    | "allocation"
    | "request_leader"
    | "request_department"
    | "workflow_return"
    | "workflow_reject"
    | "liquidation_leader"
    | "liquidation_department";
  title: string;
};

const OPEN_CASH_REQUEST_STATUSES = new Set([
  "pending",
  "pending_leader_review",
  "pending_department_approval",
]);

export function BudgetApprovalQueue({
  data,
  onChanged,
  focusRecordId,
  workflowStates: suppliedWorkflowStates,
}: {
  data: DepartmentBudgetBundle;
  onChanged: () => Promise<void>;
  focusRecordId?: string;
  workflowStates?: Record<string, WorkflowActiveEntityState>;
}) {
  const { userProfile, can } = useAuth();
  const { toast } = useToast();
  const currentUserId = userProfile?.id || "";
  const isAdmin = isAdminRole(userProfile?.role);
  const hasPerm = (permission: string) =>
    !isAdmin && typeof can === "function" && can(permission);
  const isHead = !isAdmin && userProfile?.role === "head";
  const canReviewBudget =
    !isAdmin && (isHead || hasPerm("navigation.department_budgets"));
  const canSettle = !isAdmin && hasPerm("accounting.settle_liquidation");
  const canRelease = !isAdmin && hasPerm("accounting.release_cash");
  const hasFinancialOversight =
    !isAdmin &&
    (canReviewBudget ||
      canRelease ||
      canSettle ||
      hasPerm("navigation.accounting_overview"));
  const [liveWorkflowStates, setLiveWorkflowStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const openRequestIdsKey = useMemo(
    () =>
      data.requests
        .filter((item) => OPEN_CASH_REQUEST_STATUSES.has(item.status))
        .map((item) => item.id)
        .sort()
        .join(","),
    [data.requests],
  );
  useEffect(() => {
    if (suppliedWorkflowStates) return;
    const ids = openRequestIdsKey ? openRequestIdsKey.split(",") : [];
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
  }, [openRequestIdsKey, suppliedWorkflowStates]);
  const workflowStates = suppliedWorkflowStates ?? liveWorkflowStates;

  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<"success"|"returned"|"warning"|"error">("success");
  const [rejection, setRejection] = useState<RejectionTarget | null>(null);
  const pendingAllocations = data.allocations.filter(
    (item) =>
      canReviewBudget &&
      item.status === "pending" &&
      item.requestedBy !== currentUserId,
  );
  const pendingRequests = data.requests.filter((item) => {
    if (!OPEN_CASH_REQUEST_STATUSES.has(item.status)) return false;
    const wf = workflowStates[item.id];
    if (wf) {
      if (!isAdmin && wf.tokenId && wf.canAct) return true;
      return hasFinancialOversight && wf.instanceStatus === "in_progress";
    }
    return (
      (canReviewBudget &&
        item.status === "pending_department_approval" &&
        item.requesterId !== currentUserId) ||
      (!isAdmin &&
        item.status === "pending_leader_review" &&
        item.taskLeaderId === currentUserId &&
        item.requesterId !== currentUserId)
    );
  });
  const pendingLiquidations = data.liquidations.filter((item) => {
    const request = data.requests.find(
      (candidate) => candidate.id === item.requestId,
    );
    const lateAuthorization =
      isHead && isLiquidationLate(request, item) && !item.departmentDecidedAt;
    return (
      !isAdmin &&
      (((lateAuthorization || canSettle) &&
        item.status === "pending_department_settlement" &&
        request?.cashRecipientId !== currentUserId &&
        request?.requesterId !== currentUserId &&
        request?.taskLeaderId !== currentUserId) ||
        (item.status === "pending_leader_review" &&
          request?.taskLeaderId === currentUserId &&
          request?.cashRecipientId !== currentUserId))
    );
  });
  const dueReleases = data.releases.filter(
    (item) =>
      canRelease &&
      item.status === "scheduled" &&
      item.scheduledDate <= getPhilippineCalendarDate(),
  );
  const requestById = useMemo(
    () => new Map(data.requests.map((item) => [item.id, item])),
    [data.requests],
  );
  const commitmentById = useMemo(
    () => new Map(data.commitments.map((item) => [item.id, item])),
    [data.commitments],
  );
  const lineById = useMemo(
    () => new Map(data.allocationLines.map((item) => [item.id, item])),
    [data.allocationLines],
  );
  const allocationPagination = useBudgetPagination(pendingAllocations, data.summary?.id || "", DEFAULT_BUDGET_PAGE_SIZE);
  const requestPagination = useBudgetPagination(pendingRequests, data.summary?.id || "", DEFAULT_BUDGET_PAGE_SIZE);
  const liquidationPagination = useBudgetPagination(pendingLiquidations, data.summary?.id || "", DEFAULT_BUDGET_PAGE_SIZE);
  const releasePagination = useBudgetPagination(dueReleases, data.summary?.id || "", DEFAULT_BUDGET_PAGE_SIZE);
  useEffect(() => {
    if (!focusRecordId) return;
    const allocIdx = pendingAllocations.findIndex((item) => item.id === focusRecordId);
    if (allocIdx >= 0) allocationPagination.setPage(Math.floor(allocIdx / allocationPagination.pageSize) + 1);
    const reqIdx = pendingRequests.findIndex((item) => item.id === focusRecordId);
    if (reqIdx >= 0) requestPagination.setPage(Math.floor(reqIdx / requestPagination.pageSize) + 1);
    const liqIdx = pendingLiquidations.findIndex((item) => item.id === focusRecordId);
    if (liqIdx >= 0) liquidationPagination.setPage(Math.floor(liqIdx / liquidationPagination.pageSize) + 1);
    const relIdx = dueReleases.findIndex((item) => item.id === focusRecordId);
    if (relIdx >= 0) releasePagination.setPage(Math.floor(relIdx / releasePagination.pageSize) + 1);
  }, [focusRecordId]);
  useEffect(() => {
    if (!focusRecordId) return;
    const timer = window.setTimeout(
      () =>
        document
          .getElementById(`financial-record-${focusRecordId}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" }),
      120,
    );
    return () => window.clearTimeout(timer);
  }, [focusRecordId]);

  const confirmation = useConfirmation();
  const pending = useRef(false);
  const draft = useExplicitDraft(
    "Financial review",
    false,
    Boolean(busy),
    () => {},
  );
  const act = async (
    id: string,
    operation: () => Promise<void>,
    workflowOverride?: {
      tokenId?: string;
      stageLabel?: string | null;
      roleLabel?: string | null;
      action?: "approve" | "return" | "reject";
    },
  ) => {
    const item = data.liquidations.find((row) => row.id === id);
    const request = data.requests.find(
      (row) => row.id === (item?.requestId || id),
    );
    const key = `approval:${currentUserId}:${id}:${workflowOverride?.tokenId || item?.status || request?.status || "pending"}:${item?.departmentDecidedAt || ""}`;
    if (pending.current) return false;
    if (financialOutcome(key)) {
      setMessageTone("warning");
      setMessage(
        "This decision has a pending, saved or uncertain result. Refresh financial history before continuing.",
      );
      return false;
    }
    pending.current = true;
    draft.pendingRef.current = true;
    setBusy(id);
    setMessage("");
    let submitted = false;
    try {
      if (
        !rejection &&
        !(await confirmation.confirm({
          title:
            item?.status === "pending_leader_review"
              ? "Endorse these receipts?"
              : item && isHead
                ? "Authorize late liquidation package?"
                : item
                  ? "Record this settlement?"
                  : dueReleases.some((row) => row.id === id)
                    ? "Record this cash release?"
                    : workflowOverride?.stageLabel
                      ? `Approve "${workflowOverride.stageLabel}"?`
                      : request?.status === "pending_leader_review"
                        ? "Endorse this cash request?"
                        : "Approve this request?",
          description: `Are you sure? ${request?.cashRecipientName || request?.requesterName || "Authorized work"} · ${request?.taskTitle || id}. ${item ? `${item.liquidationNumber || item.id} · version ${item.version} · expense ${formatPeso(item.declaredSpent)} · returned ${formatPeso(item.returnedAmount)} · ${formatEvidenceCount(item.receipts.length)}. ${item.status === "pending_leader_review" ? "This endorses the receipts. Independent Accounting settlement remains separate." : isHead ? "Head authorization permits a separate independent Accounting settlement. This does not settle the advance." : "Independent Accounting settlement records a balanced posting."}` : workflowOverride?.stageLabel ? `Advances this request through ${workflowOverride.stageLabel}${workflowOverride.roleLabel ? ` (${workflowOverride.roleLabel})` : ""}. Existing funding, independent-person and release limits remain in force.` : "Existing funding, independent-person and release limits remain in force."}`,
          actionLabel:
            item?.status === "pending_leader_review"
              ? "Yes, endorse"
              : item && isHead
                ? "Yes, authorize"
                : item
                  ? "Yes, record settlement"
                  : dueReleases.some((row) => row.id === id)
                    ? "Yes, record release"
                    : !workflowOverride?.stageLabel && request?.status === "pending_leader_review"
                      ? "Yes, endorse"
                      : "Yes, approve",
          tone: "approve",
        }))
      )
        return false;
      submitted = true;
      await operation();
      recordFinancialOutcome(key, "saved");
      setRejection(null);
      const code = item?.liquidationNumber || (request ? formatFundingRequestCode(request.requestNumber) : id);
      const summary = `${rejection ? "Returned to requester" : "Decision saved"} · ${code}.`;
      try {
        await onChanged();
        setMessage("");
        toast(summary, rejection ? "warning" : "success");
      } catch {
        setMessageTone("warning");
        setMessage(`${summary} Your decision was saved. Check the latest status before making another decision.`);
      }
      return true;
    } catch (error) {
      const uncertain = submitted && financialFailureIsUncertain(error);
      setMessageTone(uncertain ? "warning" : "error");
      if (!financialOutcome(key) && uncertain)
        recordFinancialOutcome(key, "uncertain");
      setMessage(financialWriteFeedback(error, {
        outcome: financialOutcome(key), submitted, action: 'Your decision', record: 'financial history',
      }));
      return false;
    } finally {
      pending.current = false;
      draft.pendingRef.current = false;
      setBusy("");
    }
  };

  const confirmRejection = async (reason: string) => {
    if (!rejection) return;
    if (
      (rejection.kind === "workflow_return" || rejection.kind === "workflow_reject") &&
      rejection.tokenId
    ) {
      const action = rejection.kind === "workflow_return" ? "return" : "reject";
      const tokenId = rejection.tokenId;
      if (
        await act(
          rejection.id,
          async () => {
            await advanceWorkflowToken(tokenId, action, reason);
          },
          { tokenId, action },
        )
      ) {
        setRejection(null);
      }
      return;
    }
    const operation =
      rejection.kind === "allocation"
        ? () => decideWorkBudgetAllocation(rejection.id, false, reason)
        : rejection.kind === "request_leader"
          ? () => decidePettyCashLeaderReview(rejection.id, false, reason)
          : rejection.kind === "request_department"
            ? () => decidePettyCashRequest(rejection.id, false, reason)
            : rejection.kind === "liquidation_leader"
              ? () =>
                  decidePettyCashLiquidationLeaderReview(
                    rejection.id,
                    false,
                    reason,
                  )
              : () =>
                  isHead
                    ? authorizeLateLiquidation(rejection.id, false, reason)
                    : decidePettyCashLiquidation(rejection.id, false, reason);
    if (await act(rejection.id, operation)) setRejection(null);
  };

  const openReceiptFile = async (filePath: string) => {
    try {
      window.open(
        await createReceiptSignedUrl(filePath),
        "_blank",
        "noopener,noreferrer",
      );
    } catch (caught) {
      toast(readableUiError(caught, "Could not open receipt file.", "read"), "error");
    }
  };
  const anyBusy = Boolean(busy);

  const resultDialog = message && !rejection && (messageTone === "error" || messageTone === "warning") && <DecisionResultModal title={messageTone === 'warning' ? 'Check the latest status' : 'Could not save this decision'} message={message} tone={messageTone} onClose={() => setMessage('')} onCheck={() => { void onChanged().then(() => setMessage('')).catch(() => { setMessageTone('error'); setMessage('Could not load the latest status. Please try again.'); }); }} />;

  if (
    !pendingAllocations.length &&
    !pendingRequests.length &&
    !pendingLiquidations.length &&
    !dueReleases.length
  ) {
    return (
      <div className="space-y-4">
        {confirmation.dialog}
        {resultDialog}
        <BudgetEmpty
          illustration="complete"
          title="Approval inbox is clear"
          description="New task-linked cash requests, release actions, and receipt settlements will appear here."
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {confirmation.dialog}
      {resultDialog}

      {pendingAllocations.length > 0 && (
        <QueueSection
          icon={<WalletCards size={14} />}
          title="Legacy subtask allocation proposals"
          count={pendingAllocations.length}
          footer={
            <BudgetPagination
              page={allocationPagination.page}
              pageSize={allocationPagination.pageSize}
              totalItems={allocationPagination.totalItems}
              visibleCount={allocationPagination.pageItems.length}
              noun="allocation"
              onPageChange={allocationPagination.setPage}
              onPageSizeChange={allocationPagination.setPageSize}
            />
          }
        >
          {allocationPagination.pageItems.map((item) => (
            <QueueRow
              key={item.id}
              recordId={item.id}
              focused={focusRecordId === item.id}
              title={item.reason}
              meta={`Requested allocation · ${formatPeso(item.amount)}`}
              status={item.status}
              actions={
                <DecisionButtons
                  busy={busy === item.id}
                  anyBusy={anyBusy}
                  onApprove={() =>
                    void act(item.id, () =>
                      decideWorkBudgetAllocation(
                        item.id,
                        true,
                        "Approved for the assigned work",
                      ),
                    )
                  }
                  onReject={() => {
                    setMessage('');
                    setRejection({
                      id: item.id,
                      kind: "allocation",
                      title: "Decline subtask budget",
                    });
                  }}
                />
              }
            />
          ))}
        </QueueSection>
      )}

      {pendingRequests.length > 0 && (
        <QueueSection
          icon={<WalletCards size={14} />}
          title="Task-linked cash requests"
          count={pendingRequests.length}
          footer={
            <BudgetPagination
              page={requestPagination.page}
              pageSize={requestPagination.pageSize}
              totalItems={requestPagination.totalItems}
              visibleCount={requestPagination.pageItems.length}
              noun="request"
              onPageChange={requestPagination.setPage}
              onPageSizeChange={requestPagination.setPageSize}
            />
          }
        >
          {requestPagination.pageItems.map((item) => {
            const line = item.allocationLineId
              ? lineById.get(item.allocationLineId)
              : undefined;
            const attachments = data.requestAttachments.filter(
              (attachment) => attachment.requestId === item.id,
            );
            const hierarchy = [
              commitmentById.get(item.commitmentId)?.title,
              item.taskTitle,
              item.subtaskTitle,
            ]
              .filter(Boolean)
              .join(" → ");
            const wf = workflowStates[item.id] ?? null;
            const hasActiveWorkflow = Boolean(wf);
            const canActOnWorkflow = Boolean(!isAdmin && wf?.tokenId && wf.canAct);
            const isLeaderReview = !hasActiveWorkflow && item.status === "pending_leader_review";
            const stageLabel = wf?.nodeLabel || (isLeaderReview ? "Task Lead endorsement" : "Approval review");
            const dueLabel = wf?.dueAt ? formatManilaDateTime(wf.dueAt, "") : "";
            const showQuorum = Boolean(
              wf && wf.approvalPolicy === "all_in_scope" && wf.approvalsRequired > 1,
            );
            const workflowBadges = hasActiveWorkflow ? (
              <>
                {wf?.instanceId && typeof ApprovalStageBadgeButton === "function" ? (
                  <ApprovalStageBadgeButton
                    entityType="petty_cash_request"
                    entityId={item.id}
                    entityTitle={`FR-${String(item.requestNumber).padStart(5, "0")} · ${hierarchy || item.purpose}`}
                    workflowState={wf}
                  />
                ) : wf?.nodeLabel ? (
                  <span className="inline-flex items-center rounded-[5px] border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                    {wf.nodeLabel}
                  </span>
                ) : null}
                {wf?.targetRoleLabel && (
                  <span className="inline-flex items-center rounded-[5px] border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-foreground">
                    {wf.targetRoleLabel}
                  </span>
                )}
                {showQuorum && wf && (
                  <span className="inline-flex items-center rounded-[5px] border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-blue-800">
                    {wf.approvalsRecorded} of {wf.approvalsRequired} approved
                  </span>
                )}
                {dueLabel && (
                  <span className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                    <Clock3 size={11} aria-hidden="true" />
                    Due {dueLabel}
                  </span>
                )}
              </>
            ) : undefined;
            const approveLabel = isLeaderReview ? "Endorse" : "Approve";

            return (
              <QueueRow
                key={item.id}
                recordId={item.id}
                focused={focusRecordId === item.id}
                title={`FR-${String(item.requestNumber).padStart(5, "0")} · ${hierarchy || "Funded work"}`}
                meta={`${item.requesterName || "Member"} · ${item.purpose} · ${formatPeso(item.requestedAmount)} · ${stageLabel}${wf?.targetRoleLabel ? ` (${wf.targetRoleLabel})` : ""}${line ? ` · ${line.category} / ${line.particular} / ${line.fundSource}` : ""}`}
                status={item.status}
                hideStatusPill={Boolean(wf?.nodeLabel)}
                badges={workflowBadges}
                details={
                  attachments.length ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {attachments.map((attachment) => (
                        <button
                          key={attachment.id}
                          type="button"
                          onClick={() => void openReceiptFile(attachment.filePath)}
                          className="rounded-md border border-neutral-200 bg-white px-2 py-1 text-[8.8px] text-neutral-600"
                        >
                          {attachment.fileName}
                        </button>
                      ))}
                    </div>
                  ) : undefined
                }
                actions={
                  hasActiveWorkflow ? (
                    canActOnWorkflow && wf?.tokenId ? (
                      <DecisionButtons
                        busy={busy === item.id}
                        anyBusy={anyBusy}
                        approveLabel="Approve"
                        showReject={wf.canReject}
                        onReturn={
                          wf.canReturn
                            ? () => {
                                setMessage("");
                                setRejection({
                                  id: item.id,
                                  tokenId: wf.tokenId!,
                                  kind: "workflow_return",
                                  title: "Return cash request for correction",
                                });
                              }
                            : undefined
                        }
                        onApprove={() =>
                          void act(
                            item.id,
                            async () => {
                              await advanceWorkflowToken(wf.tokenId!, "approve", "Approved");
                            },
                            {
                              tokenId: wf.tokenId!,
                              stageLabel: wf.nodeLabel,
                              roleLabel: wf.targetRoleLabel,
                              action: "approve",
                            },
                          )
                        }
                        onReject={() => {
                          setMessage("");
                          setRejection({
                            id: item.id,
                            tokenId: wf.tokenId!,
                            kind: "workflow_reject",
                            title: "Decline cash request",
                          });
                        }}
                      />
                    ) : (
                      <span className="inline-flex items-center rounded-[5px] border border-border bg-muted/50 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                        Waiting on: {wf?.nodeLabel || "Approval"}
                        {wf?.currentAssignees && wf.currentAssignees.length > 0
                          ? ` (${wf.currentAssignees.join(", ")})`
                          : wf?.targetRoleLabel
                            ? ` (${wf.targetRoleLabel})`
                            : ""}
                      </span>
                    )
                  ) : (
                    <DecisionButtons
                      busy={busy === item.id}
                      anyBusy={anyBusy}
                      approveLabel={approveLabel}
                      onApprove={() =>
                        void act(item.id, () =>
                          isLeaderReview
                            ? decidePettyCashLeaderReview(
                                item.id,
                                true,
                                "Endorsed for approval",
                              )
                            : decidePettyCashRequest(
                                item.id,
                                true,
                                "Approved",
                              ),
                        )
                      }
                      onReject={() => {
                        setMessage("");
                        setRejection({
                          id: item.id,
                          kind: isLeaderReview
                            ? "request_leader"
                            : "request_department",
                          title: isLeaderReview
                            ? "Return cash request"
                            : "Decline cash request",
                        });
                      }}
                    />
                  )
                }
              />
            );
          })}
        </QueueSection>
      )}

      {pendingLiquidations.length > 0 && (
        <QueueSection
          icon={<FileCheck2 size={14} />}
          title="Receipt liquidations"
          count={pendingLiquidations.length}
          footer={
            <BudgetPagination
              page={liquidationPagination.page}
              pageSize={liquidationPagination.pageSize}
              totalItems={liquidationPagination.totalItems}
              visibleCount={liquidationPagination.pageItems.length}
              noun="liquidation"
              onPageChange={liquidationPagination.setPage}
              onPageSizeChange={liquidationPagination.setPageSize}
            />
          }
        >
          {liquidationPagination.pageItems.map((item) => {
            const request = requestById.get(item.requestId);
            const late = isLiquidationLate(request, item);
            const needsHead =
              late &&
              !item.departmentDecidedAt &&
              item.status === "pending_department_settlement";
            return (
              <div
                id={`financial-record-${item.id}`}
                key={item.id}
                className={`border-b border-neutral-100 p-4 last:border-0 ${focusRecordId === item.id ? "bg-blue-50 ring-1 ring-inset ring-blue-200" : ""}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="text-[11.5px] font-medium text-neutral-900">
                      {request &&
                        `FR-${String(request.requestNumber).padStart(5, "0")} · `}
                      {[
                        request
                          ? commitmentById.get(request.commitmentId)?.title
                          : undefined,
                        request?.taskTitle,
                        request?.subtaskTitle,
                      ]
                        .filter(Boolean)
                        .join(" → ") || "Cash liquidation"}
                    </div>
                    <div className="mt-1 text-[10px] text-neutral-500">
                      {request?.requesterName} · spent{" "}
                      {formatPeso(item.declaredSpent)} · return{" "}
                      {formatPeso(item.returnedAmount)}
                    </div>
                    {late && (
                      <div className="mt-1 inline-flex rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700">
                        Submitted after the liquidation deadline · Head approval
                        required
                      </div>
                    )}
                    <div className="mt-1 text-[10px] text-neutral-600">
                      {item.note}
                    </div>
                  </div>
                  <DecisionButtons
                    busy={busy === item.id}
                    anyBusy={anyBusy}
                    approveDisabled={needsHead && !isHead}
                    approveDisabledReason={
                      needsHead && !isHead
                        ? "Late liquidations require Office Head authorization before Accounting can settle."
                        : undefined
                    }
                    approveLabel={
                      item.status === "pending_leader_review"
                        ? "Submit to Accounting"
                        : needsHead
                          ? "Approve late liquidation"
                          : "Settle liquidation"
                    }
                    onApprove={() =>
                      void act(item.id, async () => {
                        if (item.status === "pending_leader_review") {
                          await decidePettyCashLiquidationLeaderReview(
                            item.id,
                            true,
                            "Receipts endorsed for office settlement",
                          );
                          return;
                        }
                        if (needsHead && isHead) {
                          await authorizeLateLiquidation(
                            item.id,
                            true,
                            "Late package authorized for independent accounting settlement",
                          );
                          return;
                        }
                        await decidePettyCashLiquidation(
                          item.id,
                          true,
                          "Receipts verified and settled",
                        );
                      })
                    }
                    onReject={() => {
                      setMessage('');
                    setRejection({
                        id: item.id,
                        kind:
                          item.status === "pending_leader_review"
                            ? "liquidation_leader"
                            : "liquidation_department",
                        title: "Request receipt corrections",
                      });
                    }}
                  />
                </div>
                <CashReturnPanel
                  liquidationId={item.id}
                  rootId={request?.taskId}
                  version={item.version}
                  amount={item.returnedAmount}
                  onSaved={onChanged}
                />
                <div className="mt-3 flex flex-wrap gap-2">
                  {item.receipts.map((receipt) => (
                    <button
                      key={receipt.id}
                      onClick={() => void openReceiptFile(receipt.filePath)}
                      className="rounded-lg border border-neutral-200 bg-neutral-50 px-2.5 py-2 text-left text-[9.5px] text-neutral-600 hover:border-neutral-300"
                    >
                      <strong>{receipt.vendor}</strong> ·{" "}
                      {formatPeso(receipt.amount)}
                      <br />
                      {receipt.fileName}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </QueueSection>
      )}

      {dueReleases.length > 0 && (
        <QueueSection
          icon={<Banknote size={14} />}
          title="Cash releases due"
          count={dueReleases.length}
          footer={
            <BudgetPagination
              page={releasePagination.page}
              pageSize={releasePagination.pageSize}
              totalItems={releasePagination.totalItems}
              visibleCount={releasePagination.pageItems.length}
              noun="release"
              onPageChange={releasePagination.setPage}
              onPageSizeChange={releasePagination.setPageSize}
            />
          }
        >
          {releasePagination.pageItems.map((release) => {
            const request = requestById.get(release.requestId);
            return (
              <QueueRow
                key={release.id}
                recordId={release.id}
                focused={focusRecordId === release.id}
                title={`FR-${String(request?.requestNumber || 0).padStart(5, "0")} · ${[request ? commitmentById.get(request.commitmentId)?.title : undefined, request?.taskTitle, request?.subtaskTitle].filter(Boolean).join(" → ") || "Funded work"}`}
                meta={`${formatManilaDate(release.scheduledDate, release.scheduledDate)} · recipient ${request?.cashRecipientName || request?.requesterName || "Member"} · ${formatPeso(release.amount)}`}
                status={release.status}
                actions={
                  <button
                    disabled={anyBusy}
                    onClick={() =>
                      void act(release.id, () =>
                        markPettyCashReleased(release.id),
                      )
                    }
                    className="inline-flex h-8 items-center gap-1 rounded-lg bg-emerald-700 px-3 text-[9.5px] text-white disabled:opacity-40"
                  >
                    <Check size={11} /> Record release
                  </button>
                }
              />
            );
          })}
        </QueueSection>
      )}

      {rejection && (
        <RejectionDialog
          title={rejection.title}
          error={message}
          busy={busy === rejection.id}
          onClose={() => {setRejection(null);setMessage('');}}
          onConfirm={confirmRejection}
        />
      )}
    </div>
  );
}

function QueueSection({
  icon,
  title,
  count,
  children,
  action,
  footer,
}: {
  icon: ReactNode;
  title: string;
  count: number;
  children: ReactNode;
  action?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-[10px] border border-border bg-card">
      <header className="eflow-budget-section-heading border-b bg-muted">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-primary">{icon}</span>
          <h3>{title}</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {action}
          <span className="rounded-[5px] border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-amber-800">
            {count}
          </span>
        </div>
      </header>
      <div className="divide-y divide-border/70">
        <AnimatePresence initial={false} mode="popLayout">
          {children}
        </AnimatePresence>
      </div>
      {footer}
    </section>
  );
}

const QueueRow = forwardRef<HTMLDivElement, {
  recordId: string;
  title: string;
  meta: string;
  status: string;
  actions: ReactNode;
  details?: ReactNode;
  focused?: boolean;
  hideStatusPill?: boolean;
  badges?: ReactNode;
}>(function QueueRow({
  recordId,
  title,
  meta,
  status,
  actions,
  details,
  focused = false,
  hideStatusPill = false,
  badges,
}, ref) {
  return (
    <m.div
      ref={ref}
      id={`financial-record-${recordId}`}
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={motionTransition.productive}
      className={`eflow-budget-queue-row ${focused ? "bg-accent ring-1 ring-inset ring-primary/25" : ""}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <div className="break-words text-sm font-semibold text-foreground">
            {title}
          </div>
          {!hideStatusPill && <StatusPill status={status} />}
          {badges}
        </div>
        <div className="mt-1 break-words text-xs text-muted-foreground">{meta}</div>
        {details}
      </div>
      {actions}
    </m.div>
  );
});

function DecisionButtons({
  busy,
  anyBusy = false,
  onApprove,
  onReturn,
  onReject,
  showReject = true,
  approveLabel = "Approve",
  approveDisabled = false,
  approveDisabledReason,
  rejectTooltip = "Decline or return this item with a required reason.",
}: {
  busy: boolean;
  anyBusy?: boolean;
  onApprove: () => void;
  onReturn?: () => void;
  onReject: () => void;
  showReject?: boolean;
  approveLabel?: string;
  approveDisabled?: boolean;
  approveDisabledReason?: string;
  rejectTooltip?: string;
}) {
  const isDisabled = busy || anyBusy;
  const rejectTip = !isDisabled ? rejectTooltip : "";
  const approveBlockers =
    !isDisabled && approveDisabled
      ? [approveDisabledReason || "This approval action is currently unavailable."]
      : [];

  return (
    <div className="flex flex-wrap items-center gap-2">
      {onReturn && (
        <WorkspaceTooltip content={!isDisabled ? "Return this request for correction with a required reason." : ""} disabled={isDisabled}>
          <span className="inline-flex">
            <Button
              kind="tertiary"
              className="!text-[var(--eflow-warning-text)] !bg-[var(--eflow-warning-bg)]"
              size="small"
              disabled={isDisabled}
              onClick={onReturn}
            >
              <RotateCcw size={11} className="mr-1" />
              Return
            </Button>
          </span>
        </WorkspaceTooltip>
      )}
      {showReject && (
        <WorkspaceTooltip content={rejectTip} disabled={!rejectTip}>
          <span className="inline-flex">
            <Button
              kind="tertiary"
              className="!text-[var(--eflow-warning-text)] !bg-[var(--eflow-warning-bg)]"
              size="small"
              disabled={isDisabled}
              onClick={onReject}
            >
              {onReturn ? <X size={11} className="mr-1" /> : <RotateCcw size={11} className="mr-1" />}
              Decline
            </Button>
          </span>
        </WorkspaceTooltip>
      )}
      <ActionBlockerGroup
        actionLabel={approveLabel}
        blockers={approveBlockers}
        busy={isDisabled}
        size="sm"
      >
          <Button
            kind="primary"
            size="small"
            disabled={isDisabled || approveDisabled}
            loading={busy}
            onClick={onApprove}
          >
            <Check size={11} className="mr-1" />
            {approveLabel}
          </Button>
      </ActionBlockerGroup>
    </div>
  );
}

function RejectionDialog({
  title,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  title: string;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  useExplicitDraft("Financial decision reason", Boolean(reason.trim()), busy, () => setReason(""));
  const changes = /correction|changes|return/i.test(title);
  return (
    <DecisionModal
      title={title}
      description="Are you sure? Add a reason so the requester knows what to change."
      decision={changes ? "changes" : "reject"}
      reason={reason}
      onReasonChange={setReason}
      reasonLabel="Reason or required correction"
      requireReason
      minReasonLength={5}
      maxReasonLength={INPUT_LIMITS.REASON}
      busy={busy}
      error={error}
      onCancel={() => {
        if (!busy) void requestNavigation(onClose);
      }}
      onConfirm={() => void onConfirm(reason.trim())}
    />
  );
}
