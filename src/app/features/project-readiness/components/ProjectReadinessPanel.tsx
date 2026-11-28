import { readableUiError } from '../../../shared/userFacingError';
import { formatManilaDate } from '../../../shared/calendarDisplay';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, CalendarClock, CalendarX2, Check, RefreshCw, Rocket } from 'lucide-react';
import { ActionBlockerGroup, type ActionBlockerItem } from '../../../components/ui/action-blockers';
import { Button } from '../../../components/ui/button';
import { FeedbackState } from '../../../components/ui/FeedbackState';
import { useToast, type ToastType } from '../../../components/ui/Toast';
import { useConfirmation } from '../../../components/ui/useConfirmation';
import { WorkspaceTooltip } from '../../../components/ui/workspace/WorkspaceTooltip';
import { useNavigationBlocker } from '../../../shared/navigationGuard';
import { subscribeProjectChecks } from '../services/readinessSubscription';
import type { Project } from '../../projects';
import {
  activateProjectEarly,
  activateReadyProject,
  cancelScheduledProjectActivation,
  fetchReadiness,
  reviewProject,
  scheduleProjectActivation,
} from '../services/readinessService';
import { readinessResolution, type ReadinessDestination } from '../resolution';
import type { ProjectReadiness, ReviewKind } from '../types';
import { EarlyStartConfirmModal } from './EarlyStartConfirmModal';
import { ReadinessCheckList } from './ReadinessCheckList';
import { SetupReadinessChecks } from './SetupReadinessChecks';
import '../readiness.css';
import '../setupReadiness.css';

/** Required reviews and activation, embedded in the retained Head completion workflow. */
export function ProjectReadinessPanel({
  project,
  canManage,
  onResolve,
  refreshKey = '',
  onUpdated,
  setup,
  footerTarget,
  shortcuts,
  onClose,
  onBusyChange,
}: {
  project: Project;
  canManage: boolean;
  onResolve?: (view: ReadinessDestination) => void;
  refreshKey?: string;
  onUpdated?: () => void;
  setup?: boolean;
  footerTarget?: HTMLElement | null;
  shortcuts?: ReactNode;
  onClose?: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const [state, setState] = useState<{
    key: string;
    data?: ProjectReadiness;
    error?: string;
    loading?: boolean;
  }>({ key: '' });
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [earlyStartOpen, setEarlyStartOpen] = useState(false);
  const [earlyStartError, setEarlyStartError] = useState('');
  const version = useRef(0);
  const pending = useRef(false);

  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const key = `${project.id}:${project.updatedAt}:${project.status}:${refreshKey}`;
  const closed = ['completed', 'archived'].includes(project.status);

  useNavigationBlocker({
    label: 'Project readiness review',
    dirty: false,
    pending: busy,
    pendingCheck: () => pending.current,
    onDiscard: () => {},
  });

  const refresh = useCallback(async () => {
    const request = ++version.current;
    setState((previous) => ({
      key,
      loading: true,
      data: previous.key === key ? previous.data : undefined,
    }));
    try {
      const data = await fetchReadiness(project.id);
      if (request !== version.current) return;
      if (data.projectId !== project.id || !Array.isArray(data.checks)) {
        throw new Error(
          "We couldn't check whether this project is ready. Reload the project checks.",
        );
      }
      setState({ key, data });
    } catch (error) {
      if (request === version.current) {
        setState({
          key,
          error: readableUiError(error, 'Could not load readiness reviews.', 'read'),
        });
      }
    }
  }, [project.id, key]);

  useEffect(() => {
    void refresh();
    return () => {
      ++version.current;
    };
  }, [refresh]);

  const latest = useRef({ refresh, onUpdated });
  latest.current = { refresh, onUpdated };
  useEffect(
    () =>
      subscribeProjectChecks(project.id, () => {
        void latest.current.refresh();
        latest.current.onUpdated?.();
      }),
    [project.id],
  );

  const current = state.key === key ? state : { key, loading: true };
  const data = current.data;
  const checking = Boolean(current.loading || (!data && !current.error));
  const automaticStatus = (
    <span className="readiness-auto-status" role="status">
      <RefreshCw size={14} aria-hidden="true" className={checking ? 'animate-spin' : undefined} />
      {checking ? 'Updating checks…' : 'Updates automatically'}
    </span>
  );

  const run = async (
    action: () => Promise<void | false>,
    message: string,
    options?: {
      toastMessage?: string;
      toastType?: ToastType;
      actionKey?: string;
      modalError?: boolean;
    },
  ) => {
    if (pending.current || checking || !canManage || closed || !data || current.error) return;
    pending.current = true;
    setBusy(true);
    setBusyAction(options?.actionKey ?? 'action');
    setNotice('');
    if (options?.modalError) setEarlyStartError('');
    try {
      if ((await action()) === false) return;
      setNotice(message);
      toast(options?.toastMessage || message, options?.toastType || 'success');
      await refresh();
      onUpdated?.();
    } catch (error) {
      const errorMessage = readableUiError(
        error,
        'Review failed. Check the current status before trying again.',
        'write',
      );
      toast(errorMessage, 'error');
      if (options?.modalError) {
        setEarlyStartError(errorMessage);
      } else {
        await refresh();
        setState((previous) => ({
          ...previous,
          error: errorMessage,
        }));
      }
    } finally {
      pending.current = false;
      setBusy(false);
      setBusyAction(null);
    }
  };

  const activate = () =>
    void run(
      async () => {
        if (
          !(await confirmation.confirm({
            title: 'Activate this project?',
            description: `Activate “${project.title}” for delivery. Current approvals, Office participation, schedule and owners are rechecked by the server.`,
            actionLabel: 'Activate project',
          }))
        ) {
          return false;
        }
        const fresh = await fetchReadiness(project.id);
        if (!fresh.canActivate || fresh.governed) {
          throw new Error('Readiness changed. Review the current checks before activation.');
        }
        await activateReadyProject(project.id);
      },
      'Project activated.',
      { toastMessage: 'Project activated.', toastType: 'success', actionKey: 'activate' },
    );

  const scheduleActivation = (fromModal = false) =>
    void run(
      async () => {
        await scheduleProjectActivation(project.id);
        setEarlyStartOpen(false);
        setEarlyStartError('');
      },
      `Scheduled to activate automatically on ${scheduledStartLabel || 'the start date'} at 12:00 AM (PHT).`,
      {
        toastMessage: 'Project activation scheduled.',
        toastType: 'success',
        actionKey: 'schedule',
        modalError: fromModal,
      },
    );

  const cancelSchedule = () =>
    void run(
      async () => {
        await cancelScheduledProjectActivation(project.id);
      },
      'Automatic start-date activation cancelled. Project stays in Waiting for activation.',
      {
        toastMessage: 'Scheduled activation cancelled.',
        toastType: 'info',
        actionKey: 'cancel',
      },
    );

  const confirmEarlyStart = (reason: string) =>
    void run(
      async () => {
        await activateProjectEarly(project.id, reason);
        setEarlyStartOpen(false);
        setEarlyStartError('');
      },
      'Project started ahead of schedule and is now Active.',
      {
        toastMessage: 'Early start activated.',
        toastType: 'success',
        actionKey: 'early',
        modalError: true,
      },
    );

  const mayActivate = canManage && !closed && project.status !== 'active' && !data?.governed;
  const scheduledStartLabel = formatManilaDate(data?.startDate || project.startDate, '');
  const daysUntilStart = Math.max(0, data?.daysUntilStart ?? 0);
  const canSchedule = Boolean(data?.canScheduleActivation && scheduledStartLabel);
  const canStartEarly = Boolean(data?.canEarlyActivate && daysUntilStart > 0 && scheduledStartLabel);
  const unmetChecks = data ? data.checks.filter((check) => !check.ok) : [];
  const cancelScheduleDisabled = busy || checking || Boolean(current.error);
  const cancelScheduleTip = !cancelScheduleDisabled
    ? `Cancels automatic start-date activation on ${scheduledStartLabel}. The project will remain in Waiting for activation.`
    : '';
  const scheduleDisabled = busy || checking || Boolean(current.error);
  const startEarlyDisabled = busy || checking || Boolean(current.error);
  const activateDisabled = busy || checking || Boolean(current.error) || !data?.canActivate;

  const activateBlockers: ActionBlockerItem[] = (() => {
    if (!activateDisabled || busy || checking) return [];
    if (current.error) {
      return [
        {
          id: 'readiness-error',
          category: 'readiness',
          title: 'Readiness checks unavailable',
          detail: 'Reload the project readiness checks before activating.',
          statusLabel: 'Recheck needed',
        },
      ];
    }
    if (unmetChecks.length > 0) {
      return unmetChecks.map((check) => {
        const resolution = readinessResolution(check.key, Boolean(data?.governed));
        const text = `${check.label} ${check.detail || ''}`;
        const isHead = /office head|head endorsement|head approval/i.test(text);
        const isAccounting = /accounting|financial officer|certif|funding/i.test(text);
        const category =
          isHead && !isAccounting
            ? 'head_approval'
            : isAccounting
              ? 'accounting_approval'
              : check.key === 'dates'
                ? 'dependency'
                : 'readiness';
        return {
          id: `readiness-${check.key}`,
          category,
          title: check.label,
          detail: check.detail || 'Complete this required check before activating the project.',
          waitingOn:
            isHead && isAccounting
              ? 'Office Head & Financial Officer (Accounting)'
              : isHead
                ? 'Office Head'
                : isAccounting
                  ? 'Financial Officer (Accounting)'
                  : undefined,
          statusLabel: 'Required',
          actionLabel: resolution && onResolve ? resolution.label : undefined,
          onAction: resolution && onResolve ? () => onResolve(resolution.view) : undefined,
        };
      });
    }
    return [
      {
        id: 'readiness-generic',
        category: 'readiness',
        title: 'Activation requirements remaining',
        detail: 'Confirm all required readiness checks and approvals before activating.',
        statusLabel: 'Blocked',
      },
    ];
  })();

  const actionButtons = mayActivate ? (
    <>
      {data?.autoActivationScheduled && scheduledStartLabel && (
        <WorkspaceTooltip content={cancelScheduleTip} disabled={!cancelScheduleTip}>
          <span className="inline-flex">
            <Button
              type="button"
              variant="outline"
              disabled={cancelScheduleDisabled}
              onClick={cancelSchedule}
            >
              <CalendarX2 size={15} aria-hidden="true" />
              <span className="ml-1.5">{busy && busyAction === 'cancel' ? 'Cancelling…' : 'Cancel schedule'}</span>
            </Button>
          </span>
        </WorkspaceTooltip>
      )}
      {canSchedule && (
        <Button
          type="button"
          disabled={scheduleDisabled}
          onClick={() => scheduleActivation(false)}
        >
          <CalendarClock size={15} aria-hidden="true" />
          <span className="ml-1.5">
            {busy && busyAction === 'schedule' ? 'Working…' : `Schedule for ${scheduledStartLabel}`}
          </span>
        </Button>
      )}
      {canStartEarly && (
        <Button
          type="button"
          variant={canSchedule ? 'outline' : 'default'}
          disabled={startEarlyDisabled}
          onClick={() => {
            setEarlyStartError('');
            setEarlyStartOpen(true);
          }}
        >
          <Rocket size={15} aria-hidden="true" />
          <span className="ml-1.5">{busy && busyAction === 'early' ? 'Working…' : 'Start early'}</span>
        </Button>
      )}
      {!canStartEarly && (
        <ActionBlockerGroup
          actionLabel="Activate project"
          blockers={activateBlockers}
          busy={busy || checking}
          onRefresh={() => void refresh()}
          refreshing={checking}
        >
          <Button
            type="button"
            disabled={activateDisabled}
            onClick={activate}
          >
            <Rocket size={15} aria-hidden="true" />
            <span className="ml-1.5">{busy ? 'Working…' : 'Activate project'}</span>
          </Button>
        </ActionBlockerGroup>
      )}
    </>
  ) : null;

  const earlyStartModal = canStartEarly ? (
    <EarlyStartConfirmModal
      open={earlyStartOpen}
      projectTitle={project.title}
      startDateLabel={scheduledStartLabel}
      daysEarly={daysUntilStart}
      busy={busy}
      error={earlyStartError || undefined}
      canScheduleInstead={canSchedule}
      onCancel={() => {
        setEarlyStartOpen(false);
        setEarlyStartError('');
      }}
      onConfirmEarlyStart={confirmEarlyStart}
      onScheduleInstead={() => scheduleActivation(true)}
    />
  ) : null;

  if (setup) {
    const confirmed = data?.checks.filter((check) => check.ok).length || 0;
    const total = data?.checks.length || 0;
    const remaining = total - confirmed;
    const footerMessage = !data
      ? 'Checking project readiness…'
      : current.error
        ? 'Readiness checks are unavailable.'
        : data.governed
          ? 'Continue through proposal review.'
          : data.canActivate
            ? 'All checks & approvals are complete. Click Activate project to begin delivery.'
            : data.autoActivationScheduled && scheduledStartLabel
              ? `Scheduled to activate automatically on ${scheduledStartLabel} at 12:00 AM (PHT). You can also cancel the schedule or start early.`
              : canStartEarly && scheduledStartLabel
                ? `Approved and waiting for activation (starts ${scheduledStartLabel}). Schedule automatic activation or start early.`
                : `${remaining} check${remaining === 1 ? '' : 's'} to finish before activation.`;

    const footer = (
      <div className="setup-readiness__footer">
        <p>{footerMessage}</p>
        <div className="setup-readiness__footer-actions">
          {onClose && (
            <Button variant="outline" disabled={busy} onClick={onClose}>
              Done for now
            </Button>
          )}
          {actionButtons}
        </div>
      </div>
    );

    return (
      <section className="setup-readiness" aria-label="Project readiness reviews" aria-busy={busy || !data}>
        {confirmation.dialog}
        {earlyStartModal}
        <header className="setup-readiness__summary">
          <div className="setup-readiness__ring">
            <svg viewBox="0 0 72 72" aria-hidden="true">
              <circle cx="36" cy="36" r="30" />
              <circle
                cx="36"
                cy="36"
                r="30"
                pathLength="100"
                strokeDasharray={`${total ? (confirmed / total) * 100 : 0} 100`}
              />
            </svg>
            <strong>
              {confirmed}
              <span className="sr-only"> of </span>
              <span aria-hidden="true">/</span>
              {total || '–'}
            </strong>
          </div>
          <div className="setup-readiness__summary-copy">
            <h3>
              {data?.canActivate
                ? 'Waiting for activation'
                : data?.autoActivationScheduled
                  ? 'Scheduled for start date'
                  : canStartEarly
                    ? 'Waiting for activation'
                    : 'Get your project ready'}
            </h3>
            <p>{total ? `${confirmed} of ${total} checks confirmed` : 'Checking your work plan…'}</p>
          </div>
          {automaticStatus}
        </header>
        {shortcuts && (
          <nav className="setup-readiness__tools" aria-label="Project setup shortcuts">
            {shortcuts}
          </nav>
        )}
        {current.error && (
          <FeedbackState tone="error" title="Plan reviews unavailable" onRetry={() => void refresh()}>
            {current.error}
          </FeedbackState>
        )}
        {!data && !current.error && (
          <p className="setup-readiness__feedback" role="status">
            Loading plan reviews…
          </p>
        )}
        {notice && (
          <p className="setup-readiness__feedback" role="status">
            {notice}
          </p>
        )}
        {data?.governed && (
          <p className="setup-readiness__governed">
            Open the proposal to complete endorsement and approval before starting this project.{' '}
            {onResolve && (
              <button className="p7-link" onClick={() => onResolve('proposal_context')}>
                Open proposal review
              </button>
            )}
          </p>
        )}
        {data && (
          <SetupReadinessChecks
            checks={data.checks}
            actions={(check) => {
              const resolution = readinessResolution(check.key, data.governed);
              const review =
                ['structure', 'dates', 'budget'].includes(check.key) &&
                canManage &&
                !closed &&
                !data.governed;
              return (
                <>
                  {resolution && onResolve && (
                    <Button
                      variant="ghost"
                      disabled={busy}
                      aria-label={resolution.label}
                      onClick={() => onResolve(resolution.view)}
                    >
                      Review
                      <ArrowRight size={14} aria-hidden="true" />
                    </Button>
                  )}
                  {review && (
                    <Button
                      variant="outline"
                      disabled={busy || checking || Boolean(current.error)}
                      aria-label={`Confirm review: ${check.label}`}
                      onClick={() =>
                        void run(
                          () => reviewProject(project.id, check.key as ReviewKind),
                          check.label + ' confirmed.',
                          {
                            toastMessage: 'Plan review confirmed.',
                            toastType: 'success',
                            actionKey: `review:${check.key}`,
                          },
                        )
                      }
                    >
                      <Check size={14} aria-hidden="true" />
                      {busy && busyAction === `review:${check.key}` ? 'Confirming…' : 'Confirm review'}
                    </Button>
                  )}
                </>
              );
            }}
          />
        )}
        {footerTarget ? createPortal(footer, footerTarget) : footer}
      </section>
    );
  }

  return (
    <section className="r4-requirements" aria-label="Project readiness reviews">
      {confirmation.dialog}
      {earlyStartModal}
      <header>
        <h3>Plan reviews and activation</h3>
        {automaticStatus}
      </header>
      <p>Review the plan again after significant changes to the work, participating Offices, dates, or budget.</p>
      {current.error && (
        <FeedbackState tone="error" title="Plan reviews unavailable" onRetry={() => void refresh()}>
          {current.error}
        </FeedbackState>
      )}
      {!data && !current.error && <p role="status">Loading plan reviews…</p>}
      {notice && <p role="status">{notice}</p>}
      {data && (
        <>
          <p>
            {data.stage} · {data.checks.filter((check) => check.ok).length} of {data.checks.length} checks confirmed
          </p>
          {data.governed && (
            <p>
              Open the proposal to complete endorsement and approval before starting this project.{' '}
              {onResolve && (
                <button type="button" className="p7-link" onClick={() => onResolve('proposal_context')}>
                  Open proposal review
                </button>
              )}
            </p>
          )}
          <ReadinessCheckList
            checks={data.checks}
            actions={(check) => {
              const resolution = readinessResolution(check.key, data.governed);
              return (
                <div className="flex flex-wrap gap-2">
                  {canManage &&
                    !closed &&
                    !data.governed &&
                    !check.ok &&
                    ['structure', 'dates', 'budget'].includes(check.key) && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || checking || Boolean(current.error)}
                        onClick={() =>
                          void run(
                            () => reviewProject(project.id, check.key as ReviewKind),
                            check.label + ' confirmed.',
                            {
                              toastMessage: 'Plan review confirmed.',
                              toastType: 'success',
                              actionKey: `review:${check.key}`,
                            },
                          )
                        }
                      >
                        {busy && busyAction === `review:${check.key}` ? 'Confirming…' : 'Confirm review'}
                      </Button>
                    )}
                  {!check.ok && resolution && onResolve && (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => onResolve(resolution.view)}
                    >
                      {resolution.label}
                    </Button>
                  )}
                </div>
              );
            }}
          />
          {data.autoActivationScheduled && scheduledStartLabel && (
            <p
              role="status"
              className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900"
            >
              Scheduled to activate automatically on <strong>{scheduledStartLabel} at 12:00 AM (PHT)</strong>.
            </p>
          )}
          {mayActivate && <footer className="readiness-activation flex flex-wrap gap-2">{actionButtons}</footer>}
        </>
      )}
    </section>
  );
}
