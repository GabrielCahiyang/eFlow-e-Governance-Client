import { MoneyInput } from '../../../components/ui/MoneyInput';
import { formatManilaDateTime } from '../../../shared/calendarDisplay';
import { exceedsCentavos } from '../../../shared/currency';
import { FieldLengthHint } from '../../../components/ui/FieldLengthHint';
import { INPUT_LIMITS, blockInvalidNumberKey, maxDigitsForNumber } from '../../../shared/inputLimits';
import {budgetSettingsError,fiscalYearError} from '../validation/financialValidation';
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  GitBranch,
  LockKeyhole,
  ReceiptText,
  RefreshCw,
  Save,
} from "lucide-react";
import {
  DEFAULT_DAILY_PETTY_CASH_RELEASE_LIMIT,
  DEFAULT_LIQUIDATION_DUE_DAYS,
  DEFAULT_PER_RECEIPT_LIMIT,
  DEFAULT_UNDERUTILIZATION_THRESHOLD,
} from "../constants";
import type {
  BudgetSection,
  DepartmentBudgetBundle,
  SyncedApprovalThresholdMap,
  SyncedApprovalThresholdRule,
} from "../types";
import {
  lockDepartmentFiscalBudget,
} from "../services/budgetService";
import { peso } from "./budgetUi";
import { LockedBudgetControls } from "./LockedBudgetControls";
import { BudgetSectionEditor } from "./BudgetSectionEditor";
import { openingSections, sectionTotal, validateBudgetSections, validateBudgetSectionsForLock } from "../selectors/budgetSections";
import { saveBudgetSections } from "../services/budgetSectionService";
import {lockedReleaseEditError,releaseSchedulesYearError} from '../selectors/budgetReleaseSchedule';
import {budgetProtectionIssue} from '../selectors/budgetVersions';
import {BudgetProtectionAlert} from './BudgetProtectionAlert';
import type {BudgetProtection} from '../types';

import { useExplicitDraft } from "../../../shared/useExplicitDraft";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { useToast } from "../../../components/ui/Toast";
import {
  financialOutcome,
  recordFinancialOutcome,
  financialFailureIsUncertain,
  financialWriteFeedback,
  financialErrorMessage,
} from "../financialReceipts";

const SYNCED_APPROVAL_FLOWS: ReadonlyArray<{
  key: string;
  label: string;
  description: string;
}> = [
  {
    key: "cash_advance_approval",
    label: "Task Cash Request",
    description: "Amount routing for project/task-funded cash requests.",
  },
  {
    key: "office_petty_cash_flow",
    label: "Office Petty Cash",
    description: "Amount routing for office revolving petty cash requests.",
  },
  {
    key: "project_funding_approval",
    label: "Project Funding Approval",
    description: "Amount routing for project budget funding approvals.",
  },
];

const THRESHOLD_OP_SYMBOL: Record<SyncedApprovalThresholdRule["op"], string> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
};

const THRESHOLD_OP_WORD: Record<SyncedApprovalThresholdRule["op"], string> = {
  gt: "Over",
  gte: "At least",
  lt: "Under",
  lte: "At most",
};

function cloneThresholds(
  map?: SyncedApprovalThresholdMap | null,
): SyncedApprovalThresholdMap {
  if (!map || typeof map !== "object") return {};
  const out: SyncedApprovalThresholdMap = {};
  for (const [key, rules] of Object.entries(map)) {
    if (!Array.isArray(rules)) continue;
    out[key] = rules.map((rule) => ({ ...rule }));
  }
  return out;
}

function resolvePettyCashCap(data: DepartmentBudgetBundle): number {
  if (
    typeof data.summary?.pettyCashLimit === "number" &&
    Number.isFinite(data.summary.pettyCashLimit) &&
    data.summary.pettyCashLimit > 0
  ) {
    return data.summary.pettyCashLimit;
  }
  if (
    typeof data.pettyCashLimit === "number" &&
    Number.isFinite(data.pettyCashLimit) &&
    data.pettyCashLimit > 0
  ) {
    return data.pettyCashLimit;
  }
  if (
    typeof data.summary?.dailyPettyCashReleaseLimit === "number" &&
    Number.isFinite(data.summary.dailyPettyCashReleaseLimit)
  ) {
    return data.summary.dailyPettyCashReleaseLimit;
  }
  return DEFAULT_DAILY_PETTY_CASH_RELEASE_LIMIT;
}

function resolvePerReceiptLimit(data: DepartmentBudgetBundle): number {
  if (
    typeof data.summary?.perReceiptLimit === "number" &&
    Number.isFinite(data.summary.perReceiptLimit)
  ) {
    return data.summary.perReceiptLimit;
  }
  if (
    typeof data.perReceiptLimit === "number" &&
    Number.isFinite(data.perReceiptLimit)
  ) {
    return data.perReceiptLimit;
  }
  return DEFAULT_PER_RECEIPT_LIMIT;
}

function resolveLiquidationDueDays(data: DepartmentBudgetBundle): number {
  if (
    typeof data.summary?.liquidationDueDays === "number" &&
    Number.isFinite(data.summary.liquidationDueDays)
  ) {
    return data.summary.liquidationDueDays;
  }
  if (
    typeof data.liquidationDueDays === "number" &&
    Number.isFinite(data.liquidationDueDays)
  ) {
    return data.liquidationDueDays;
  }
  return DEFAULT_LIQUIDATION_DUE_DAYS;
}

function resolveAllowReceiptOverride(data: DepartmentBudgetBundle): boolean {
  if (typeof data.summary?.allowReceiptLimitOverride === "boolean") {
    return data.summary.allowReceiptLimitOverride;
  }
  if (typeof data.allowReceiptLimitOverride === "boolean") {
    return data.allowReceiptLimitOverride;
  }
  return false;
}

function resolveApprovalThresholds(
  data: DepartmentBudgetBundle,
): SyncedApprovalThresholdMap {
  return cloneThresholds(
    data.summary?.approvalFlowThresholds ?? data.approvalFlowThresholds,
  );
}

function validateApprovalFlowThresholds(
  thresholds: SyncedApprovalThresholdMap,
  pettyCap: number,
): { firstError: string; byRuleKey: Record<string, string> } {
  const byRuleKey: Record<string, string> = {};
  let firstError = "";
  const flowNames = new Map(SYNCED_APPROVAL_FLOWS.map((f) => [f.key, f.label]));

  for (const [flowKey, rules] of Object.entries(thresholds)) {
    if (!Array.isArray(rules)) continue;
    const flowLabel = flowNames.get(flowKey) || flowKey.replace(/_/g, " ");
    rules.forEach((rule, index) => {
      const ruleId = `${flowKey}:${rule.nodeKey || index}`;
      let err = "";
      if (!Number.isFinite(rule.value) || rule.value <= 0) {
        err = `${flowLabel} threshold must be greater than ₱0.00.`;
      } else if (Math.abs(rule.value * 100 - Math.round(rule.value * 100)) >= 1e-6) {
        err = `${flowLabel} threshold can have at most two decimal places.`;
      } else if (
        flowKey === "office_petty_cash_flow" &&
        Number.isFinite(pettyCap) &&
        pettyCap > 0 &&
        exceedsCentavos(rule.value, pettyCap)
      ) {
        err = `Office Petty Cash threshold (${peso.format(rule.value)}) cannot exceed the Office Petty Cash Revolving Fund Cap (${peso.format(pettyCap)}).`;
      }
      if (err) {
        byRuleKey[ruleId] = err;
        if (!firstError) firstError = err;
      }
    });
  }

  return { firstError, byRuleKey };
}

export function AnnualBudgetSetup({
  orgId,
  fiscalYear,
  data,
  canEdit:providedCanEdit,
  onChanged,
}: {
  orgId: string;
  fiscalYear: number;
  data: DepartmentBudgetBundle;
  canEdit: boolean;
  onChanged: () => Promise<void>;
}) {
  const canEdit=providedCanEdit&&data.canAdjustBudget!==false;
  const [sections, setSections] = useState<BudgetSection[]>(() => openingSections(data));
  const [editingLocked, setEditingLocked] = useState(false);
  const [adjustmentReason, setAdjustmentReason] = useState("");
  const [pettyLimit, setPettyLimit] = useState(() => resolvePettyCashCap(data));
  const [requestLimit, setRequestLimit] = useState(() => resolvePerReceiptLimit(data));
  const [liquidationDueDays, setLiquidationDueDays] = useState(
    () => resolveLiquidationDueDays(data),
  );
  const [allowReceiptOverride, setAllowReceiptOverride] = useState(() =>
    resolveAllowReceiptOverride(data),
  );
  const [threshold, setThreshold] = useState(
    () => data.summary?.underutilizationThreshold ?? DEFAULT_UNDERUTILIZATION_THRESHOLD,
  );
  const [notes, setNotes] = useState(() => data.summary?.notes || "");
  const [approvalFlowThresholds, setApprovalFlowThresholds] =
    useState<SyncedApprovalThresholdMap>(() => resolveApprovalThresholds(data));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [saveError,setSaveError]=useState<(Error&{protection?:BudgetProtection})|null>(null);
  const expectedVersion=useRef(data.sectionsVersion||0);
  const snapshot = JSON.stringify({
    sections,
    adjustmentReason,
    pettyLimit,
    requestLimit,
    liquidationDueDays,
    allowReceiptOverride,
    threshold,
    notes,
    approvalFlowThresholds,
  });
  const baseline = useRef(snapshot);
  const pending = useRef(false);
  const confirmation = useConfirmation();
  const { toast } = useToast();
  const [baselineVersion, setBaselineVersion] = useState(0);
  void baselineVersion;
  const draft = useExplicitDraft(
    "Annual budget",
    canEdit && snapshot !== baseline.current,
    busy,
    () => {
      const saved = JSON.parse(baseline.current);
      setSections(saved.sections);
      setAdjustmentReason(saved.adjustmentReason || "");
      setEditingLocked(false);
      setPettyLimit(saved.pettyLimit);
      setRequestLimit(saved.requestLimit);
      setLiquidationDueDays(saved.liquidationDueDays);
      setAllowReceiptOverride(saved.allowReceiptOverride);
      setThreshold(saved.threshold);
      setNotes(saved.notes);
      setApprovalFlowThresholds(cloneThresholds(saved.approvalFlowThresholds));
    },
  );
  const lockKey = `budget-lock:${orgId}:${fiscalYear}`;
  useEffect(() => {
    if (snapshot !== baseline.current) return;
    if (
      !data.summary &&
      !data.approvalFlowThresholds &&
      data.pettyCashLimit === undefined &&
      data.perReceiptLimit === undefined
    ) {
      return;
    }
    const nextSections = openingSections(data);
    const nextPettyLimit = resolvePettyCashCap(data);
    const nextRequestLimit = resolvePerReceiptLimit(data);
    const nextDueDays = resolveLiquidationDueDays(data);
    const nextAllowOverride = resolveAllowReceiptOverride(data);
    const nextThreshold =
      data.summary?.underutilizationThreshold ?? DEFAULT_UNDERUTILIZATION_THRESHOLD;
    const nextNotes = data.summary?.notes || "";
    const nextApprovalThresholds = resolveApprovalThresholds(data);
    expectedVersion.current = data.sectionsVersion || 0;
    baseline.current = JSON.stringify({
      sections: nextSections,
      adjustmentReason: "",
      pettyLimit: nextPettyLimit,
      requestLimit: nextRequestLimit,
      liquidationDueDays: nextDueDays,
      allowReceiptOverride: nextAllowOverride,
      threshold: nextThreshold,
      notes: nextNotes,
      approvalFlowThresholds: nextApprovalThresholds,
    });
    setBaselineVersion((version) => version + 1);
    setSections(nextSections);
    setAdjustmentReason("");
    setPettyLimit(nextPettyLimit);
    setRequestLimit(nextRequestLimit);
    setLiquidationDueDays(nextDueDays);
    setAllowReceiptOverride(nextAllowOverride);
    setThreshold(nextThreshold);
    setNotes(nextNotes);
    setApprovalFlowThresholds(nextApprovalThresholds);
  }, [
    data.lines,
    data.sections,
    data.summary,
    data.sectionsVersion,
    data.approvalFlowThresholds,
    data.pettyCashLimit,
    data.perReceiptLimit,
    data.liquidationDueDays,
    data.allowReceiptLimitOverride,
    data.budgetStatus,
  ]);
  // An unavailable editor is not an empty budget. Never label retained local
  // draft state as the saved financial position while the section API is absent.
  const total = data.sectionsAvailable
    ? sectionTotal(sections)
    : data.summary?.approvedAmount ?? 0;
  const locked = data.summary?.status === "locked" || data.budgetStatus === "locked";
  const closed = data.summary?.status === "closed" || data.budgetStatus === "closed";
  const hasProjects = data.readjustmentBlockedByProjects === true;
  const syncAt =
    data.summary?.lastWorkflowThresholdSyncAt ??
    data.lastWorkflowThresholdSyncAt ??
    null;
  const syncByName =
    data.summary?.lastWorkflowThresholdSyncByName ??
    data.lastWorkflowThresholdSyncByName ??
    null;
  const syncSummary =
    data.summary?.lastWorkflowThresholdSyncSummary ??
    data.lastWorkflowThresholdSyncSummary ??
    null;

  const thresholdValidation = useMemo(
    () =>
      locked || closed
        ? { firstError: "", byRuleKey: {} as Record<string, string> }
        : validateApprovalFlowThresholds(approvalFlowThresholds, pettyLimit),
    [approvalFlowThresholds, pettyLimit, locked, closed],
  );

  const amountValidation = validateBudgetSectionsForLock(sections);
  const validation =
    fiscalYearError(fiscalYear) ||
    budgetSettingsError({
      pettyCashLimit: pettyLimit,
      dailyReleaseLimit: pettyLimit,
      perReceiptLimit: requestLimit,
      liquidationDueDays,
      threshold,
    }) ||
    thresholdValidation.firstError ||
    validateBudgetSections(sections) ||
    releaseSchedulesYearError(sections, fiscalYear) ||
    (locked && data.releaseScheduleAvailable
      ? lockedReleaseEditError(data.sections || [], sections)
      : "") ||
    (locked ? amountValidation : "");
  const lockValidation = validation || amountValidation;
  const writable =
    Boolean(data.sectionsAvailable) &&
    canEdit &&
    !closed &&
    (!locked || (editingLocked && !hasProjects));
  const monetaryControlsLocked = !canEdit || locked || closed || busy;
  const protection=locked&&editingLocked?budgetProtectionIssue(data.sections||[],sections):null;
  const versions=data.budgetVersions||[];
  const nextVersion=(versions[versions.length-1]?.version||1)+1;
  const startReadjustment = () => {
    const latest = openingSections(data);
    expectedVersion.current = data.sectionsVersion || 0;
    baseline.current = JSON.stringify({
      sections: latest,
      adjustmentReason: "",
      pettyLimit,
      requestLimit,
      liquidationDueDays,
      allowReceiptOverride,
      threshold,
      notes,
      approvalFlowThresholds,
    });
    setSections(latest);
    setAdjustmentReason("");
    setMessage("");
    setSaveError(null);
    setEditingLocked(true);
  };
  const updateThresholdRuleValue = (
    flowKey: string,
    ruleIndex: number,
    nextValue: number,
  ) => {
    if (monetaryControlsLocked) return;
    setApprovalFlowThresholds((current) => {
      const existing = current[flowKey] ?? [];
      return {
        ...current,
        [flowKey]: existing.map((rule, idx) =>
          idx === ruleIndex ? { ...rule, value: nextValue } : rule,
        ),
      };
    });
  };
  const persistDraft = () => {
    const effectivePettyCap = locked ? resolvePettyCashCap(data) : pettyLimit;
    const effectiveReceiptCap = locked ? resolvePerReceiptLimit(data) : requestLimit;
    const effectiveDueDays = locked ? resolveLiquidationDueDays(data) : liquidationDueDays;
    const effectiveAllowOverride = locked
      ? resolveAllowReceiptOverride(data)
      : allowReceiptOverride;
    const hasSyncedThresholds = Object.keys(approvalFlowThresholds).length > 0;
    return saveBudgetSections({
      orgId,
      fiscalYear,
      sections,
      expectedVersion: expectedVersion.current,
      reason: adjustmentReason,
      settings: {
        pettyCashLimit: effectivePettyCap,
        dailyReleaseLimit: effectivePettyCap,
        perReceiptLimit: effectiveReceiptCap,
        liquidationDueDays: effectiveDueDays,
        allowReceiptOverride: effectiveAllowOverride,
        threshold,
        notes,
        ...(!locked && hasSyncedThresholds ? { approvalFlowThresholds } : {}),
      },
    });
  };
  const save = async () => {
    if (pending.current || !writable || validation || protection || !data.sectionsAvailable || (locked && !adjustmentReason.trim()))
      return;
    pending.current = true;
    draft.pendingRef.current = true;
    setBusy(true);
    setMessage("");
    setSaveError(null);
    try {
      if (locked && !(await confirmation.confirm({ title: "Record account adjustment?", description: `FY ${fiscalYear}: ${peso.format(data.summary?.approvedAmount || 0)} → ${peso.format(total)}. ${adjustmentReason}. Previous accounts stay in the audit history; funded rows cannot be erased.`, actionLabel: "Record adjustment" }))) return;
      await persistDraft();
      baseline.current = JSON.stringify({
        sections,
        adjustmentReason: "",
        pettyLimit,
        requestLimit,
        liquidationDueDays,
        allowReceiptOverride,
        threshold,
        notes,
        approvalFlowThresholds,
      });
      setAdjustmentReason("");
      setEditingLocked(false);
      draft.markClean();
      const successMessage = locked ? "Account adjustment recorded." : "Annual budget draft saved.";
      setMessage(successMessage);
      await onChanged();
      toast(successMessage, "success");
    } catch (error) {
      const wrapped = new Error(
        financialErrorMessage(
          error,
          "We couldn’t save the annual budget draft. Check the current budget before resubmitting.",
        ),
      ) as Error & { protection?: BudgetProtection };
      wrapped.protection = (error as { protection?: BudgetProtection } | null)?.protection;
      setSaveError(wrapped);
      toast(wrapped.message, "error");
    } finally {
      pending.current = false;
      draft.pendingRef.current = false;
      setBusy(false);
    }
  };
  const lock = async () => {
    if (
      pending.current ||
      !canEdit ||
      locked ||
      total <= 0 ||
      lockValidation ||
      !data.sectionsAvailable ||
      financialOutcome(lockKey)
    )
      return;
    pending.current = true;
    draft.pendingRef.current = true;
    setBusy(true);
    setMessage("");
    setSaveError(null);
    let locking = false;
    try {
      if (
        !(await confirmation.confirm({
          title: "Lock annual Office budget?",
          description: `FY ${fiscalYear} · ${peso.format(total)}. Locking records the original appropriation and freezes monetary limits & approval flow thresholds for this year. Office Petty Cash Revolving Fund Cap ${peso.format(pettyLimit)}; single-receipt limit ${peso.format(requestLimit)}; liquidation due after ${liquidationDueDays} days.`,
          actionLabel: "Save and lock",
        }))
      )
        return;
      const budgetId = await persistDraft();
      baseline.current = snapshot;
      setMessage("Budget draft saved. Recording lock…");
      locking = true;
      await lockDepartmentFiscalBudget(budgetId);
      recordFinancialOutcome(lockKey, "saved");
      draft.markClean();
      setMessage("Annual budget saved and locked.");
      await onChanged();
      toast("Annual budget saved and locked.", "success");
    } catch (error) {
      if (
        locking &&
        !financialOutcome(lockKey) &&
        financialFailureIsUncertain(error)
      )
        recordFinancialOutcome(lockKey, "uncertain");
      const msg = locking
        ? financialWriteFeedback(error, {
            outcome: financialOutcome(lockKey),
            submitted: true,
            action: "The budget lock",
            record: "the annual budget",
            draft: "The budget draft is saved.",
          })
        : financialErrorMessage(
            error,
            "We couldn’t finish saving and locking the budget. Check the current annual budget before proceeding.",
          );
      setSaveError(new Error(msg));
      toast(msg, "error");
    } finally {
      pending.current = false;
      draft.pendingRef.current = false;
      setBusy(false);
    }
  };

  const renderedFlows = useMemo(() => {
    const knownKeys = new Set(SYNCED_APPROVAL_FLOWS.map((f) => f.key));
    const extras = Object.keys(approvalFlowThresholds)
      .filter((key) => !knownKeys.has(key))
      .map((key) => ({
        key,
        label: key.replace(/_/g, " "),
        description: "Synced approval flow amount rule.",
      }));
    return [...SYNCED_APPROVAL_FLOWS, ...extras];
  }, [approvalFlowThresholds]);

  const livePettyCapDisplay = peso.format(Number.isFinite(pettyLimit) ? pettyLimit : 0);
  const liveReceiptLimitDisplay = peso.format(Number.isFinite(requestLimit) ? requestLimit : 0);
  const liveDueDaysDisplay = Number.isFinite(liquidationDueDays)
    ? liquidationDueDays
    : DEFAULT_LIQUIDATION_DUE_DAYS;

  return (
    <div className="space-y-4">
      {confirmation.dialog}
      {financialOutcome(lockKey) === "uncertain" && (
        <button
          type="button"
          className="rounded-lg border p-3 text-sm"
          onClick={() => void onChanged()}
        >
          Refresh annual budget status before another write
        </button>
      )}
      {!locked && !closed && syncAt && (
        <div
          role="status"
          aria-label="Approval flow threshold sync notice"
          className="flex items-start gap-2.5 rounded-[10px] border border-sky-200 bg-sky-50/80 px-4 py-3 text-[12px] text-sky-950"
        >
          <RefreshCw size={15} className="mt-0.5 shrink-0 text-sky-700" aria-hidden="true" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <strong className="font-semibold text-sky-950">
                Money thresholds updated in Approval Flows
              </strong>
              <span className="text-[11px] text-sky-800">
                Updated by {syncByName || "Admin"} · {formatManilaDateTime(syncAt, "—")}
              </span>
            </div>
            {syncSummary && (
              <p className="text-[12px] leading-relaxed text-sky-900">{syncSummary}</p>
            )}
            <p className="text-[11.5px] text-sky-800">
              Review these synced thresholds below before locking the FY {fiscalYear} annual budget.
            </p>
          </div>
        </div>
      )}
      <section className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
        <div className="eflow-budget-annual-summary">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Annual office budget
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span>Fiscal year {fiscalYear}</span>
              {data.summary?.updatedAt && (
                <span>· Updated {formatManilaDateTime(data.summary.updatedAt, '—')}</span>
              )}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              Total Budget
            </div>
            <div className="mt-0.5 text-[22px] font-semibold text-foreground tabular-nums">
              {peso.format(total)}
            </div>
          </div>
        </div>
        <div className="pt-4">
        {locked && (
          <div className="mb-4 flex items-center gap-2 rounded-[6px] border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <LockKeyhole size={14} className="shrink-0 text-primary" />
            <span>
              Budget locked. Project funding and verified expenses are tracked against these approved accounts.
            </span>
            {canEdit && !editingLocked && data.sectionsAvailable && (
              <button
                type="button"
                className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-[6px] bg-primary px-3 text-xs font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-40"
                disabled={hasProjects}
                aria-describedby={hasProjects ? "office-budget-readjustment-reason" : undefined}
                onClick={startReadjustment}
              >
                Readjust budget
              </button>
            )}
          </div>
        )}
        {!canEdit && !locked && (
          <div className="eflow-budget-warning mb-4 flex gap-2 rounded-[6px] p-3 text-xs">
            <AlertTriangle size={14} className="shrink-0" />
            Only the assigned Head can prepare and lock the annual budget.
            Members can monitor it and approve operational requests.
          </div>
        )}
        {!data.sectionsAvailable ? (
          <div role="status" className="text-[12px]">
            <p className="text-amber-800">Account editing is temporarily unavailable. Your saved budget has not been reset.</p>
            {data.summary ? (
              <dl className="mt-3 flex items-center justify-between rounded-[6px] bg-muted p-3">
                <dt>Saved annual budget · FY {fiscalYear}</dt>
                <dd className="font-semibold tabular-nums">{peso.format(data.summary.approvedAmount)}</dd>
              </dl>
            ) : <p className="mt-2 text-muted-foreground">No annual budget has been saved for this year.</p>}
            <button type="button" disabled={busy} onClick={() => void onChanged()} className="mt-3 rounded-[6px] border px-3 py-2">Refresh budget</button>
          </div>
        ) : (
          <>
            {locked&&!canEdit&&<p className="mb-3 text-[13px] text-muted-foreground">Only the office Head can readjust this budget.</p>}
            {locked && canEdit && hasProjects && <p id="office-budget-readjustment-reason" className="mb-3 text-[13px] text-muted-foreground">You can only readjust the Office Budget when the Office has no projects.</p>}
            {sections.some(section => !section.retired && section.name === "Unclassified opening appropriation") && <p className="mb-3 text-[12px] text-muted-foreground">Your previously saved budget starts as one account. Rename it or divide it into your real accounts. Changing a locked amount requires a reason.</p>}
            <BudgetSectionEditor fiscalYear={fiscalYear} scheduleEnabled={data.releaseScheduleAvailable===true} sections={sections} onChange={setSections} disabled={!writable || busy} />
          </>
        )}
        {editingLocked && <label className="mt-4 block"><span className="text-[13px] font-medium">Reason for adjustment (required)</span><textarea disabled={busy || !writable} maxLength={INPUT_LIMITS.FUNDING_REASON} value={adjustmentReason} onChange={e => setAdjustmentReason(e.target.value)} className="mt-1 w-full rounded-[6px] border border-border bg-card p-3 text-[13px]" placeholder="Explain what changed and why." /><div className="mt-1 flex items-center justify-between gap-2"><p className="text-[12px] text-muted-foreground">Saving creates V{nextVersion}.</p><FieldLengthHint length={adjustmentReason.length} max={INPUT_LIMITS.FUNDING_REASON} /></div></label>}
        <BudgetProtectionAlert protection={protection||saveError?.protection} error={saveError}/>
        {lockValidation && <p role="alert" className="mt-3 text-[12px] text-destructive">{lockValidation}</p>}
        </div>
      </section>
      <section className="rounded-[10px] border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="rounded-[8px] bg-primary/10 p-2 text-primary">
              <CalendarClock size={16} />
            </div>
            <div>
              <h3 className="text-[14px] font-semibold text-foreground">
                Cash release and receipt rules
              </h3>
              <p className="mt-0.5 max-w-3xl text-[12px] leading-relaxed text-muted-foreground">
                Configure your office’s revolving petty cash pot, single-receipt
                cap, receipt deadline, and year-end spending target. Active
                policy: <strong className="font-medium text-foreground">{livePettyCapDisplay}</strong>{" "}
                revolving petty cash cap (refilled manually by Accounting) ·{" "}
                <strong className="font-medium text-foreground">{liveReceiptLimitDisplay}</strong>{" "}
                per receipt{allowReceiptOverride ? " (written override allowed)" : ""} ·{" "}
                <strong className="font-medium text-foreground">{liveDueDaysDisplay}-day</strong>{" "}
                liquidation window.
              </p>
            </div>
          </div>
          {locked && (
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
              <LockKeyhole size={12} className="text-primary" aria-hidden="true" />
              Frozen while FY {fiscalYear} Office Budget is locked
            </span>
          )}
        </div>
        <div className="mt-4 grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]">
          <NumberField
            money
            max={INPUT_LIMITS.MONEY_MAX_BUDGET}
            label="Office Petty Cash Revolving Fund Cap (₱)"
            hint="Total revolving petty cash pot for this office (not a daily limit). Only refills when Accounting manually clicks Replenish."
            value={pettyLimit}
            onChange={setPettyLimit}
            disabled={monetaryControlsLocked}
          />
          <NumberField
            money
            max={INPUT_LIMITS.MONEY_MAX_BUDGET}
            label="Single-receipt review limit (₱)"
            hint={
              allowReceiptOverride
                ? "Receipts above this amount require a written override reason."
                : "Maximum amount allowed per single receipt (override disabled)."
            }
            value={requestLimit}
            onChange={setRequestLimit}
            disabled={monetaryControlsLocked}
          />
          <NumberField
            isDays
            max={INPUT_LIMITS.DAYS_REVIEW_MAX}
            label="Days to submit receipts"
            hint="Days after receiving cash to turn in receipts and change."
            value={liquidationDueDays}
            onChange={setLiquidationDueDays}
            disabled={monetaryControlsLocked}
          />
          <NumberField
            max={INPUT_LIMITS.PERCENT_MAX}
            label="Q4 budget spending goal (%)"
            hint="Target share of the annual budget to use by Q4."
            value={threshold}
            onChange={setThreshold}
            disabled={!writable || busy}
          />
        </div>
        <label className="mt-4 flex items-start gap-3 rounded-[14px] border border-border bg-muted/50 p-3">
          <input
            type="checkbox"
            disabled={monetaryControlsLocked}
            checked={allowReceiptOverride}
            onChange={(event) => setAllowReceiptOverride(event.target.checked)}
            className="mt-0.5"
          />
          <ReceiptText size={14} className="mt-0.5 text-muted-foreground" />
          <span>
            <span className="block text-[12px] font-medium text-foreground">
              Allow receipts above the single-receipt limit with a written reason
            </span>
            <span className="mt-0.5 block text-[12px] text-secondary-foreground">
              When turned on, staff can submit a receipt above{" "}
              <span className="font-medium tabular-nums">{liveReceiptLimitDisplay}</span> if
              they explain why. Reviewers will see the override reason.
            </span>
          </span>
        </label>

        {/* Rule 6 Synced Approval Flow Money Thresholds */}
        <div
          className="mt-4 rounded-[12px] border border-border bg-muted/25 p-4"
          aria-label="Approval flow money thresholds"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GitBranch size={14} className="text-primary" aria-hidden="true" />
              <h4 className="text-[12.5px] font-semibold text-foreground">
                Approval flow money thresholds
              </h4>
            </div>
            {locked ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                <LockKeyhole size={11} className="text-primary" aria-hidden="true" />
                Frozen while FY {fiscalYear} Office Budget is locked
              </span>
            ) : (
              <span className="text-[11px] text-muted-foreground">
                Synced bi-directionally with Approval Flows while draft
              </span>
            )}
          </div>
          <div className="mt-3 divide-y divide-border/70 rounded-[8px] border border-border bg-card">
            {renderedFlows.map((flow) => {
              const rules = approvalFlowThresholds[flow.key] ?? [];
              const isPettyCashFlow = flow.key === "office_petty_cash_flow";
              return (
                <div
                  key={flow.key}
                  className="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-foreground">
                      {flow.label}
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      {flow.description}
                    </p>
                  </div>
                  {rules.length === 0 ? (
                    <span className="inline-flex w-fit shrink-0 items-center rounded-md border border-border bg-muted/50 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                      Direct routing (no ₱ split)
                    </span>
                  ) : (
                    <div className="flex flex-col gap-2 sm:min-w-[260px]">
                      {rules.map((rule, ruleIndex) => {
                        const ruleId = `${flow.key}:${rule.nodeKey || ruleIndex}`;
                        const opSymbol = THRESHOLD_OP_SYMBOL[rule.op] || "≥";
                        const opWord = THRESHOLD_OP_WORD[rule.op] || "At least";
                        const ruleError = thresholdValidation.byRuleKey[ruleId] || "";
                        return (
                          <label
                            key={ruleId}
                            className="flex flex-col gap-1"
                          >
                            <span className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
                              <span>
                                {flow.label} · {opWord} ({opSymbol} ₱)
                              </span>
                              {rule.label && (
                                <span className="truncate text-[10.5px] font-normal text-muted-foreground/80">
                                  {rule.label}
                                </span>
                              )}
                            </span>
                            <div className="flex items-center gap-2">
                              <span className="inline-flex h-9 min-w-[2rem] items-center justify-center rounded-lg border border-border bg-muted/60 px-2 text-[12px] font-semibold text-foreground">
                                {opSymbol}
                              </span>
                              <MoneyInput
                                aria-label={`${flow.label} threshold (${opSymbol} ₱)`}
                                min={0.01}
                                max={INPUT_LIMITS.MONEY_MAX_BUDGET}
                                availableMax={
                                  isPettyCashFlow && !locked && Number.isFinite(pettyLimit) && pettyLimit > 0
                                    ? pettyLimit
                                    : undefined
                                }
                                showCeilingHint
                                externalError={!locked ? ruleError || undefined : undefined}
                                step="0.01"
                                disabled={monetaryControlsLocked}
                                value={Number.isNaN(rule.value) ? "" : rule.value}
                                onValueChange={(raw) =>
                                  updateThresholdRuleValue(
                                    flow.key,
                                    ruleIndex,
                                    raw === "" ? NaN : Number(raw),
                                  )
                                }
                                className="h-9 w-full rounded-lg border border-neutral-200 px-3 text-[12px] tabular-nums disabled:bg-neutral-50"
                              />
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <label className="mt-4 block">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-neutral-700">
              Budget notes (optional)
            </span>
            <FieldLengthHint length={notes.length} max={INPUT_LIMITS.REASON} />
          </div>
          <textarea
            disabled={monetaryControlsLocked}
            maxLength={INPUT_LIMITS.REASON}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Add context or reminders for this year's budget…"
            rows={2}
            className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-[12px] disabled:bg-neutral-50"
          />
        </label>
      </section>
      {message && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-[13px] text-emerald-700"
        >
          {message}
        </div>
      )}
      {(writable || (locked && editingLocked && canEdit)) && (
        <div className="eflow-budget-form-actions">
          {locked&&<button type="button" disabled={busy} onClick={()=>{const saved=JSON.parse(baseline.current);setSections(saved.sections);setThreshold(saved.threshold);setAdjustmentReason('');setSaveError(null);setEditingLocked(false);draft.markClean();}} className="rounded-lg border px-4 py-2 text-[13px]">Cancel adjustment</button>}
          <button
            disabled={!writable || busy || Boolean(validation) || !!protection || (locked && !adjustmentReason.trim())}
            onClick={save}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-card px-4 text-[12px] font-medium text-foreground"
          >
            <Save size={12} /> {busy?'Saving…':locked ? `Save V${nextVersion}` : "Save draft"}
          </button>
          {!locked &&
          <button
            disabled={busy || total <= 0 || Boolean(lockValidation) || !data.sectionsAvailable || Boolean(financialOutcome(lockKey))}
            onClick={lock}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-[12px] font-medium text-primary-foreground disabled:opacity-40"
          >
            <LockKeyhole size={12} /> {busy ? "Locking…" : "Save & lock annual budget"}
          </button>}
        </div>
      )}
      {locked && (
        <LockedBudgetControls
          data={data}
          canManage={canEdit}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

function NumberField({
  label,
  hint,
  value,
  onChange,
  disabled,
  money = false,
  isDays = false,
  max,
}: {
  label: string;
  hint?: string;
  money?: boolean;
  isDays?: boolean;
  max?: number;
  value: number;
  onChange: (value: number) => void;
  disabled: boolean;
}) {
  const numericMax = max ?? (money ? INPUT_LIMITS.MONEY_MAX_BUDGET : isDays ? INPUT_LIMITS.DAYS_REVIEW_MAX : INPUT_LIMITS.PERCENT_MAX);
  const maxDigits = maxDigitsForNumber(numericMax);
  return (
    <div className="flex flex-col">
      <label className="block">
        <span className="text-[12px] font-medium text-neutral-700">{label}</span>
        {money ? (
          <MoneyInput
            min={0}
            max={numericMax}
            step="0.01"
            disabled={disabled}
            value={value}
            onValueChange={(raw) => onChange(Number(raw))}
            className="mt-1 h-10 w-full rounded-xl border border-neutral-200 px-3 text-[12px] tabular-nums disabled:bg-neutral-50"
          />
        ) : (
          <input
            type="number"
            min={isDays ? 1 : 0}
            max={numericMax}
            step={isDays ? 1 : 0.01}
            disabled={disabled}
            value={Number.isNaN(value) ? "" : value}
            onKeyDown={(event) => blockInvalidNumberKey(event, { allowDecimal: !isDays })}
            onChange={(event) => {
              const raw = event.target.value;
              if (raw === "") {
                onChange(NaN);
                return;
              }
              const intDigits = raw.replace(/^-/, "").split(".")[0].replace(/^0+(?=\d)/, "");
              if (intDigits.length > maxDigits) return;
              onChange(Number(raw));
            }}
            className="mt-1 h-10 w-full rounded-xl border border-neutral-200 px-3 text-[12px] tabular-nums disabled:bg-neutral-50"
          />
        )}
      </label>
      {hint && (
        <p className="mt-1 text-[11px] leading-snug text-neutral-500">
          {hint}
        </p>
      )}
    </div>
  );
}
