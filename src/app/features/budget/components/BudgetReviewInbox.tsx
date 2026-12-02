import { useEffect, useMemo, useState, type ReactNode } from "react";
import { readableUiError } from '../../../shared/userFacingError';
import { CheckCircle2, Inbox, ReceiptText } from "lucide-react";
import { useAuth } from "../../../contexts/AuthContext";
import { isAdminRole } from "../../../shared/roles";
import { PageHeader } from "../../../components/workflow/primitives";
import { WorkspaceLoadingSkeleton } from "../../../components/workflow/WorkspaceLoadingSkeleton";
import { useDepartmentBudget } from "../hooks/useDepartmentBudget";
import { BudgetApprovalQueue } from "./BudgetApprovalQueue";
import { ProjectFundingCertificationQueue } from "./ProjectFundingCertificationQueue";
import { BudgetCard, BudgetEmpty } from "./budgetUi";
import { FiscalYearControl } from "./FiscalYearControl";
import { getCurrentFiscalYear } from "../constants";
import type { NotificationNavigationIntent } from "../../notifications";
import type { CashReviewFocus } from "../types";
import type { WorkflowActiveEntityState } from "../../workflows/types";
import {
  fetchActiveEntityStates,
  WORKFLOWS_CHANGED_EVENT,
} from "../../workflows/services/workflowService";
import { isLiquidationLate } from "../selectors/cashWorkflowRules";
import { IndependentReviewQueueContents } from './IndependentReviewQueue';
import { useIndependentReviews } from '../hooks/useIndependentReviews';
import { getLiquidationFiscalYear, independentReviewAllowsPosting, needsLeadershipReview } from '../services/independentReviewService';
import { getPhilippineCalendarDate } from '../../../shared/calendarDates';

const OPEN_CASH_REQUEST_STATUSES = new Set([
  "pending",
  "pending_leader_review",
  "pending_department_approval",
]);

function BudgetReviewInboxSkeleton() {
  const pulse = "animate-pulse rounded bg-neutral-200/80";
  return (
    <WorkspaceLoadingSkeleton
      label="Loading financial approvals…"
      className="space-y-4"
    >
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-hidden="true">
        {["Allocation proposals", "Cash requests", "Receipt packages", "Cash releases"].map((label) => (
          <div key={label} className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-neutral-500">{label}</span>
              <span className={`h-4 w-4 rounded ${pulse}`} />
            </div>
            <span className={`block h-7 w-12 ${pulse}`} />
            <span className={`block h-3 w-32 ${pulse}`} />
          </div>
        ))}
      </div>
      {[0, 1].map((panel) => (
        <div key={panel} aria-hidden="true" className="rounded-2xl border border-neutral-200 bg-white p-5 shadow-sm space-y-3">
          <div className="flex items-center justify-between border-b border-neutral-100 pb-3">
            <div className="space-y-1.5">
              <span className={`block h-4 w-48 ${pulse}`} />
              <span className={`block h-3 w-72 ${pulse}`} />
            </div>
            <span className={`h-6 w-20 rounded-[5px] ${pulse}`} />
          </div>
          <div className="divide-y divide-neutral-100">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="space-y-1.5 flex-1 min-w-[200px]">
                  <span className={`block h-4 w-2/5 ${pulse}`} />
                  <span className={`block h-3 w-3/5 ${pulse}`} />
                </div>
                <span className={`h-5 w-24 ${pulse}`} />
                <div className="flex gap-2">
                  <span className={`h-8 w-20 rounded-lg ${pulse}`} />
                  <span className={`h-8 w-20 rounded-lg ${pulse}`} />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </WorkspaceLoadingSkeleton>
  );
}

export function BudgetReviewInbox({
  actions,
  embedded = false,
  focus,
  cashReviewFocus,
  scope = "department",
}: {
  actions?: ReactNode;
  focus?: NotificationNavigationIntent | null;
  cashReviewFocus?: CashReviewFocus | null;
  scope?: "department" | "leading";
  embedded?: boolean;
}) {
  const { userProfile, can } = useAuth();
  const orgId = cashReviewFocus?.orgId || userProfile?.org_id || userProfile?.departmentId || "";
  const [fiscalYear, setFiscalYear] = useState(cashReviewFocus?.fiscalYear || getCurrentFiscalYear());
  const staffingFocus = focus?.financialRecordType === 'settlement_staffing' ? focus.financialRecordId : undefined;
  const focusKey = staffingFocus && orgId ? `${focus?.notificationId}:${orgId}:${staffingFocus}` : '';
  const [focusYear, setFocusYear] = useState<{ key: string; error?: string }>();
  const resolvingFocus = Boolean(focusKey && focusYear?.key !== focusKey);
  useEffect(() => {
    if (!focusKey || !staffingFocus) return;
    let active = true;
    void getLiquidationFiscalYear(staffingFocus, orgId).then(year => {
      if (active) { setFiscalYear(year); setFocusYear({ key: focusKey }); }
    }).catch(error => { if (active) setFocusYear({ key: focusKey, error: readableUiError(error, 'We couldn’t find the fiscal year for this review.', 'read') }); });
    return () => { active = false; };
  }, [focusKey, staffingFocus, orgId]);
  const budget = useDepartmentBudget(resolvingFocus ? '' : orgId, fiscalYear);
  const independent = useIndependentReviews(budget);
  const currentUserId = userProfile?.id || "";
  const isAdmin = isAdminRole(userProfile?.role);
  const hasPerm = (permission: string) =>
    !isAdmin && typeof can === "function" && can(permission);
  const isHead = !isAdmin && userProfile?.role === "head";
  const canReviewBudget =
    !isAdmin && (isHead || hasPerm("navigation.department_budgets"));
  const canSettle = !isAdmin && hasPerm("accounting.settle_liquidation");
  const canRelease = !isAdmin && hasPerm("accounting.release_cash");

  const [workflowStates, setWorkflowStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const openRequestIdsKey = useMemo(
    () =>
      budget.requests
        .filter((item) => OPEN_CASH_REQUEST_STATUSES.has(item.status))
        .map((item) => item.id)
        .sort()
        .join(","),
    [budget.requests],
  );
  useEffect(() => {
    const ids = openRequestIdsKey ? openRequestIdsKey.split(",") : [];
    if (!ids.length) {
      setWorkflowStates({});
      return;
    }
    let active = true;
    const loadStates = () => {
      void fetchActiveEntityStates("petty_cash_request", ids)
        .then((states) => {
          if (active) setWorkflowStates(states);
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
  }, [openRequestIdsKey]);

  const counts = useMemo(() => ({
    allocations: budget.allocations.filter((item) => canReviewBudget && item.status === "pending" && item.requestedBy !== currentUserId).length,
    requests: budget.requests.filter((item) => {
      if (!OPEN_CASH_REQUEST_STATUSES.has(item.status)) return false;
      const wf = workflowStates[item.id];
      if (wf) return !isAdmin && Boolean(wf.tokenId && wf.canAct);
      return (
        (canReviewBudget && item.status === "pending_department_approval" && item.requesterId !== currentUserId) ||
        (!isAdmin && item.status === "pending_leader_review" && item.taskLeaderId === currentUserId && item.requesterId !== currentUserId)
      );
    }).length,
    liquidations: budget.liquidations.filter((item) => {
      if (isAdmin) return false;
      const request = budget.requests.find((candidate) => candidate.id === item.requestId);
      const lateAuthorization = isHead && isLiquidationLate(request, item) && !item.departmentDecidedAt;
      const review = independent.contexts[item.id];
      if (item.status === 'pending_department_settlement') {
        if (needsLeadershipReview(review)) return true;
        const canPost = canSettle && review && independentReviewAllowsPosting(review, currentUserId) && (!isLiquidationLate(request, item) || Boolean(item.departmentDecidedAt));
        return Boolean(request && (lateAuthorization || canPost) && ![request.cashRecipientId, request.requesterId, request.taskLeaderId].includes(currentUserId));
      }
      return item.status === 'pending_leader_review' && request?.taskLeaderId === currentUserId && request?.cashRecipientId !== currentUserId;
    }).length,
    releases: budget.releases.filter((item) => canRelease && item.status === "scheduled" && item.scheduledDate <= getPhilippineCalendarDate()).length,
  }), [budget.allocations, budget.liquidations, budget.releases, budget.requests, currentUserId, canReviewBudget, isHead, isAdmin, canRelease, canSettle, independent.contexts, workflowStates]);
  const total = counts.allocations + counts.requests + counts.liquidations + counts.releases;
  const waitingForAccounting = Object.values(independent.contexts).filter(review => review.eligibleSettlers === 0 && !needsLeadershipReview(review)).length;

  return (
    <div className={embedded ? "space-y-4" : "min-h-full p-4 sm:p-8"}>
      {!embedded && <PageHeader
        eyebrow={scope === "leading" ? "Leader Workspace · Financial Reviews" : "Office · Reviews"}
        title="Financial Approvals"
        subtitle={scope === "leading" ? "Endorse cash requests and receipt packages from contributors on work you lead." : "Approve project cash requests, approve releases with Accounting, and settle verified receipts from one review inbox."}
        actions={(
          <div className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-2">
            {actions}
            <FiscalYearControl value={fiscalYear} onChange={setFiscalYear} compact />
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[12px] text-amber-700">
              <Inbox size={14} /> {total} awaiting review
            </div>
          </div>
        )}
      />}

      {embedded && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-neutral-200 bg-white p-3 shadow-sm">
        <div><div className="text-[14px] font-semibold text-neutral-900">Financial approvals</div><div className="text-[12px] text-neutral-500">Task-linked cash requests, releases, and receipt settlements.</div></div>
        <div className="flex items-center gap-2"><FiscalYearControl value={fiscalYear} onChange={setFiscalYear} compact /><div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[12px] text-amber-700"><Inbox size={14} /> {total} awaiting review</div></div>
      </div>}

      {focusYear && focusYear.key === focusKey && focusYear.error && <p role="alert" className="text-sm text-destructive">{focusYear.error}</p>}
      {!isAdmin && orgId && (
        <ProjectFundingCertificationQueue
          orgId={orgId}
          focusProjectId={focus?.financialRecordType === "project_funding" ? focus.projectId : undefined}
          focusRequestId={focus?.financialRecordType === "project_funding" ? focus.financialRecordId : undefined}
          onChanged={budget.refresh}
        />
      )}
      {resolvingFocus || budget.loading ? (
        <BudgetReviewInboxSkeleton />
      ) : budget.error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-[11px] text-rose-700">{readableUiError(budget.error, 'We couldn’t load the budget reviews.', 'read')}</div>
      ) : !budget.summary ? (
        <BudgetEmpty title={`No ${fiscalYear} office budget`} description="Create and lock the annual office budget before contributors can request task funding." />
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <BudgetCard label="Allocation proposals" value={String(counts.allocations)} note="Task Leader requests" icon={<ReceiptText size={15} />} tone={counts.allocations ? "warn" : "good"} />
            <BudgetCard label="Cash requests" value={String(counts.requests)} note="Task-linked requests" icon={<Inbox size={15} />} tone={counts.requests ? "warn" : "good"} />
            <BudgetCard label="Receipt packages" value={String(counts.liquidations)} note={waitingForAccounting ? `${waitingForAccounting} waiting for an eligible Accounting Officer` : 'Liquidations to verify'} icon={<CheckCircle2 size={15} />} tone={counts.liquidations ? "warn" : "good"} />
            <BudgetCard label="Cash releases" value={String(counts.releases)} note="Scheduled tranches due" icon={<ReceiptText size={15} />} tone={counts.releases ? "warn" : "good"} />
          </div>
          <IndependentReviewQueueContents data={budget} onChanged={budget.refresh} focusRecordId={staffingFocus || (cashReviewFocus?.independentReview ? cashReviewFocus.recordId : undefined)} independent={independent} />
          <BudgetApprovalQueue
            data={budget}
            onChanged={budget.refresh}
            workflowStates={workflowStates}
            focusRecordId={cashReviewFocus?.independentReview ? undefined : cashReviewFocus?.recordId || (staffingFocus ? undefined : focus?.financialRecordId)}
          />
        </div>
      )}
    </div>
  );
}
