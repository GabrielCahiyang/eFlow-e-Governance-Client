import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AttentionBox, Button as VibeButton } from "@vibe/core";
import { Banknote, BookOpenCheck, Check, Clock3, Landmark, ReceiptText, RefreshCw, RotateCcw, WalletCards, X } from "lucide-react";
import { useAuth } from "../../../contexts/AuthContext";
import { isAdminRole } from "../../../shared/roles";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { readableUiError } from "../../../shared/userFacingError";
import { DecisionModal } from "../../../components/ui/DecisionModal";
import { useToast } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { getCurrentFiscalYear } from "../constants";
import { useDepartmentBudget } from "../hooks/useDepartmentBudget";
import { useGeneralJournal } from "../hooks/useGeneralJournal";
import { AccountingSettlementQueue } from "./AccountingSettlementQueue";
import { AccountingTrailPanel } from "./AccountingTrailPanel";
import { BudgetReleasesPanel } from "./BudgetReleasesPanel";
import { OfficeBudgetWorkspace, OfficeBudgetTabSkeleton } from "./OfficeBudgetWorkspace";
import { FiscalYearControl } from "./FiscalYearControl";
import { GeneralJournalWorkspace } from "./GeneralJournalWorkspace";
import { AccountingOverview } from "./AccountingOverview";
import { AccountingDestinationControl } from "./AccountingDestinationControl";
import { WorkspaceHeader } from "../../../components/ui/workspace";
import { formatPeso, sumByCentavos } from "../../../shared/currency";
import { formatFundingRequestCode } from "../selectors/cashWorkflowRules";
import { createReceiptSignedUrl } from "../services/budgetService";
import type { DepartmentBudgetBundle, PettyCashRequest } from "../types";
import type { WorkflowActiveEntityState } from "../../workflows/types";
import {
  advanceWorkflowToken,
  fetchActiveEntityStates,
  WORKFLOWS_CHANGED_EVENT,
} from "../../workflows/services/workflowService";
import { ApprovalStageBadgeButton } from "../../workflows/components/ApprovalJourneyStrip";

import {
  ACCOUNTING_VIEWS,
  type AccountingWorkspaceView,
} from "../accountingNavigation";
export type { AccountingWorkspaceView } from "../accountingNavigation";
import {
  NAVIGATION_LOCATION_EVENT,
  pushNavigationHistory,
} from "../../../shared/navigationHistory";
import { requestNavigation } from "../../../shared/navigationGuard";
import { Button } from "../../../components/ui/button";
import { getNavigationPermission, readRouteFiscalYear, writeNavigationLocation } from "../../navigation";
import { useOrgs } from "../../../hooks/useSupabaseData";
import "../accountingWorkspace.css";

const PENDING_CASH_REQUEST_STATUSES = new Set([
  "pending",
  "pending_leader_review",
  "pending_department_approval",
]);

type AccountingWorkspaceProps = { view: AccountingWorkspaceView; onNavigate?: (section: string, page: string) => void };
export function AccountingStaffWorkspace(props: AccountingWorkspaceProps) {
  const { userProfile } = useAuth();
  const orgId = userProfile?.org_id || userProfile?.departmentId || '';
  return <ScopedAccountingWorkspace key={`${userProfile?.id}:${userProfile?.role}:${userProfile?.custom_role_key || ''}:${orgId}`} {...props} />;
}
function ScopedAccountingWorkspace({ view: suppliedView, onNavigate }: AccountingWorkspaceProps) {
  const { userProfile, can } = useAuth();
  const isAdmin = isAdminRole(userProfile?.role);
  const hasPerm = (permission: string) => !isAdmin && typeof can === "function" && can(permission);
  const { orgs } = useOrgs();
  const [view, setView] = useState(suppliedView);
  useEffect(() => setView(suppliedView), [suppliedView]);
  const selectView = (next: AccountingWorkspaceView) => {
    const target = ACCOUNTING_VIEWS.find((item) => item.id === next)!;
    if (onNavigate) onNavigate(target.section, target.page);
    else void requestNavigation(() => {
      setView(next);
      writeNavigationLocation(target.section, target.page, 'push', { parameters: { ...Object.fromEntries(new URLSearchParams(window.location.search)), fy: String(fiscalYear) } });
    });
  };
  const orgId = userProfile?.org_id || userProfile?.departmentId || "";
  const [fiscalYear, setFiscalYear] = useState(() => {
    return readRouteFiscalYear(new URLSearchParams(window.location.search).get('fy')) ?? getCurrentFiscalYear();
  });
  useEffect(() => {
    const sync = () => {
      setFiscalYear(readRouteFiscalYear(new URLSearchParams(window.location.search).get('fy')) ?? getCurrentFiscalYear());
    };
    window.addEventListener(NAVIGATION_LOCATION_EVENT, sync);
    window.addEventListener('popstate', sync);
    return () => { window.removeEventListener(NAVIGATION_LOCATION_EVENT, sync); window.removeEventListener('popstate', sync); };
  }, []);
  const budget = useDepartmentBudget(orgId, fiscalYear);
  const journal = useGeneralJournal(orgId, fiscalYear, userProfile?.id);
  const [cashWorkflowStates, setCashWorkflowStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const pendingCashIdsKey = useMemo(
    () =>
      budget.requests
        .filter((item) => PENDING_CASH_REQUEST_STATUSES.has(item.status))
        .map((item) => item.id)
        .sort()
        .join(","),
    [budget.requests],
  );
  const loadCashWorkflowStates = useCallback(() => {
    const ids = pendingCashIdsKey ? pendingCashIdsKey.split(",") : [];
    if (!ids.length) {
      setCashWorkflowStates({});
      return;
    }
    void fetchActiveEntityStates("petty_cash_request", ids)
      .then((states) => setCashWorkflowStates(states))
      .catch(() => {});
  }, [pendingCashIdsKey]);
  useEffect(() => {
    loadCashWorkflowStates();
    if (typeof window === "undefined") return;
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadCashWorkflowStates);
    return () => {
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadCashWorkflowStates);
    };
  }, [loadCashWorkflowStates]);

  const previousView = useRef(view);
  useEffect(() => {
    if (view === "journal" && previousView.current !== "journal")
      void journal.refresh();
    previousView.current = view;
  }, [view, journal.refresh]);

  const refreshAll = useCallback(async () => {
    await budget.refresh();
    await journal.refresh();
    loadCashWorkflowStates();
  }, [budget, journal, loadCashWorkflowStates]);

  const settledExpenses = sumByCentavos(
    budget.requests,
    (request) => (request.status === "settled" ? request.actualSpent || 0 : 0),
  );
  const returnedCash = sumByCentavos(
    budget.requests,
    (request) => (request.status === "settled" ? request.returnedAmount || 0 : 0),
  );
  const title = {
    overview: "Accounting Overview",
    releases: "Voucher & Cash Releases",
    settlements: "Accounting Settlements",
    journal: "General Journal",
    audit: "Financial Audit Trail",
    budgets: "Office Budget Ledgers",
  }[view];
  if (!orgId)
    return (
      <div className="p-8">
        <AttentionBox
          type="warning"
          title="Office assignment required"
          text="Accounting workspace access is scoped to one office. Ask your Office Head or Admin to assign your account to an office."
        />
      </div>
    );

  return (
    <div className="eflow-accounting-workspace min-h-full min-w-0 text-foreground">
      <div className="mx-auto max-w-[1500px] space-y-5">
        <WorkspaceHeader title={title} description={`${orgs.find(org => org.id === orgId)?.name || orgId} · FY ${fiscalYear}`} actions={
          <div className="eflow-accounting-header-actions">
            {budget.refreshing && (
              <span role="status" className="eflow-accounting-refreshing">Refreshing…</span>
            )}
            <VibeButton
              kind="tertiary"
              size="small"
              disabled={budget.loading || budget.refreshing}
              onClick={() => { void refreshAll(); }}
            >
              <RefreshCw size={15} aria-hidden="true" />
              <span className="ml-1.5">Refresh</span>
            </VibeButton>
            <FiscalYearControl value={fiscalYear} onChange={year => {
              void requestNavigation(() => {
                setFiscalYear(year);
                const url = new URL(window.location.href);
                url.searchParams.set('fy', String(year));
                pushNavigationHistory(url.toString());
              });
            }} />
          </div>
        } />
        <AccountingDestinationControl value={view} items={ACCOUNTING_VIEWS.filter(item => {
          const permission = getNavigationPermission(userProfile?.role || '', item.section);
          return Boolean(permission && hasPerm(permission));
        })} onChange={selectView} />
        {budget.error && view !== "budgets" && (
          <div role="alert">
            <AttentionBox
              type="negative"
              title="Financial records could not be refreshed"
              text={
                budget.error +
                " Displayed records may be outdated. Verify before a financial action."
              }
            />
            <Button variant="outline" onClick={() => void budget.refresh()}>
              Refresh financial records
            </Button>
          </div>
        )}
        {journal.error && view !== "journal" && view !== "budgets" && <AttentionBox type="negative" text={journal.error} />}
        {budget.loading ? (
          <AccountingWorkspaceViewSkeleton view={view} />
        ) : budget.error && !budget.summary && ["releases", "settlements", "audit"].includes(view) ? null : view === "overview" ? (
          <div className="space-y-4">
            <AccountingTaskCashVerificationSection
              data={budget}
              workflowStates={cashWorkflowStates}
              isAdmin={isAdmin}
              onChanged={refreshAll}
            />
            <AccountingOverview
              budget={budget}
              orgId={orgId}
              journalCount={journal.error || journal.loading ? undefined : journal.entries.length}
              onSettlements={hasPerm("navigation.accounting_releases") ? () => selectView("settlements") : undefined}
              onReleases={hasPerm('navigation.accounting_releases')?()=>selectView('releases'):undefined}
              onBudgets={hasPerm('navigation.department_budgets')?()=>selectView('budgets'):undefined}
            />
          </div>
        ) : view === "releases" ? (
          <div className="space-y-4">
            <AccountingTaskCashVerificationSection
              data={budget}
              workflowStates={cashWorkflowStates}
              isAdmin={isAdmin}
              onChanged={refreshAll}
            />
            <BudgetReleasesPanel data={budget} onChanged={budget.refresh} onOpenSettlements={() => selectView("settlements")} />
          </div>
        ) : view === "settlements" ? (
          <AccountingSettlementQueue data={budget} onChanged={budget.refresh} />
        ) : view === "budgets" ? (
          <OfficeBudgetWorkspace fiscalYear={fiscalYear} embedded dataOwner={{ budget, journal }} />
        ) : view === "journal" ? (
          <GeneralJournalWorkspace
            journal={journal}
            orgId={orgId}
            fiscalYear={fiscalYear}
            fiscalBudgetId={budget.summary?.id}
            approvedBudget={budget.summary?.approvedAmount}
            availableBudget={budget.summary?.availableAmount}
            settledExpenses={settledExpenses}
            returnedCash={returnedCash}
          />
        ) : (
          <AccountingTrailPanel
            data={budget}
            journalEntries={journal.entries}
          />
        )}
      </div>
    </div>
  );
}

function AccountingTaskCashVerificationSection({
  data,
  workflowStates,
  isAdmin,
  onChanged,
}: {
  data: DepartmentBudgetBundle;
  workflowStates: Record<string, WorkflowActiveEntityState>;
  isAdmin: boolean;
  onChanged: () => Promise<void>;
}) {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [decisionTarget, setDecisionTarget] = useState<{
    request: PettyCashRequest;
    tokenId: string;
    action: "return" | "reject";
    stageLabel: string;
  } | null>(null);
  const [remarks, setRemarks] = useState("");
  const inFlight = useRef(false);

  const commitmentById = useMemo(
    () => new Map(data.commitments.map((item) => [item.id, item])),
    [data.commitments],
  );
  const lineById = useMemo(
    () => new Map(data.allocationLines.map((item) => [item.id, item])),
    [data.allocationLines],
  );

  const rows = useMemo(() => {
    const items = data.requests
      .filter((request) => {
        if (!PENDING_CASH_REQUEST_STATUSES.has(request.status)) return false;
        const wf = workflowStates[request.id];
        return Boolean(wf && (wf.canAct || wf.instanceStatus === "in_progress"));
      })
      .map((request) => ({
        request,
        wf: workflowStates[request.id],
      }));
    items.sort((a, b) => {
      const aAct = !isAdmin && a.wf?.canAct ? 1 : 0;
      const bAct = !isAdmin && b.wf?.canAct ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return b.request.createdAt - a.request.createdAt;
    });
    return items;
  }, [data.requests, workflowStates, isAdmin]);

  const actionableCount = rows.filter(
    ({ wf }) => !isAdmin && Boolean(wf?.tokenId && wf.canAct),
  ).length;

  const openAttachment = async (filePath: string) => {
    try {
      window.open(
        await createReceiptSignedUrl(filePath),
        "_blank",
        "noopener,noreferrer",
      );
    } catch (caught) {
      toast(readableUiError(caught, "Could not open attachment.", "read"), "error");
    }
  };

  const runTokenAction = async (
    request: PettyCashRequest,
    tokenId: string,
    action: "approve" | "return" | "reject",
    reasonText: string,
    stageLabel?: string | null,
  ) => {
    if (inFlight.current || busyId) return false;
    inFlight.current = true;
    setError("");
    try {
      if (action === "approve") {
        const accepted = await confirmation.confirm({
          title: stageLabel ? `Approve "${stageLabel}"?` : "Approve task cash request?",
          description: `${formatFundingRequestCode(request.requestNumber)} · ${request.purpose} (${formatPeso(request.requestedAmount)}) requested by ${request.requesterName || "Staff"}. Approving advances the live workflow and schedules the cash release when all approval steps finish.`,
          actionLabel: "Yes, approve",
          tone: "approve",
        });
        if (!accepted) return false;
      }
      setBusyId(request.id);
      await advanceWorkflowToken(tokenId, action, reasonText);
      await onChanged();
      toast(
        action === "approve"
          ? `Approved ${formatFundingRequestCode(request.requestNumber)}.`
          : action === "return"
            ? `Returned ${formatFundingRequestCode(request.requestNumber)} for revision.`
            : `Declined ${formatFundingRequestCode(request.requestNumber)}.`,
        action === "approve" ? "success" : "warning",
      );
      return true;
    } catch (caught) {
      const msg = readableUiError(caught, "Could not save task cash decision.", "write");
      setError(msg);
      toast(msg, "error");
      return false;
    } finally {
      inFlight.current = false;
      setBusyId("");
    }
  };

  if (rows.length === 0) return null;

  return (
    <section
      className="eflow-accounting-panel"
      aria-label="Task cash requests awaiting verification"
    >
      <header className="eflow-accounting-panel__header">
        <div className="eflow-accounting-panel__title">
          <WalletCards size={17} aria-hidden="true" />
          <div>
            <h3>Task cash requests awaiting verification</h3>
            <p>
              Verify and approve task-linked cash requests directly here before scheduling and releasing funds.
            </p>
          </div>
        </div>
        <span className="rounded-[5px] border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-amber-800">
          {actionableCount > 0 ? `${actionableCount} ready for your action` : `${rows.length} in progress`}
        </span>
      </header>

      {error && !decisionTarget && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-[8px] border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"
        >
          {error}
        </div>
      )}

      <div className="divide-y divide-border/70">
        {rows.map(({ request, wf }) => {
          const line = request.allocationLineId
            ? lineById.get(request.allocationLineId)
            : undefined;
          const attachments = data.requestAttachments.filter(
            (item) => item.requestId === request.id,
          );
          const hierarchy = [
            commitmentById.get(request.commitmentId)?.title,
            request.taskTitle,
            request.subtaskTitle,
          ]
            .filter(Boolean)
            .join(" → ");
          const canAct = !isAdmin && Boolean(wf?.tokenId && wf.canAct);
          const showQuorum = Boolean(
            wf && wf.approvalPolicy === "all_in_scope" && wf.approvalsRequired > 1,
          );
          const dueLabel = wf?.dueAt ? formatManilaDateTime(wf.dueAt, "") : "";
          const rowBusy = busyId === request.id;

          return (
            <div
              key={request.id}
              className="flex flex-wrap items-start justify-between gap-4 px-4 py-3.5"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {formatFundingRequestCode(request.requestNumber)} · {hierarchy || "Funded work"}
                  </span>
                  {wf?.instanceId && typeof ApprovalStageBadgeButton === "function" ? (
                    <ApprovalStageBadgeButton
                      entityType="petty_cash_request"
                      entityId={request.id}
                      entityTitle={`${formatFundingRequestCode(request.requestNumber)} · ${hierarchy || request.purpose}`}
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
                </div>
                <div className="text-xs text-muted-foreground">
                  {request.requesterName || "Staff"} · {request.purpose}
                  {line ? ` · ${line.category} / ${line.particular} / ${line.fundSource}` : ""}
                </div>
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {attachments.map((att) => (
                      <button
                        key={att.id}
                        type="button"
                        onClick={() => void openAttachment(att.filePath)}
                        className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        {att.fileName}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <strong className="mr-1 text-sm font-semibold tabular-nums text-foreground">
                  {formatPeso(request.requestedAmount)}
                </strong>
                {canAct && wf?.tokenId ? (
                  <>
                    {wf.canReturn && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={Boolean(busyId)}
                        onClick={() => {
                          setError("");
                          setRemarks("");
                          setDecisionTarget({
                            request,
                            tokenId: wf.tokenId!,
                            action: "return",
                            stageLabel: wf.nodeLabel || "Verification",
                          });
                        }}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        <span className="ml-1">Return</span>
                      </Button>
                    )}
                    {wf.canReject && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={Boolean(busyId)}
                        onClick={() => {
                          setError("");
                          setRemarks("");
                          setDecisionTarget({
                            request,
                            tokenId: wf.tokenId!,
                            action: "reject",
                            stageLabel: wf.nodeLabel || "Verification",
                          });
                        }}
                      >
                        <X size={13} aria-hidden="true" />
                        <span className="ml-1">Decline</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      disabled={Boolean(busyId)}
                      onClick={() =>
                        void runTokenAction(
                          request,
                          wf.tokenId!,
                          "approve",
                          "Verified by Accounting",
                          wf.nodeLabel,
                        )
                      }
                    >
                      <Check size={13} aria-hidden="true" />
                      <span className="ml-1">{rowBusy ? "Saving…" : "Approve"}</span>
                    </Button>
                  </>
                ) : (
                  <span className="inline-flex items-center rounded-[5px] border border-border bg-muted/50 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                    Waiting on: {wf?.nodeLabel || "Approval"}
                    {wf?.currentAssignees && wf.currentAssignees.length > 0
                      ? ` (${wf.currentAssignees.join(", ")})`
                      : wf?.targetRoleLabel
                        ? ` (${wf.targetRoleLabel})`
                        : ""}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {decisionTarget && (
        <DecisionModal
          title={
            decisionTarget.action === "return"
              ? "Return task cash request"
              : "Decline task cash request"
          }
          description={`${formatFundingRequestCode(decisionTarget.request.requestNumber)} · ${decisionTarget.request.purpose} (${formatPeso(decisionTarget.request.requestedAmount)}). Provide clear remarks for the requester.`}
          decision={decisionTarget.action === "return" ? "changes" : "reject"}
          confirmLabel={
            decisionTarget.action === "return" ? "Return for revision" : "Decline request"
          }
          reasonLabel="Remarks (required)"
          requireReason
          minReasonLength={5}
          maxReasonLength={INPUT_LIMITS.REASON}
          reason={remarks}
          onReasonChange={setRemarks}
          busy={Boolean(busyId)}
          error={error}
          onCancel={() => {
            if (busyId || inFlight.current) return;
            setDecisionTarget(null);
            setRemarks("");
            setError("");
          }}
          onConfirm={() => {
            const target = decisionTarget;
            void runTokenAction(
              target.request,
              target.tokenId,
              target.action,
              remarks.trim(),
              target.stageLabel,
            ).then((ok) => {
              if (ok) {
                setDecisionTarget(null);
                setRemarks("");
              }
            });
          }}
        />
      )}
      {confirmation.dialog}
    </section>
  );
}

function AccountingWorkspaceViewSkeleton({ view }: { view: AccountingWorkspaceView }) {
  if (view === "budgets") {
    return <OfficeBudgetTabSkeleton tab="overview" label="Loading accounting workspace…" />;
  }
  if (view === "journal") {
    return <OfficeBudgetTabSkeleton tab="journal" label="Loading accounting workspace…" />;
  }
  if (view === "releases" || view === "settlements" || view === "audit") {
    return <OfficeBudgetTabSkeleton tab="approvals" label="Loading accounting workspace…" />;
  }
  return (
    <div role="status" aria-live="polite" aria-label="Loading accounting workspace…" className="eflow-accounting-overview space-y-4">
      <span className="sr-only">Loading accounting workspace…</span>
      <section className="eflow-accounting-summary" aria-hidden="true">
        {[
          { label: "Cash to release", icon: Banknote },
          { label: "Release room today", icon: Banknote },
          { label: "Pending settlement", icon: ReceiptText },
          { label: "Journal entries", icon: BookOpenCheck },
          { label: "Actual spending", icon: Landmark },
        ].map(({ label, icon: Icon }) => (
          <article key={label}>
            <h2>
              <Icon size={16} aria-hidden="true" />
              {label}
            </h2>
            <strong>
              <span className="inline-block h-6 w-28 animate-pulse rounded bg-neutral-200/80 align-middle" />
            </strong>
            <p>
              <span className="inline-block h-3 w-36 animate-pulse rounded bg-neutral-100" />
            </p>
          </article>
        ))}
      </section>
      <section className="eflow-accounting-settlement-handoff" aria-hidden="true">
        <div className="space-y-2">
          <div className="h-4 w-40 animate-pulse rounded bg-neutral-200/80" />
          <div className="h-3 w-80 max-w-full animate-pulse rounded bg-neutral-100" />
        </div>
        <div className="h-9 w-36 animate-pulse rounded-lg bg-neutral-100" />
      </section>
    </div>
  );
}
