import { ActionBlockerGroup, type ActionBlockerItem } from '../../../components/ui/action-blockers';
import { WorkspaceTooltip } from '../../../components/ui/workspace/WorkspaceTooltip';
import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigationBlocker } from '../../../shared/navigationGuard';
import { AlertCircle, Clock3, Plus, Wallet, Check, Trash2, Undo2 } from 'lucide-react';
import { AuthContext } from '../../../contexts/authContextValue';
import { isAdminRole } from '../../../shared/roles';
import { BoundedTextarea } from '../../../components/ui/BoundedInput';
import { FieldValidationTooltip } from '../../../components/ui/FieldValidationTooltip';
import { MoneyInput } from '../../../components/ui/MoneyInput';
import { INPUT_LIMITS, textLengthError } from '../../../shared/inputLimits';
import { DecisionModal } from '../../../components/ui/DecisionModal';
import { useToast } from '../../../components/ui/Toast';
import { useConfirmation } from '../../../components/ui/useConfirmation';
import { getPhilippineYear } from '../../../shared/calendarDates';
import { formatManilaDateTime } from '../../../shared/calendarDisplay';
import { formatPeso, sumCentavos, toCentavos } from '../../../shared/currency';
import type { WorkflowActiveEntityState } from '../../workflows/types';
import {
  advanceWorkflowToken,
  fetchActiveEntityStates,
  WORKFLOWS_CHANGED_EVENT,
} from '../../workflows/services/workflowService';
import {
  ApprovalJourneyStrip,
  ApprovalStageBadgeButton,
} from '../../workflows/components/ApprovalJourneyStrip';
import { projectFlowCall, ProjectFlowError } from '../services/projectFlow';
import { FlowError } from './FlowError';
import { fundingEntryError, fundingErrorMessage, fundingHardError, fundingRowIssues } from '../fundingMessages';
import { readFundingDraft, storeFundingDraft, type FundingDraftRecovery } from '../fundingDraftRecovery';
import type { FundingDraft, ProjectFlow, ProjectFundingSource } from '../types';

type FundingDecision = {
  title: string;
  description: ReactNode;
  label: string;
  decision?: 'approve' | 'reject' | 'changes';
  requireReason?: boolean;
  children?: ReactNode;
  action: (reason: string) => Promise<unknown>;
  success: string;
};

function sortSourcesAlphabetically(list: ProjectFundingSource[]): ProjectFundingSource[] {
  return [...list].sort(
    (a, b) => a.year - b.year || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
  );
}

function FundingSourceSelect({
  id,
  value,
  sources,
  lines,
  index,
  wizard,
  currentYear,
  error,
  onChange,
  onBlur,
}: {
  id: string;
  value: string;
  sources: ProjectFundingSource[];
  lines: FundingDraft[];
  index: number;
  wizard: boolean;
  currentYear: number;
  error?: string;
  onChange: (partitionId: string) => void;
  onBlur?: () => void;
}) {
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const tooltipId = useId();
  const errorId = useId();
  const showTooltip = Boolean(error) && (focused || hovered);

  return (
    <div className="eflow-bounded-field">
      <select
        id={id}
        ref={selectRef}
        value={sources.some((source) => source.id === value) ? value : ''}
        aria-required="true"
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={[error ? errorId : undefined, showTooltip ? tooltipId : undefined].filter(Boolean).join(' ') || undefined}
        className={error ? 'eflow-field-invalid' : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          onBlur?.();
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">
          {wizard ? `Select a FY ${currentYear} Office Budget source` : 'Select fiscal year and account'}
        </option>
        {sources.map((source) => (
          <option
            key={source.id}
            value={source.id}
            disabled={lines.some((row, i) => i !== index && row.partitionId === source.id)}
          >
            FY {source.year} · {source.name} · {formatPeso(source.available)} available
          </option>
        ))}
      </select>
      <FieldValidationTooltip id={tooltipId} anchorRef={selectRef} message={error} open={showTooltip} tone="error" />
      {error && (
        <div id={errorId} className="eflow-bounded-meta">
          <span className="eflow-bounded-meta__hint" data-tone="error" role="alert">
            {error}
          </span>
        </div>
      )}
    </div>
  );
}

export function ProjectFundingPanel({
  data,
  reload,
  ensureProject,
  wizard = false,
  allowFundingEntry = true,
  onBusyChange,
  onDraftChange,
  onErrorChange,
  onUncertainChange,
  recoveryKey = '',
}: {
  data: ProjectFlow;
  reload: () => Promise<void>;
  /** Optional lazy project creator used in wizard preview mode before any DB project row exists. */
  ensureProject?: () => Promise<string>;
  wizard?: boolean;
  allowFundingEntry?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onDraftChange?: (dirty: boolean) => void;
  onErrorChange?: (hasError: boolean) => void;
  onUncertainChange?: (uncertain: boolean) => void;
  recoveryKey?: string;
}) {
  const auth = useContext(AuthContext);
  const isAdmin = isAdminRole(auth?.userProfile?.role);
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const [recovered] = useState(() => readFundingDraft(recoveryKey));
  const [lines, setLines] = useState<FundingDraft[]>(recovered?.lines ?? [{ partitionId: '', amount: 0 }]);
  const [reason, setReason] = useState(recovered?.reason ?? '');
  const [touchedSources, setTouchedSources] = useState<Record<number, boolean>>({});
  const [touchedAmounts, setTouchedAmounts] = useState<Record<number, boolean>>({});
  const [reasonTouched, setReasonTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const attempt = useRef<FundingDraftRecovery['request']>(recovered?.request);
  const [uncertain, setUncertain] = useState(!!recovered?.request);
  const inFlight = useRef(false);
  const [decision, setDecision] = useState<FundingDecision>();
  const [decisionReason, setDecisionReason] = useState('');
  const [fundingWfStates, setFundingWfStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const [cashWfStates, setCashWfStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const fundingIdsKey = useMemo(
    () => data.fundingRequests.map((item) => item.id).sort().join(','),
    [data.fundingRequests],
  );
  const cashIdsKey = useMemo(
    () =>
      data.requests
        .filter((item) =>
          ['pending', 'pending_leader_review', 'pending_department_approval'].includes(
            item.status,
          ),
        )
        .map((item) => item.id)
        .sort()
        .join(','),
    [data.requests],
  );
  useEffect(() => {
    const fundingIds = fundingIdsKey ? fundingIdsKey.split(',') : [];
    const cashIds = cashIdsKey ? cashIdsKey.split(',') : [];
    if (!fundingIds.length && !cashIds.length) {
      setFundingWfStates({});
      setCashWfStates({});
      return;
    }
    let active = true;
    const loadWf = () => {
      if (fundingIds.length) {
        void fetchActiveEntityStates('project_funding', fundingIds)
          .then((states) => {
            if (active) setFundingWfStates(states);
          })
          .catch(() => {});
      } else {
        setFundingWfStates({});
      }
      if (cashIds.length) {
        void fetchActiveEntityStates('petty_cash_request', cashIds)
          .then((states) => {
            if (active) setCashWfStates(states);
          })
          .catch(() => {});
      } else {
        setCashWfStates({});
      }
    };
    loadWf();
    if (typeof window === 'undefined') return () => { active = false; };
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadWf);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadWf);
    };
  }, [fundingIdsKey, cashIdsKey]);

  const total = sumCentavos(lines.map((line) => line.amount));
  const currentYear = getPhilippineYear();
  const canConfigure = data.canConfigure === true || data.canAuthorize === true;
  const sources = sortSourcesAlphabetically(
    data.sources.filter((source) => source.available > 0 && (!wizard || source.year === currentYear)),
  );
  const entryAllowed = data.canAllocate && (data.canAuthorize || canConfigure || !wizard);
  const noEligibleAccounting = data.hasEligibleAccountingStaff === false && data.canAuthorize;
  const entryHintId = useId();
  const activeSources = wizard ? sources : data.sources;
  const rowIssues = fundingRowIssues(lines, activeSources);
  const hardError = fundingHardError(lines, activeSources, reason);
  const reasonError = textLengthError(reason, 'Reason / approved authority reference', {
    required: true,
    min: 5,
    max: INPUT_LIMITS.FUNDING_REASON,
  });
  const visibleReasonError = reasonTouched || reason.length > 0 ? reasonError : '';
  const baseEntryIssue = fundingEntryError(lines, activeSources, reason) || reasonError;
  const entryIssue = noEligibleAccounting
    ? 'No active independent Accounting Staff is available in this office to certify funding.'
    : baseEntryIssue;
  const hasBlockingError = Boolean(hardError || noEligibleAccounting);
  const anyVisibleSourceError = lines.some((line, index) =>
    Boolean(rowIssues[index]?.sourceError || (touchedSources[index] && !line.partitionId)),
  );
  const anyVisibleAmountError = lines.some((line, index) =>
    Boolean(
      rowIssues[index]?.amountError ||
        (touchedAmounts[index] && (!Number.isFinite(line.amount) || toCentavos(line.amount) <= 0)),
    ),
  );
  const showEntryHint = Boolean(
    entryIssue &&
      !hardError &&
      !noEligibleAccounting &&
      !(entryIssue === 'Choose a budget source.' && anyVisibleSourceError) &&
      !(entryIssue === 'Enter an amount greater than zero.' && anyVisibleAmountError) &&
      !((entryIssue === 'Add a reason for this funding.' || entryIssue === reasonError) && Boolean(visibleReasonError)),
  );
  const draftDirty = !!reason.trim() || lines.some((line) => !!line.partitionId || line.amount !== 0);
  const [localSaved, setLocalSaved] = useState(false);

  useEffect(() => {
    setLocalSaved(storeFundingDraft(recoveryKey, draftDirty ? { lines, reason, request: attempt.current } : undefined));
  }, [recoveryKey, lines, reason, draftDirty, uncertain]);

  useNavigationBlocker({
    label: 'Unsaved project funding',
    dirty: allowFundingEntry && draftDirty && !localSaved,
    pending: busy || (uncertain && !localSaved),
    onDiscard: () => {
      setLines([{ partitionId: '', amount: 0 }]);
      setReason('');
      setTouchedSources({});
      setTouchedAmounts({});
      setReasonTouched(false);
    },
  });

  useEffect(
    () => () => {
      onBusyChange?.(false);
      onDraftChange?.(false);
      onErrorChange?.(false);
      onUncertainChange?.(false);
    },
    [onBusyChange, onDraftChange, onErrorChange, onUncertainChange],
  );
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);
  useEffect(() => onDraftChange?.(draftDirty), [draftDirty, onDraftChange]);
  useEffect(() => onErrorChange?.(hasBlockingError), [hasBlockingError, onErrorChange]);
  useEffect(() => onUncertainChange?.(uncertain), [uncertain, onUncertainChange]);

  async function run(action: () => Promise<unknown>, success: string, actionKey?: string) {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setBusyAction(actionKey ?? 'action');
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(success);
      toast(success, 'success');
      await reload();
      window.dispatchEvent(new Event('eflow:project-setup'));
      return true;
    } catch (e) {
      const message = fundingErrorMessage(e);
      setError(message);
      toast(message, 'error');
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
      setBusyAction(null);
    }
  }

  function confirmDecision(next: FundingDecision) {
    setDecisionReason('');
    setError('');
    setDecision(next);
  }

  const executeSubmitFunding = async () => {
    if (!entryAllowed || !navigator.onLine) {
      throw new Error('Reconnect and verify your project access before saving funding.');
    }
    if (!attempt.current && entryIssue) throw new Error(entryIssue);
    const operation = data.canAuthorize ? 'authorize_project_funding' : 'request_project_funding';
    if (attempt.current && attempt.current.operation !== operation) {
      throw new Error('The original funding authority is required to verify this request.');
    }

    const projectId = data.project.id || (ensureProject ? await ensureProject() : '');
    if (!projectId) throw new Error('Save the project details before submitting funding.');

    attempt.current ??= { id: crypto.randomUUID(), operation };
    storeFundingDraft(recoveryKey, { lines, reason, request: attempt.current });
    try {
      const receipt = await projectFlowCall<{ authorized?: number; requested?: number; status?: string }>(operation, {
        p_project: projectId,
        p_lines: lines,
        p_reason: reason.trim(),
        p_key: attempt.current.id,
      });
      if (wizard && operation === 'authorize_project_funding') {
        const confirmedAmount = Number(receipt?.authorized || 0) + Number(receipt?.requested || 0);
        if (!Number.isFinite(confirmedAmount) || confirmedAmount <= 0) {
          throw new Error('Could not confirm the funding submission. Verify the saved funding request.');
        }
      }
    } catch (e) {
      if (e instanceof ProjectFlowError && !uncertain) {
        attempt.current = undefined;
        storeFundingDraft(recoveryKey, { lines, reason });
      } else {
        setUncertain(true);
      }
      throw e;
    }
    attempt.current = undefined;
    storeFundingDraft(recoveryKey);
    setUncertain(false);
    setLines([{ partitionId: '', amount: 0 }]);
    setReason('');
    setTouchedSources({});
    setTouchedAmounts({});
    setReasonTouched(false);
  };

  const submitSuccessMessage = data.canAuthorize
    ? 'Submitted to Accounting Staff for independent funding certification.'
    : 'Funding request sent to the Office Head for endorsement and Accounting certification.';

  const verifySavedFunding = () => void run(executeSubmitFunding, submitSuccessMessage);

  const promptSubmitFunding = () => {
    if (entryIssue || busy) return;
    const summaryRows = lines.map((line, idx) => {
      const source = activeSources.find((item) => item.id === line.partitionId);
      return (
        <li key={`${line.partitionId}-${idx}`}>
          <span>{source ? `FY ${source.year} · ${source.name}` : 'Selected budget source'}</span>
          <strong>{formatPeso(line.amount)}</strong>
        </li>
      );
    });
    confirmDecision({
      title: data.canAuthorize ? 'Submit funding for Accounting certification?' : 'Submit project funding request?',
      description: data.canAuthorize
        ? 'Independent Accounting Staff must certify fund availability before funds are reserved. You can continue drafting the work plan while certification is pending.'
        : 'This sends your funding request to the Office Head for endorsement and then to independent Accounting Staff for certification.',
      label: data.canAuthorize ? 'Confirm & submit' : 'Confirm & request funding',
      decision: 'approve',
      requireReason: false,
      children: (
        <div className="pf-confirm-summary">
          <ul className="pf-confirm-lines">{summaryRows}</ul>
          <div className="pf-confirm-total">
            <span>Total funding submitted</span>
            <strong>{formatPeso(total)}</strong>
          </div>
          <p className="pf-confirm-reason">
            <strong>Authority / reason:</strong> {reason.trim()}
          </p>
        </div>
      ),
      action: executeSubmitFunding,
      success: submitSuccessMessage,
    });
  };

  const hasPendingAccounting = data.fundingRequests.some((request) => request.status === 'pending_accounting');
  const pendingTotal = sumCentavos(
    data.fundingRequests.map((request) =>
      typeof request.totalAmount === 'number'
        ? request.totalAmount
        : sumCentavos(request.lines.map((item) => Number(item?.amount || 0))),
    ),
  );
  const isClosed = ['completed', 'archived'].includes(data.project.status);
  const closeout = data.closeoutSummary;
  const hasReturnedToOffice = Boolean(closeout && toCentavos(closeout.returnedToOfficeBudget) > 0);
  const hasSupplemental = Boolean(closeout && toCentavos(closeout.supplementalBudgetAdded) > 0);
  const showHistoricalColumns = !wizard && Boolean(closeout) && (isClosed || hasReturnedToOffice || hasSupplemental);
  const hasAnyBudgetHistory = Boolean(closeout && toCentavos(closeout.totalCertifiedBudget) > 0);
  const showCloseoutActionColumn = !wizard && data.canAuthorize && data.project.status !== 'archived';

  const statusTone = data.project.funding_not_required
    ? 'neutral'
    : isClosed
      ? closeout && !closeout.isFullyReconciled && toCentavos(closeout.unreturnedBalance) > 0
        ? 'warning'
        : 'positive'
      : data.total > 0 || hasAnyBudgetHistory
        ? 'positive'
        : data.fundingRequests.length
          ? 'warning'
          : 'attention';
  const activePendingFundingStage =
    data.fundingRequests[0]?.workflowStageLabel ||
    (data.fundingRequests[0]?.id ? fundingWfStates[data.fundingRequests[0].id]?.nodeLabel : null);
  const statusLabel = data.project.funding_not_required
    ? 'Funding not required'
    : isClosed
      ? closeout && toCentavos(closeout.unreturnedBalance) > 0
        ? 'Closed · Unreturned funds'
        : 'Closed · Reconciled'
      : data.total > 0 || hasAnyBudgetHistory
        ? 'Funding certified'
        : activePendingFundingStage
          ? `Awaiting ${activePendingFundingStage}`
          : hasPendingAccounting
            ? 'Awaiting Accounting certification'
            : data.fundingRequests.length
              ? 'Awaiting Head endorsement'
              : 'Funding required · not yet certified';

  const summaryItems: [string, number][] =
    showHistoricalColumns && closeout
      ? [
          ['Budget before activation', closeout.budgetBeforeActivation],
          ...(hasSupplemental ? ([['Supplemental added', closeout.supplementalBudgetAdded]] as [string, number][]) : []),
          ['Actual spent', closeout.actualSpent],
          ['Returned to Office Budget', closeout.returnedToOfficeBudget],
          ...(!isClosed ? ([['Unallocated remaining', data.unallocated]] as [string, number][]) : []),
          ['Cash released', data.released],
          ['Cash returned', data.returned ?? 0],
          ...(!isClosed ? ([['Outstanding advances', data.outstanding ?? 0]] as [string, number][]) : []),
        ]
      : [
          ['Certified budget', data.total],
          ['Allocated to tasks', data.allocated],
          ['Unallocated', data.unallocated],
          ['Cash released', data.released],
          ['Actual spent', data.spent],
          ['Cash returned', data.returned ?? 0],
          ['Outstanding advances', data.outstanding ?? 0],
        ];

  return (
    <section className="pf-panel" aria-label="Project budget">
      <header>
        <div>
          <h2>
            <Wallet size={20} /> {isClosed ? 'Project financial closeout' : 'Project budget'}
          </h2>
          <p>
            {isClosed
              ? 'Preserved financial closeout record showing budget before activation, actual money spent, and unused funds returned to the Office Budget before completion.'
              : `Submit funding from named Office Budget sources${wizard ? ` for FY ${currentYear}` : ''}. Independent Accounting Staff must certify fund availability before funds are reserved.`}
          </p>
        </div>
        <span className="pf-status-badge" data-tone={statusTone}>
          {statusLabel}
        </span>
      </header>

      {wizard ? (
        (data.total > 0 || pendingTotal > 0) && (
          <div className="pf-wizard-funding-strip">
            <div>
              <small>Certified budget</small>
              <strong>{formatPeso(data.total)}</strong>
            </div>
            <div>
              <small>Pending certification</small>
              <strong>{formatPeso(pendingTotal)}</strong>
            </div>
            <div>
              <small>FY {currentYear} sources available</small>
              <strong>{sources.length}</strong>
            </div>
          </div>
        )
      ) : (
        <div className="pf-summary">
          {summaryItems.map(([label, value]) => (
            <div key={label}>
              <small>{label}</small>
              <strong>{formatPeso(Number(value))}</strong>
            </div>
          ))}
        </div>
      )}

      {data.funds.length > 0 && (
        <div className="pf-table-scroll">
          <table>
            <thead>
              <tr>
                <th>Funding source</th>
                <th>Fiscal year</th>
                {showHistoricalColumns ? (
                  <>
                    <th>Budget before activation</th>
                    <th>Actual spent</th>
                    <th>Returned to Office Budget</th>
                    {!isClosed && <th>Unallocated</th>}
                  </>
                ) : (
                  <>
                    <th>Certified</th>
                    <th>Unallocated</th>
                  </>
                )}
                {showCloseoutActionColumn && <th>Closeout</th>}
              </tr>
            </thead>
            <tbody>
              {data.funds.map((source) => {
                const returnedAmount = source.returned_to_office ?? 0;
                const returnedCompletely = toCentavos(source.available) <= 0 && toCentavos(returnedAmount) > 0;
                const initialAmount = source.budget_before_activation ?? source.total_certified ?? source.amount;
                const supplementalAmount = source.supplemental_added ?? 0;
                const spentAmount = source.actual_spent ?? 0;
                return (
                <tr key={source.id}>
                  <td>
                    <div>{source.name}</div>
                    {source.last_returned_at && toCentavos(returnedAmount) > 0 && (
                      <div className="text-[11px] text-neutral-500">
                        Returned {formatManilaDateTime(source.last_returned_at, '')}
                        {source.last_returned_by_name ? ` by ${source.last_returned_by_name}` : ''}
                      </div>
                    )}
                  </td>
                  <td>FY {source.fiscal_year}</td>
                  {showHistoricalColumns ? (
                    <>
                      <td className="tabular-nums">
                        <div>{formatPeso(initialAmount)}</div>
                        {toCentavos(supplementalAmount) > 0 && (
                          <div className="text-[11px] text-blue-700">+{formatPeso(supplementalAmount)} supplemental</div>
                        )}
                      </td>
                      <td className="tabular-nums">{formatPeso(spentAmount)}</td>
                      <td className="tabular-nums">{formatPeso(returnedAmount)}</td>
                      {!isClosed && <td className="tabular-nums">{formatPeso(source.available)}</td>}
                    </>
                  ) : (
                    <>
                      <td className="tabular-nums">{formatPeso(source.amount)}</td>
                      <td className="tabular-nums">{formatPeso(source.available)}</td>
                    </>
                  )}
                  {showCloseoutActionColumn && (
                    <td>
                      {returnedCompletely ? (
                        <WorkspaceTooltip
                          content={
                            source.last_returned_at
                              ? `Returned ${formatPeso(returnedAmount)} to Office Budget on ${formatManilaDateTime(source.last_returned_at, '')}.`
                              : `Returned ${formatPeso(returnedAmount)} to Office Budget.`
                          }
                        >
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-800">
                            <Check size={13} aria-hidden="true" />
                            Returned
                          </span>
                        </WorkspaceTooltip>
                      ) : (() => {
                        const returnDisabled = busy || toCentavos(source.available) <= 0;
                        const returnTip = !returnDisabled
                          ? `Return up to ${formatPeso(source.available)} of unallocated funds to Office Budget.`
                          : '';
                        return (
                          <WorkspaceTooltip content={returnTip} disabled={!returnTip}>
                            <span className="inline-flex">
                              <button
                                className="pf-closeout-button"
                                disabled={returnDisabled}
                                onClick={() => {
                                  const requestId = crypto.randomUUID();
                                  confirmDecision({
                                    title: 'Return unused funding to Office Budget',
                                    description:
                                      'Only the unallocated amount is returned to Office Budget. Task allocations, spending, and audit records stay preserved. ' +
                                      source.name +
                                      ' · ' +
                                      formatPeso(source.available),
                                    label: 'Return to Office Budget',
                                    decision: 'changes',
                                    requireReason: true,
                                    action: (r) =>
                                      projectFlowCall('release_project_funding', {
                                        p_project: data.project.id,
                                        p_source: source.id,
                                        p_amount: source.available,
                                        p_reason: r,
                                        p_key: requestId,
                                      }),
                                    success: 'Unused funding returned to Office Budget with an audit record.',
                                  });
                                }}
                              >
                                <Undo2 size={14} />
                                Return to Office Budget
                              </button>
                            </span>
                          </WorkspaceTooltip>
                        );
                      })()}
                    </td>
                  )}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {wizard && !data.canAuthorize && (
        <p className="pf-warning">
          You can request Office Budget funding below (requires Office Head endorsement and Accounting Staff
          certification), or select No funding required above.
        </p>
      )}
      {wizard && data.canAuthorize && !noEligibleAccounting && (
        <p className="pf-warning">
          Anti-corruption check: Head-submitted funding requires independent Accounting Staff certification before funds
          are locked. You can continue drafting the work plan after submitting.
        </p>
      )}
      {noEligibleAccounting && !data.project.funding_not_required && (
        <div className="pf-error pf-funding-error-banner" role="alert">
          <AlertCircle size={18} aria-hidden="true" />
          <div>
            <strong>Independent Accounting Staff required</strong>
            <p>
              No active independent Accounting Staff is available in this office to certify funding. Assign an active
              Accounting Staff account first, or choose <strong>No funding required</strong>.
            </p>
          </div>
        </div>
      )}

      {allowFundingEntry &&
        entryAllowed &&
        !data.project.funding_not_required &&
        !['completed', 'archived'].includes(data.project.status) && (
          <fieldset disabled={busy || uncertain} className="min-w-0 space-y-4">
            <h3>{data.canAuthorize ? 'Submit project funding for Accounting certification' : 'Request project funding'}</h3>
            {!sources.length && (
              <p className="pf-warning">
                {wizard
                  ? `No FY ${currentYear} Office Budget sources with available balances yet. Check the Office Budget balances first.`
                  : 'No funding is available from Office Budget. Check the Office Budget balances first.'}
              </p>
            )}
            {lines.map((line, index) => {
              const sourceList = uncertain
                ? sortSourcesAlphabetically(data.sources.filter((source) => !wizard || source.year === currentYear))
                : sources;
              const selectedSource = sourceList.find((source) => source.id === line.partitionId);
              const rowIssue = rowIssues[index];
              const sourceError =
                rowIssue?.sourceError ||
                (touchedSources[index] && !line.partitionId ? 'Choose a budget source.' : undefined);
              const amountError =
                rowIssue?.amountError ||
                (touchedAmounts[index] && (!Number.isFinite(line.amount) || toCentavos(line.amount) <= 0)
                  ? 'Enter an amount greater than ₱0.00.'
                  : undefined);
              const sourceFieldId = `${entryHintId}-source-${index}`;
              const amountFieldId = `${entryHintId}-amount-${index}`;
              const removeDisabled = lines.length === 1;
              return (
                <div key={index} className="pf-funding-row">
                  <div className="pf-field">
                    <label htmlFor={sourceFieldId}>
                      Office Budget source <span className="text-[var(--eflow-negative-text)]" aria-hidden="true">*</span>
                    </label>
                    <FundingSourceSelect
                      id={sourceFieldId}
                      value={line.partitionId}
                      sources={sourceList}
                      lines={lines}
                      index={index}
                      wizard={wizard}
                      currentYear={currentYear}
                      error={sourceError}
                      onBlur={() => setTouchedSources((prev) => ({ ...prev, [index]: true }))}
                      onChange={(partitionId) => {
                        setTouchedSources((prev) => ({ ...prev, [index]: true }));
                        setLines((rows) => rows.map((row, i) => (i === index ? { ...row, partitionId } : row)));
                      }}
                    />
                  </div>
                  <div className="pf-field">
                    <label htmlFor={amountFieldId}>
                      Amount <span className="text-[var(--eflow-negative-text)]" aria-hidden="true">*</span>
                    </label>
                    <MoneyInput
                      id={amountFieldId}
                      min="0"
                      max={INPUT_LIMITS.MONEY_MAX_BUDGET}
                      availableMax={selectedSource?.available}
                      showCeilingHint={Boolean(selectedSource) || Boolean(amountError)}
                      externalError={amountError}
                      step="0.01"
                      value={line.amount || ''}
                      onBlur={() => setTouchedAmounts((prev) => ({ ...prev, [index]: true }))}
                      onValueChange={(value) => {
                        setTouchedAmounts((prev) => ({ ...prev, [index]: true }));
                        setLines((rows) => rows.map((row, i) => (i === index ? { ...row, amount: Number(value) } : row)));
                      }}
                    />
                  </div>
                  <WorkspaceTooltip content={!removeDisabled ? `Remove funding row ${index + 1}` : ''} disabled={removeDisabled}>
                    <span className="inline-flex">
                      <button
                        type="button"
                        className="pf-remove-funding"
                        aria-label={`Remove funding row ${index + 1}`}
                        disabled={removeDisabled}
                        onClick={() => {
                          setLines((rows) => rows.filter((_, i) => i !== index));
                          const shiftMap = (prev: Record<number, boolean>) => {
                            const next: Record<number, boolean> = {};
                            Object.entries(prev).forEach(([k, v]) => {
                              const idx = Number(k);
                              if (idx < index) next[idx] = v;
                              else if (idx > index) next[idx - 1] = v;
                            });
                            return next;
                          };
                          setTouchedSources(shiftMap);
                          setTouchedAmounts(shiftMap);
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    </span>
                  </WorkspaceTooltip>
                </div>
              );
            })}
            {hardError && !noEligibleAccounting && (
              <div id={entryHintId} className="pf-error pf-funding-error-banner" role="alert">
                <AlertCircle size={18} aria-hidden="true" />
                <div>
                  <strong>{hardError.title}</strong>
                  <p>{hardError.detail}</p>
                </div>
              </div>
            )}
            <button
              type="button"
              disabled={lines.length >= sources.length}
              onClick={() =>
                setLines((rows) => (rows.length >= sources.length ? rows : [...rows, { partitionId: '', amount: 0 }]))
              }
            >
              <Plus size={16} />
              Add funding source
            </button>
            <div className="pf-field">
              <label htmlFor={`${entryHintId}-reason`}>
                Reason / approved authority reference <span className="text-[var(--eflow-negative-text)]" aria-hidden="true">*</span>
              </label>
              <BoundedTextarea
                id={`${entryHintId}-reason`}
                value={reason}
                aria-required="true"
                maxLength={INPUT_LIMITS.FUNDING_REASON}
                error={visibleReasonError || undefined}
                placeholder="State the approved work program, resolution, or authority reference (at least 5 characters)."
                onChange={(e) => {
                  setReason(e.target.value);
                  if (!reasonTouched) setReasonTouched(true);
                }}
                onBlur={() => setReasonTouched(true)}
              />
            </div>
            {showEntryHint && (
              <p id={entryHintId} className="pf-entry-hint">
                {entryIssue}
              </p>
            )}
            <div className="pf-actions">
              <strong className="pf-funding-total" data-over={hardError ? 'true' : undefined}>
                Additional funding total: {formatPeso(total)}
              </strong>
              <button
                type="button"
                className="pf-primary disabled:cursor-not-allowed"
                aria-describedby={showEntryHint ? entryHintId : undefined}
                disabled={!!entryIssue || busy}
                onClick={promptSubmitFunding}
              >
                <Check size={16} />
                {busy
                  ? 'Saving…'
                  : data.canAuthorize
                    ? 'Submit for Accounting certification'
                    : 'Request funding'}
              </button>
            </div>
          </fieldset>
        )}

      {data.fundingRequests.map((request) => {
        const isAccountingStage = request.status === 'pending_accounting';
        const requestTotal =
          typeof request.totalAmount === 'number'
            ? request.totalAmount
            : sumCentavos(request.lines.map((item) => Number(item?.amount || 0)));
        const wf = fundingWfStates[request.id];
        const tokenId = request.workflowTokenId || wf?.tokenId || null;
        const stageLabel = request.workflowStageLabel || wf?.nodeLabel || null;
        const roleLabel = request.workflowRoleLabel || wf?.targetRoleLabel || null;
        const dueAt = request.workflowDueAt || wf?.dueAt || null;
        const dueLabel = dueAt ? formatManilaDateTime(dueAt, '') : '';
        const showQuorum = Boolean(
          wf && wf.approvalPolicy === 'all_in_scope' && wf.approvalsRequired > 1,
        );
        const canActViaWorkflow = Boolean(
          !isAdmin &&
            tokenId &&
            (request.canActWorkflow || wf?.canAct || request.canEndorse || request.canCertify),
        );
        const canEndorse = !isAdmin && (request.canEndorse ?? (data.canAuthorize && !isAccountingStage));
        const canCertify = !isAdmin && request.canCertify === true;
        const canCancel = !isAdmin && request.canCancel === true;
        const canReturnViaWorkflow = Boolean(tokenId && wf?.canReturn);
        const canRejectViaWorkflow = tokenId ? (wf ? wf.canReject : true) : true;
        const submittedAt = request.created_at ? formatManilaDateTime(request.created_at, '') : '';
        const primaryWorkflowLabel =
          canCertify && isAccountingStage
            ? 'Certify & reserve funds'
            : canEndorse && !isAccountingStage
              ? 'Endorse for Accounting'
              : 'Approve funding';
        const primaryWorkflowRemark =
          canCertify && isAccountingStage
            ? 'Certified fund availability'
            : canEndorse && !isAccountingStage
              ? 'Endorsed for Accounting certification'
              : `Approved at ${stageLabel || 'Project Funding'}`;
        return (
          <article key={request.id} className="pf-warning">
            <div className="flex flex-wrap items-center gap-2">
              <strong>
                {stageLabel
                  ? stageLabel
                  : isAccountingStage
                    ? 'Head-endorsed · Awaiting Accounting Staff certification'
                    : 'Pending Office Head endorsement'}{' '}
                · {formatPeso(requestTotal)}
              </strong>
              {wf?.instanceId && typeof ApprovalStageBadgeButton === 'function' && (
                <ApprovalStageBadgeButton
                  entityType="project_funding"
                  entityId={request.id}
                  entityTitle={`Project Funding · ${formatPeso(requestTotal)}`}
                  workflowState={wf}
                />
              )}
              {roleLabel && (
                <span className="inline-flex items-center rounded-[5px] border border-amber-300/70 bg-white/80 px-2 py-0.5 text-[11px] font-medium text-neutral-800">
                  {roleLabel}
                </span>
              )}
              {showQuorum && wf && (
                <span className="inline-flex items-center rounded-[5px] border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-blue-800">
                  {wf.approvalsRecorded} of {wf.approvalsRequired} approved
                </span>
              )}
              {dueLabel && (
                <span className="inline-flex items-center gap-1 rounded-[5px] border border-amber-300/70 bg-white/80 px-2 py-0.5 text-[11px] font-medium text-neutral-700">
                  <Clock3 size={11} aria-hidden="true" />
                  Due {dueLabel}
                </span>
              )}
            </div>
            {wf?.instanceId && typeof ApprovalJourneyStrip === 'function' && (
              <div className="my-2">
                <ApprovalJourneyStrip
                  entityType="project_funding"
                  entityId={request.id}
                  entityTitle={`Project Funding · ${formatPeso(requestTotal)}`}
                  compact
                />
              </div>
            )}
            <p>{request.reason}</p>
            {(request.actorName || submittedAt) && (
              <p className="text-xs opacity-80">
                {request.actorName ? `Requested by ${request.actorName}` : ''}
                {request.headApprovedByName ? ` · Endorsed by ${request.headApprovedByName}` : ''}
                {submittedAt ? `${request.actorName || request.headApprovedByName ? ' · ' : ''}Submitted ${submittedAt}` : ''}
              </p>
            )}
            <div className="pf-actions">
              {canActViaWorkflow && tokenId ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    className="pf-primary"
                    onClick={() =>
                      confirmDecision({
                        title: stageLabel
                          ? `Approve "${stageLabel}"?`
                          : `${primaryWorkflowLabel}?`,
                        description: `Approve ${formatPeso(requestTotal)} at ${stageLabel || 'current workflow stage'}${roleLabel ? ` (${roleLabel})` : ''}. Funds are reserved once all workflow approval steps pass.`,
                        label: primaryWorkflowLabel,
                        decision: 'approve',
                        requireReason: false,
                        action: () => advanceWorkflowToken(tokenId, 'approve', primaryWorkflowRemark),
                        success:
                          canCertify && isAccountingStage
                            ? 'Project funding certified and reserved.'
                            : 'Project funding approval recorded.',
                      })
                    }
                  >
                    {primaryWorkflowLabel}
                  </button>
                  {canReturnViaWorkflow && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        confirmDecision({
                          title: 'Return funding request for revision',
                          description: request.reason,
                          label: 'Return for revision',
                          decision: 'changes',
                          requireReason: true,
                          action: (r) => advanceWorkflowToken(tokenId, 'return', r),
                          success: 'Funding request returned for revision.',
                        })
                      }
                    >
                      Return
                    </button>
                  )}
                  {canRejectViaWorkflow && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        confirmDecision({
                          title: isAccountingStage ? 'Decline funding certification' : 'Decline funding request',
                          description: request.reason,
                          label: isAccountingStage ? 'Decline certification' : 'Decline funding request',
                          decision: 'reject',
                          requireReason: true,
                          action: (r) => advanceWorkflowToken(tokenId, 'reject', r),
                          success: 'Funding request declined.',
                        })
                      }
                    >
                      Decline
                    </button>
                  )}
                </>
              ) : (
                <>
                  {!tokenId && canEndorse && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        className="pf-primary"
                        onClick={() =>
                          confirmDecision({
                            title: 'Endorse funding request for Accounting?',
                            description: `Endorse ${formatPeso(requestTotal)} and forward it to independent Accounting Staff for fund-availability certification.`,
                            label: 'Endorse for Accounting',
                            decision: 'approve',
                            requireReason: false,
                            action: () =>
                              projectFlowCall('decide_project_funding', {
                                p_request: request.id,
                                p_approve: true,
                                p_reason: 'Endorsed by Office Head for Accounting certification',
                              }),
                            success: 'Endorsed and forwarded to Accounting Staff for certification.',
                          })
                        }
                      >
                        Endorse for Accounting
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          confirmDecision({
                            title: 'Decline funding request',
                            description: request.reason,
                            label: 'Decline funding request',
                            decision: 'changes',
                            requireReason: true,
                            action: (r) =>
                              projectFlowCall('decide_project_funding', {
                                p_request: request.id,
                                p_approve: false,
                                p_reason: r,
                              }),
                            success: 'Funding request declined.',
                          })
                        }
                      >
                        Decline
                      </button>
                    </>
                  )}
                  {!tokenId && canCertify && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        className="pf-primary"
                        onClick={() =>
                          confirmDecision({
                            title: 'Certify & reserve project funding?',
                            description: `Certifying locks ${formatPeso(requestTotal)} from the Office Budget to this project and records a binding ledger entry.`,
                            label: 'Certify & reserve funds',
                            decision: 'approve',
                            requireReason: false,
                            action: () =>
                              projectFlowCall('certify_project_funding', {
                                p_request: request.id,
                                p_approve: true,
                                p_reason: 'Certified fund availability by Accounting Staff',
                              }),
                            success: 'Project funding certified and reserved.',
                          })
                        }
                      >
                        Certify & reserve funds
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          confirmDecision({
                            title: 'Decline funding certification',
                            description: request.reason,
                            label: 'Decline certification',
                            decision: 'changes',
                            requireReason: true,
                            action: (r) =>
                              projectFlowCall('certify_project_funding', {
                                p_request: request.id,
                                p_approve: false,
                                p_reason: r,
                              }),
                            success: 'Funding certification declined.',
                          })
                        }
                      >
                        Decline
                      </button>
                    </>
                  )}
                  {!canEndorse && !canCertify && (() => {
                    const waitBlockers: ActionBlockerItem[] = stageLabel
                      ? [
                          {
                            id: `${request.id}-wf`,
                            category: isAccountingStage ? 'accounting_approval' : 'head_approval',
                            title: `Waiting on ${stageLabel}`,
                            detail: `Active workflow stage: ${stageLabel}${roleLabel ? ` (${roleLabel})` : ''}. Independent approver and separation-of-duties rules apply.`,
                            waitingOn: roleLabel || 'Assigned approver',
                            statusLabel: stageLabel,
                            amount: requestTotal,
                          },
                        ]
                      : isAccountingStage
                        ? [
                            {
                              id: `${request.id}-acct`,
                              category: 'accounting_approval',
                              title: 'Waiting for Financial Officer (Accounting) certification',
                              detail:
                                'Office Head endorsement is complete. An independent Financial Officer (Accounting) must certify fund availability before funds are locked.',
                              waitingOn: 'Financial Officer (Accounting)',
                              statusLabel: 'Step 2/2 · Pending Financial Officer',
                              amount: requestTotal,
                            },
                          ]
                        : [
                            {
                              id: `${request.id}-head`,
                              category: 'head_approval',
                              title: 'Waiting for Office Head endorsement',
                              detail:
                                'Step 1 of 2: The Office Head must endorse this funding request first.',
                              waitingOn: 'Office Head',
                              statusLabel: 'Step 1/2 · Pending Head',
                              amount: requestTotal,
                            },
                            {
                              id: `${request.id}-acct`,
                              category: 'accounting_approval',
                              title: 'Waiting for Financial Officer (Accounting) certification',
                              detail:
                                'Step 2 of 2: Independent Financial Officer (Accounting) certification follows Office Head endorsement.',
                              waitingOn: 'Financial Officer (Accounting)',
                              statusLabel: 'Step 2/2 · Queued',
                              amount: requestTotal,
                            },
                          ];
                    return (
                      <ActionBlockerGroup
                        actionLabel={stageLabel ? `Waiting on ${stageLabel}` : 'Certify & reserve funds'}
                        blockers={waitBlockers}
                        size="sm"
                      >
                        <button type="button" disabled>
                          {stageLabel ? `Waiting on ${stageLabel}` : 'Certify & reserve funds'}
                        </button>
                      </ActionBlockerGroup>
                    );
                  })()}
                </>
              )}
              {canCancel && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    confirmDecision({
                      title: 'Withdraw funding request',
                      description: `Withdraw ${formatPeso(requestTotal)} request so you can revise funding or choose No funding required.`,
                      label: 'Withdraw request',
                      decision: 'changes',
                      requireReason: true,
                      action: (r) =>
                        projectFlowCall('cancel_project_funding_request', {
                          p_request: request.id,
                          p_reason: r,
                        }),
                      success: 'Funding request withdrawn.',
                    })
                  }
                >
                  Withdraw request
                </button>
              )}
            </div>
          </article>
        );
      })}

      {!wizard && data.canAllocate && data.taskFunding?.length > 0 && (
        <section>
          <h3>Task allocations</h3>
          {data.taskFunding.map((line) => {
            const returnTaskDisabled = busy || toCentavos(line.available) <= 0;
            const returnTaskTip = !returnTaskDisabled
              ? `Return ${formatPeso(line.available)} of unused task funds back to the project budget.`
              : '';
            return (
              <div key={line.id} className="pf-actions py-2">
                <span>
                  {line.task} · {line.source} · {formatPeso(line.amount)} allocated · {formatPeso(line.available)} unused
                </span>
                <WorkspaceTooltip content={returnTaskTip} disabled={!returnTaskTip}>
                  <span className="inline-flex">
                    <button
                      disabled={returnTaskDisabled}
                      onClick={() => {
                        const requestId = crypto.randomUUID();
                        confirmDecision({
                          title: 'Return unused task funding',
                          description: line.task + ' · ' + formatPeso(line.available),
                          label: 'Return unused funding',
                          decision: 'changes',
                          requireReason: true,
                          action: (r) =>
                            projectFlowCall('release_project_task_funding', {
                              p_line: line.id,
                              p_amount: line.available,
                              p_reason: r,
                              p_key: requestId,
                            }),
                          success: 'Unused task funding returned to the project.',
                        });
                      }}
                    >
                      Return unused to project
                    </button>
                  </span>
                </WorkspaceTooltip>
              </div>
            );
          })}
        </section>
      )}

      {!wizard &&
        data.liquidations
          ?.filter((item) => item.canReview)
          .map((item) => (
            <section key={item.id}>
              <h3>Receipt endorsement · {item.purpose}</h3>
              <p>Declared spent: {formatPeso(item.spent)}. Verify receipts in the cash record before endorsing.</p>
              <div className="pf-actions">
                <button
                  disabled={busy}
                  className="pf-primary"
                  onClick={() =>
                    void confirmation
                      .confirm({
                        title: 'Endorse receipt package?',
                        description: `Endorse ${item.purpose} (${formatPeso(item.spent)}) for Accounting settlement.`,
                        actionLabel: 'Endorse receipts',
                        tone: 'approve',
                      })
                      .then((accepted) => {
                        if (!accepted) return;
                        void run(
                          () =>
                            projectFlowCall('decide_petty_cash_liquidation_leader_review', {
                              p_liquidation_id: item.id,
                              p_approve: true,
                              p_reason: 'Project reviewer endorsed receipt package',
                            }),
                          'Receipt package endorsed for Accounting settlement.',
                          `endorse:${item.id}`,
                        );
                      })
                  }
                >
                  {busy && busyAction === `endorse:${item.id}` ? 'Working…' : 'Endorse receipts'}
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    confirmDecision({
                      title: 'Request receipt corrections',
                      description: item.purpose,
                      label: 'Request changes',
                      decision: 'changes',
                      requireReason: true,
                      action: (r) =>
                        projectFlowCall('decide_petty_cash_liquidation_leader_review', {
                          p_liquidation_id: item.id,
                          p_approve: false,
                          p_reason: r,
                        }),
                      success: 'Receipt package returned for changes.',
                    })
                  }
                >
                  Request changes
                </button>
              </div>
            </section>
          ))}

      {!wizard && data.requests.length > 0 && (
        <section>
          <h3>Project cash requests</h3>
          {data.requests.map((request) => {
            const wf = cashWfStates[request.id];
            const tokenId = request.workflowTokenId || wf?.tokenId || null;
            const stageLabel = request.workflowStageLabel || wf?.nodeLabel || null;
            const roleLabel = request.workflowRoleLabel || wf?.targetRoleLabel || null;
            const dueAt = request.workflowDueAt || wf?.dueAt || null;
            const dueLabel = dueAt ? formatManilaDateTime(dueAt, '') : '';
            const showQuorum = Boolean(
              wf && wf.approvalPolicy === 'all_in_scope' && wf.approvalsRequired > 1,
            );
            const canAct = !isAdmin && Boolean(
              request.canReview || request.canActWorkflow || (tokenId && wf?.canAct),
            );
            const canReturn = Boolean(tokenId && wf?.canReturn);
            const canReject = tokenId ? (wf ? wf.canReject : true) : true;
            return (
              <article key={request.id} className="border-b py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>
                    {request.purpose} · {formatPeso(request.amount)}
                  </strong>
                  {stageLabel && (
                    <span className="inline-flex items-center rounded-[5px] border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                      {stageLabel}
                    </span>
                  )}
                  {roleLabel && (
                    <span className="inline-flex items-center rounded-[5px] border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-foreground">
                      {roleLabel}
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
                <p>
                  {request.requester} · {stageLabel ? stageLabel : request.status.replace(/_/g, ' ')}
                  {!canAct && stageLabel && roleLabel ? ` · Waiting on: ${stageLabel} (${roleLabel})` : ''}
                </p>
                {canAct && (
                  <div className="pf-actions">
                    <button
                      className="pf-primary"
                      disabled={busy}
                      onClick={() =>
                        void confirmation
                          .confirm({
                            title: stageLabel ? `Approve "${stageLabel}"?` : 'Approve cash request?',
                            description: `Approve ${request.purpose} (${formatPeso(request.amount)})${stageLabel ? ` at ${stageLabel}` : ''}.`,
                            actionLabel: 'Approve cash request',
                            tone: 'approve',
                          })
                          .then((accepted) => {
                            if (!accepted) return;
                            void run(
                              () =>
                                tokenId
                                  ? advanceWorkflowToken(tokenId, 'approve', 'Approved')
                                  : projectFlowCall('decide_petty_cash_request', {
                                      p_request_id: request.id,
                                      p_approve: true,
                                      p_reason: 'Reviewed by project reviewer',
                                    }),
                              'Cash request approval recorded.',
                              `approve:${request.id}`,
                            );
                          })
                      }
                    >
                      {busy && busyAction === `approve:${request.id}` ? 'Working…' : 'Approve cash request'}
                    </button>
                    {canReturn && tokenId && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          confirmDecision({
                            title: 'Return cash request for correction',
                            description: request.purpose,
                            label: 'Return request',
                            decision: 'changes',
                            requireReason: true,
                            action: (r) => advanceWorkflowToken(tokenId, 'return', r),
                            success: 'Cash request returned for correction.',
                          })
                        }
                      >
                        Return request
                      </button>
                    )}
                    {canReject && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          confirmDecision({
                            title: 'Decline cash request',
                            description: request.purpose,
                            label: 'Decline cash request',
                            decision: tokenId ? 'reject' : 'changes',
                            requireReason: true,
                            action: (r) =>
                              tokenId
                                ? advanceWorkflowToken(tokenId, 'reject', r)
                                : projectFlowCall('decide_petty_cash_request', {
                                    p_request_id: request.id,
                                    p_approve: false,
                                    p_reason: r,
                                  }),
                            success: 'Cash request declined.',
                          })
                        }
                      >
                        Decline request
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </section>
      )}

      {uncertain && (
        <button className="pf-primary" disabled={busy || !entryAllowed} onClick={verifySavedFunding}>
          Verify saved funding request
        </button>
      )}

      {decision && (() => {
        const needsReason = decision.requireReason ?? true;
        return (
          <DecisionModal
            title={decision.title}
            description={decision.description}
            decision={decision.decision ?? 'changes'}
            confirmLabel={decision.label}
            requireReason={needsReason}
            minReasonLength={needsReason ? 5 : 0}
            maxReasonLength={INPUT_LIMITS.FUNDING_REASON}
            reason={needsReason ? decisionReason : undefined}
            onReasonChange={needsReason ? setDecisionReason : undefined}
            busy={busy}
            error={error}
            onCancel={() => {
              setDecision(undefined);
              setError('');
            }}
            onConfirm={() =>
              void run(() => decision.action(decisionReason.trim()), decision.success).then((saved) => {
                if (saved) setDecision(undefined);
              })
            }
          >
            {decision.children}
          </DecisionModal>
        );
      })()}

      {confirmation.dialog}
      <FlowError error={decision ? '' : error} />
      {notice && (
        <p role="status" className="pf-success">
          {notice}
        </p>
      )}
    </section>
  );
}
