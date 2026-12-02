import {BudgetReleaseCalendar} from './BudgetReleaseCalendar';
import { readableUiError } from '../../../shared/userFacingError';
import { formatManilaDateTime } from '../../../shared/calendarDisplay';
import { Button as VibeButton } from "@vibe/core";
import { useState, useEffect } from "react";
import {
  AlertTriangle,
} from "lucide-react";
import { useAuth } from "../../../contexts/AuthContext";
import { isAdminRole } from "../../../shared/roles";
import { useTasks } from "../../../hooks/useFirebaseData";
import { useDepartmentBudget } from "../hooks/useDepartmentBudget";
import { getBudgetUtilizationSignal } from "../selectors/budgetSelectors";
import { AnnualBudgetSetup } from "./AnnualBudgetSetup";
import { BudgetApprovalQueue } from "./BudgetApprovalQueue";
import { ProjectFundingCertificationQueue } from "./ProjectFundingCertificationQueue";
import { IndependentReviewQueue } from './IndependentReviewQueue';
import { BudgetEmpty } from "./budgetUi";
import { FiscalYearControl } from "./FiscalYearControl";
import { BudgetFundingHierarchy } from "./BudgetFundingHierarchy";
import { BudgetReleasesPanel } from "./BudgetReleasesPanel";
import { BudgetExpensesReport } from "./BudgetExpensesReport";
import { BudgetOperationalSignals } from "./BudgetOperationalSignals";
import { getCurrentFiscalYear } from "../constants";
import { getPhilippineCalendarDate } from "../selectors/cashWorkflowRules";
import { useGeneralJournal } from "../hooks/useGeneralJournal";
import { GeneralJournalWorkspace } from "./GeneralJournalWorkspace";
import { AccountingTrailPanel } from "./AccountingTrailPanel";
import { BudgetPositionSummary } from "./BudgetPositionSummary";
import { BudgetPartitionOverview } from "./BudgetPartitionOverview";
import {BudgetVersionBanner} from './BudgetVersionBanner';
import { BudgetAccountMappings } from "./BudgetAccountMappings";
import { PettyCashVoucherRegister } from "./PettyCashVoucherRegister";
import { WorkspaceHeader } from '../../../components/ui/workspace';
import { StatusPill } from '../../../components/ui/workspace/StatusPill';
import { OfficeBudgetTabSkeleton } from "./OfficeBudgetTabSkeleton";
import { FeedbackState } from '../../../components/ui/FeedbackState';
import { writeNavigationLocation, readRouteFiscalYear } from '../../navigation';
import { NAVIGATION_LOCATION_EVENT } from '../../../shared/navigationHistory';

import { BudgetViewControl } from './BudgetViewControl';
import { useNotificationNavigationIntent } from '../../notifications';
import { OfficePettyCash } from '../../office-petty-cash';
import { readBudgetView as tabFromUrl, type BudgetView as Tab } from '../budgetViews';

import { requestNavigation } from "../../../shared/navigationGuard";
import { sumByCentavos } from "../../../shared/currency";
export { OfficeBudgetTabSkeleton } from "./OfficeBudgetTabSkeleton";
type BudgetOwner = { budget: ReturnType<typeof useDepartmentBudget>; journal: ReturnType<typeof useGeneralJournal> };
type OfficeBudgetProps = { fiscalYear?: number; embedded?: boolean; dataOwner?: BudgetOwner };
type BudgetContentProps = BudgetOwner & { focusRequestId?: string; orgId: string; fiscalYear: number; embedded: boolean; tab: Tab; setTab: (tab: Tab) => void; setFiscalYear: (year: number) => void };

export function OfficeBudgetWorkspace(props: OfficeBudgetProps = {}) {
  const { userProfile } = useAuth();
  const orgId = userProfile?.org_id || userProfile?.departmentId || '';
  return <OfficeBudgetRoute key={`${userProfile?.id}:${userProfile?.role}:${userProfile?.custom_role_key || ''}:${orgId}`} {...props} orgId={orgId} actorId={userProfile?.id} />;
}

function OfficeBudgetRoute({ fiscalYear: suppliedYear, embedded = false, dataOwner, orgId, actorId }: OfficeBudgetProps & { orgId: string; actorId?: string }) {
  const [fiscalYearState, setFiscalYearState] = useState(() => {
    if (typeof window !== "undefined") {
      const value = readRouteFiscalYear(new URLSearchParams(window.location.search).get('fy'));
      if (value !== undefined) return value;
    }
    return getCurrentFiscalYear();
  });
  const [tabState, setTabState] = useState<Tab>(
    () =>
      tabFromUrl(
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("view")
          : null,
      ) || "overview",
  );
  const [focusRequestId, setFocusRequestId] = useState<string>();
  const fiscalYear = suppliedYear ?? fiscalYearState;
  const tab = tabState;
  const updateBudgetUrl = (nextTab: Tab, nextYear: number) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    writeNavigationLocation(embedded ? 'accounting_budgets' : 'budget', embedded ? 'Office Budget Ledgers' : 'Office Budget', 'push', {
      parameters: { ...Object.fromEntries(url.searchParams), view: nextTab, fy: String(nextYear) },
    });
  };
  const setTab = (next: Tab) => {
    void requestNavigation(() => {
      setTabState(next);
      updateBudgetUrl(next, fiscalYear);
    });
  };
  const setFiscalYear = (next: number) => {
    void requestNavigation(() => {
      setFiscalYearState(next);
      updateBudgetUrl(tab, next);
    });
  };
  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search);
      const nextTab = tabFromUrl(params.get("view"));
      const nextYear = readRouteFiscalYear(params.get('fy'));
      setTabState(nextTab || 'overview');
      setFiscalYearState(nextYear ?? getCurrentFiscalYear());
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener(NAVIGATION_LOCATION_EVENT, onPopState);
    return () => { window.removeEventListener("popstate", onPopState); window.removeEventListener(NAVIGATION_LOCATION_EVENT, onPopState); };
  }, [embedded]);
  useNotificationNavigationIntent(
    intent =>
      intent.financialRecordType === 'office_petty_cash_staffing' ||
      intent.financialRecordType === 'office_petty_cash',
    intent => {
      if (!intent.financialRecordId) return 'unavailable';
      setFocusRequestId(intent.financialRecordId);
      setTabState('office-petty-cash');
      updateBudgetUrl('office-petty-cash', fiscalYear);
      return true;
    },
    [embedded, fiscalYear],
  );
  const content = { orgId, fiscalYear, embedded, tab, setTab, setFiscalYear, focusRequestId };
  return dataOwner ? <OfficeBudgetContent {...content} {...dataOwner} /> : <StandaloneOfficeBudgetContent {...content} actorId={actorId} />;
}

function StandaloneOfficeBudgetContent(props: Omit<BudgetContentProps, keyof BudgetOwner> & { actorId?: string }) {
  const budget = useDepartmentBudget(props.orgId, props.fiscalYear);
  const journal = useGeneralJournal(props.orgId, props.fiscalYear, props.actorId);
  return <OfficeBudgetContent {...props} budget={budget} journal={journal} />;
}

function OfficeBudgetContent({ orgId, fiscalYear, embedded, tab, setTab, setFiscalYear, budget, journal, focusRequestId }: BudgetContentProps) {
  const { userProfile, can } = useAuth();
  const { tasks } = useTasks();
  const isAdmin = isAdminRole(userProfile?.role);
  const hasPerm = (permission: string) =>
    !isAdmin && typeof can === "function" && can(permission);
  const canPrepare = !isAdmin && (budget.canAdjustBudget ?? userProfile?.role === "head");
  const canManageAccountMappings =
    !isAdmin &&
    (canPrepare ||
      hasPerm("accounting.post_journal") ||
      hasPerm("accounting.release_cash") ||
      hasPerm("accounting.settle_liquidation") ||
      hasPerm("navigation.accounting_journal") ||
      userProfile?.role === "accounting_staff");
  const pendingCount =
    budget.allocations.filter((item) => item.status === "pending").length +
    budget.requests.filter((item) =>
      ["pending", "pending_leader_review", "pending_department_approval"].includes(
        item.status,
      ),
    ).length +
    budget.liquidations.filter(
      (item) => item.status === "pending_department_settlement",
    ).length +
    budget.releases.filter(
      (item) =>
        item.status === "scheduled" &&
        item.scheduledDate <= getPhilippineCalendarDate(),
    ).length;
  const utilizationSignal = budget.summary
    ? getBudgetUtilizationSignal(budget.summary)
    : { utilization: 0, isQ4: false, underTarget: false };
  const { utilization, underTarget } = utilizationSignal;
  const groupedViews =
    canPrepare ||
    canManageAccountMappings ||
    hasPerm("navigation.department_budgets") ||
    embedded;
  const budgetStatus = budget.summary?.status;
  const statusLabel = budgetStatus ? budgetStatus[0].toUpperCase() + budgetStatus.slice(1) : budget.error ? 'Unavailable' : 'Not configured';
  if (!orgId)
    return (
      <div className="p-8 text-sm text-muted-foreground">
        Your account needs an organization before an Office budget can be opened.
      </div>
    );
  return (
    <div className={`eflow-budget-workspace min-h-full text-foreground ${embedded ? "eflow-budget-embedded" : "eflow-budget-standalone"}`}>
      <div className="eflow-budget-frame">
        {!embedded && <WorkspaceHeader title="Office Budget" description="Plan your annual budget, track project and task funding, and review cash releases and receipts." actions={
          <div className="eflow-budget-header-actions">
            {!budget.loading && tab !== 'office-petty-cash' && <StatusPill label={statusLabel} tone={budgetStatus === 'locked' ? 'positive' : budgetStatus === 'draft' ? 'warning' : budget.error ? 'negative' : 'neutral'} />}
            <FiscalYearControl compact value={fiscalYear} onChange={setFiscalYear} />
          </div>
        } />}
        {embedded && <div className="eflow-budget-ledger-status">
          <StatusPill label={statusLabel} tone={budgetStatus === 'locked' ? 'positive' : budgetStatus === 'draft' ? 'warning' : budget.error ? 'negative' : 'neutral'} />
          <span>{budget.loading ? `Loading FY ${fiscalYear}…` : budget.error ? 'Pending financial actions unavailable' : `Pending financial actions: ${pendingCount}`}</span>
          {budget.summary?.updatedAt && <span>· Updated {formatManilaDateTime(budget.summary.updatedAt, '—')}</span>}
        </div>}
        {budget.error && (
          <FeedbackState tone="error" title="Budget data unavailable" onRetry={() => void budget.refresh()}>
            {readableUiError(budget.error, 'We couldn’t load the Office budget.', 'read')}
          </FeedbackState>
        )}
        {budget.schemaWarnings?.map((warning) => (
          <div
            key={warning}
            className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-[12px] text-amber-900"
          >
            <AlertTriangle size={15} className="mt-0.5 shrink-0" />
            <div>
              <strong className="block font-semibold">
                Fiscal controls update pending
              </strong>
              <span className="mt-0.5 block text-amber-800">
                {warning} Existing budgets remain readable, but audited
                adjustments, correction resubmission, release acknowledgement,
                and final financial completion guards require the update.
              </span>
            </div>
          </div>
        ))}
        <div className={`eflow-budget-view-toolbar${groupedViews ? ' eflow-budget-view-toolbar--grouped' : ''}`} data-tour-id="office-budget-views">
          <BudgetViewControl value={tab} onChange={setTab} grouped={groupedViews} />
        </div>
        {budget.loading ? (
          <OfficeBudgetTabSkeleton tab={tab} label="Loading the office ledger…" />
        ) : (
          <>
            {(tab === 'annual' || tab === 'audit') && <BudgetVersionBanner data={budget} />}
            {tab === 'office-petty-cash' ? <OfficePettyCash focusRequestId={focusRequestId} allowRequest={false} /> : !budget.summary && budget.error ? null : !budget.summary && tab !== "annual" ? (
              <BudgetEmpty
                title={`No ${fiscalYear} annual budget yet`}
                description="The Head must create and lock the annual budget before proposals and task-level cash requests can be funded."
                action={
                  canPrepare ? (
                    <VibeButton
                      kind="primary"
                      size="small"
                      onClick={() => setTab("annual")}
                    >
                      Create annual budget
                    </VibeButton>
                  ) : undefined
                }
              />
            ) : (
              <>
                {tab === "overview" && budget.summary && (
                  <Overview
                    data={budget}
                    summary={budget.summary}
                    utilization={utilization}
                    underTarget={underTarget}
                    onNavigate={setTab}
                  />
                )}
                {tab === "annual" && (
                  <><AnnualBudgetSetup
                    key={`${orgId}:${fiscalYear}`}
                    orgId={orgId}
                    fiscalYear={fiscalYear}
                    data={budget}
                    canEdit={canPrepare}
                    onChanged={budget.refresh}
                  /><BudgetReleaseCalendar key={`releases:${orgId}:${fiscalYear}`} data={budget}/></>
                )}
                {tab === "funding" && (
                  <BudgetFundingHierarchy
                    data={budget}
                    tasks={tasks.filter((task) => task.orgId === orgId)}
                  />
                )}
                {tab === "approvals" && (
                  <div className="space-y-4">
                    {orgId && (
                      <ProjectFundingCertificationQueue
                        orgId={orgId}
                        onChanged={budget.refresh}
                      />
                    )}
                    <BudgetApprovalQueue
                      data={budget}
                      onChanged={budget.refresh}
                    />
                    <IndependentReviewQueue data={budget} onChanged={budget.refresh} />
                  </div>
                )}
                {tab === "releases" && (
                  <BudgetReleasesPanel
                    data={budget}
                    onChanged={budget.refresh}
                  />
                )}
                {tab === "expenses" && <BudgetExpensesReport data={budget} />}
                {tab === "vouchers" && <PettyCashVoucherRegister data={budget} />}
                {tab === "journal" && (
                  <div className="space-y-4">
                    <GeneralJournalWorkspace
                      journal={journal}
                      orgId={orgId}
                      fiscalYear={fiscalYear}
                      fiscalBudgetId={budget.summary?.id}
                      approvedBudget={budget.summary?.approvedAmount}
                      availableBudget={budget.summary?.availableAmount}
                      settledExpenses={budget.summary?.spentAmount}
                      returnedCash={sumByCentavos(
                        budget.requests,
                        (request) =>
                          request.status === "settled"
                            ? request.returnedAmount || 0
                            : 0,
                      )}
                    />
                    {canManageAccountMappings && (
                      <BudgetAccountMappings data={budget} onChanged={budget.refresh} />
                    )}
                  </div>
                )}
                {tab === "audit" && (
                  <AccountingTrailPanel
                    data={budget}
                    journalEntries={journal.entries}
                  />
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Overview({
  data,
  summary,
  utilization,
  underTarget,
  onNavigate,
}: {
  data: ReturnType<typeof useDepartmentBudget>;
  summary: NonNullable<ReturnType<typeof useDepartmentBudget>["summary"]>;
  utilization: number;
  underTarget: boolean;
  onNavigate: (tab: Tab) => void;
}) {
  return (
    <div className="space-y-4">
      <BudgetPositionSummary
        data={data}
        summary={summary}
        onNavigate={onNavigate}
        utilization={{ value: utilization, underTarget }}
      />
      {underTarget && (
        <div className="eflow-budget-warning flex gap-3 rounded-[10px] border border-[var(--eflow-warning-text)]/25 p-4">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <div>
            <div className="text-sm font-semibold">
              Q4 budget spending is below goal
            </div>
            <p className="mt-1 text-xs">
              Current spending is {utilization.toFixed(1)}% of the annual
              budget (goal: {summary.underutilizationThreshold}%). Review active
              project budgets and unsubmitted receipts.
            </p>
          </div>
        </div>
      )}
      <BudgetPartitionOverview data={data} />
      <BudgetReleaseCalendar key={summary.id} data={data} />
      <BudgetOperationalSignals data={data} />
    </div>
  );
}
