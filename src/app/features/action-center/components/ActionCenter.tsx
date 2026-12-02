import { readableUiError } from '../../../shared/userFacingError';
import { EmptyState } from '../../../components/ui/EmptyState';
import { isAdminRole } from '../../../shared/roles';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../../contexts/AuthContext';
import { useTasksData } from '../../../hooks/useSupabaseData';
import { fetchPersonalSubtaskReviews, fetchTaskSubtasks } from '../../subtasks';
import { TaskInspector, useTaskInspector } from '../../task-inspector';
import { canUserReviewTask } from '../../reviews';
import {
  completeNotificationNavigationIntent,
  fetchNotificationSubitem,
  getReviewQueueAccessDeniedMessage,
  queueNotificationNavigationIntent,
  resolveNotificationSubitem,
  type NotificationDestination,
  type NotificationNavigationIntent,
} from '../../notifications';
import type { Notification } from '../../../services/notificationService';
import { subscribeWorkChanges } from '../../../shared/workChanges';
import { requestNavigation } from '../../../shared/navigationGuard';
import { isQueryAccessDenied } from '../../../shared/queryAccess';
import { pushNavigationHistory } from '../../../shared/navigationHistory';
import { canOpenNavigationSection, getNavigationUrl,writeNavigationLocation } from '../../navigation';
import {useInboxCategory} from '../hooks/useInboxCategory';
import { Button } from '../../../components/ui/button';
import { FeedbackState } from '../../../components/ui/FeedbackState';
import { useToast } from '../../../components/ui/Toast';
import { usePersonalFeed } from '../hooks/usePersonalFeed';
import { personalReviewActions, type ActionItem } from '../selectors';
import { resolveInboxUpdateDestination } from '../services/updateDestination';
import { UpdatesFeed } from './UpdatesFeed';
import { PersonalActionRows, PersonalActionRowsSkeleton } from './PersonalActionRows';
import { AssignedIndependentReviews } from '../../budget';
import {
  WORKFLOWS_CHANGED_EVENT,
  WorkflowPendingApprovalsPanel,
  fetchMyPendingWorkflowApprovals,
  type PendingWorkflowApproval,
} from '../../workflows';
import '../inbox.css';

const subscribeSubtaskReviews = (_userId: string, invalidate: () => void) => subscribeWorkChanges(invalidate);

const FINANCIAL_WORKFLOW_ENTITY_TYPES = new Set([
  'petty_cash_request',
  'project_funding',
  'office_petty_cash',
]);

function isFinancialOrWorkflowAlert(item: Notification): boolean {
  return (
    item.entityType === 'workflow_token' ||
    item.entityType === 'workflow_instance' ||
    item.entityType === 'project_funding' ||
    item.entityType === 'project_approval' ||
    item.entityType === 'project_completion_review' ||
    item.type.startsWith('petty_cash_') ||
    item.type.startsWith('budget_') ||
    item.type.startsWith('project_funding') ||
    item.type === 'project_approval_request' ||
    item.type === 'workflow_approval' ||
    item.type === 'workflow_returned' ||
    item.financialRecordType === 'office_petty_cash' ||
    item.financialRecordType === 'project_funding' ||
    item.financialRecordType === 'petty_cash_liquidation'
  );
}

export function ActionCenter({role,hasLeadingWork=false,page='Inbox',onNavigate}: {role:string;hasLeadingWork?:boolean;page?:string;onNavigate?:(section:string,page:string)=>void | Promise<boolean | void>}) {
  const {user,can} = useAuth();
  const { toast } = useToast();
  const {tasks,loading,error,retry} = useTasksData();
  const category=useInboxCategory(page,role);
  const setCategory=(next:'actions'|'updates')=>{const destination=next==='updates'?'Notifications':'Needs action';if(onNavigate)onNavigate('inbox',destination);else void requestNavigation(()=>writeNavigationLocation('inbox',destination));};
  const [notice,setNotice] = useState<{ tone: 'warning' | 'error'; title: string; message: string } | null>(null);
  const [pendingFinancial,setPendingFinancial] = useState(0);
  const [pendingWorkflow,setPendingWorkflow] = useState(0);
  const [pendingWorkflowApprovals, setPendingWorkflowApprovals] = useState<PendingWorkflowApproval[]>([]);

  const isAdmin = isAdminRole(role);
  const canFn = typeof can === 'function' ? can : () => false;
  const canAccountingOverview = !isAdmin && canFn('navigation.accounting_overview');
  const canAccountingReleases =
    !isAdmin &&
    (canFn('navigation.accounting_releases') ||
      canFn('accounting.release_cash') ||
      canFn('accounting.settle_liquidation'));
  const canAccountingJournal =
    !isAdmin &&
    (canFn('navigation.accounting_journal') || canFn('accounting.post_journal'));
  const canAccountingAudit = !isAdmin && canFn('navigation.accounting_audit');
  const hasAnyAccountingAccess =
    canAccountingOverview ||
    canAccountingReleases ||
    canAccountingJournal ||
    canAccountingAudit;
  const canDepartmentBudgets = !isAdmin && canFn('navigation.department_budgets');
  const hasReviewPermission =
    !isAdmin && (canFn('navigation.reviews') || canFn('tasks.verify'));

  useEffect(() => {
    if (isAdmin || !user?.id) {
      setPendingWorkflowApprovals([]);
      return;
    }
    let active = true;
    const loadApprovals = () => {
      if (typeof fetchMyPendingWorkflowApprovals !== 'function') return;
      void fetchMyPendingWorkflowApprovals()
        .then((rows) => {
          if (active) setPendingWorkflowApprovals(Array.isArray(rows) ? rows : []);
        })
        .catch(() => {
          if (active) setPendingWorkflowApprovals([]);
        });
    };
    loadApprovals();
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadApprovals);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadApprovals);
    };
  }, [isAdmin, user?.id]);

  const hasPendingFinancialWorkflow = useMemo(
    () =>
      pendingWorkflowApprovals.some((token) =>
        FINANCIAL_WORKFLOW_ENTITY_TYPES.has(token.entityType),
      ),
    [pendingWorkflowApprovals],
  );

  const canReview = !isAdmin && (hasReviewPermission || hasLeadingWork);
  const reviewDestinationPage = role === 'head' ? 'For Review' : 'Leader Reviews';
  const subtasks = usePersonalFeed(user?.id,fetchPersonalSubtaskReviews,canReview,subscribeSubtaskReviews);
  const inspector = useTaskInspector(`inbox:${user?.id}`);
  const selected = tasks.find(task=>task.id===inspector.taskId) || null;
  useEffect(()=>{setNotice(null);},[user?.id,role]);
  const showWarning = (message: string) =>
    setNotice({ tone: 'warning', title: 'Update destination unavailable', message });
  const showReviewAccessDenied = () => {
    const message = getReviewQueueAccessDeniedMessage(role);
    setNotice({
      tone: 'error',
      title: role === 'head' ? 'Reviews access required' : 'Leader Reviews access required',
      message,
    });
    toast(message, 'error');
  };
  const visibleTasks = isQueryAccessDenied(error) ? [] : tasks;
  const actions = personalReviewActions(visibleTasks,subtasks.rows,user?.id,role);
  const navigate = (section: string,page: string,intent?:NotificationNavigationIntent) => {
    if (onNavigate) {
      if (intent) queueNotificationNavigationIntent(intent, user?.id);
      void Promise.resolve(onNavigate(section, page)).then((accepted) => {
        if (accepted === false && intent) {
          completeNotificationNavigationIntent(intent.notificationId, intent);
        }
      });
      return;
    }
    void requestNavigation(()=>{
      if(intent) queueNotificationNavigationIntent(intent,user?.id);
      pushNavigationHistory(getNavigationUrl(section,page));
    });
  };

  const canOpenSectionForActor = (section: string): boolean => {
    const contextualAccess =
      (hasLeadingWork && ['leading', 'reviews'].includes(section)) ||
      (section === 'reviews' && canFn('tasks.verify')) ||
      (section === 'accounting_releases' &&
        (canFn('accounting.release_cash') || canFn('accounting.settle_liquidation'))) ||
      (section === 'accounting_journal' && canFn('accounting.post_journal'));
    return canOpenNavigationSection(role, section, canFn, contextualAccess);
  };

  const resolveDestinationForActor = (
    item: Notification,
  ): NotificationDestination | null => {
    if (isAdmin) return resolveInboxUpdateDestination(item, role);

    if (hasAnyAccountingAccess || canDepartmentBudgets) {
      const accountingDest = resolveInboxUpdateDestination(item, 'accounting_staff');
      if (accountingDest) {
        if (accountingDest.section === 'accounting_releases' && canAccountingReleases) {
          return accountingDest;
        }
        if (accountingDest.section === 'accounting_overview' && canAccountingOverview) {
          return accountingDest;
        }
        if (accountingDest.section === 'accounting_journal' && canAccountingJournal) {
          return accountingDest;
        }
        if (accountingDest.section === 'accounting_audit' && canAccountingAudit) {
          return accountingDest;
        }
        if (accountingDest.section === 'accounting_budgets' && canDepartmentBudgets) {
          return role === 'accounting_staff'
            ? accountingDest
            : { ...accountingDest, section: 'budget', page: 'Office Budget' };
        }
      }
    }

    if (hasReviewPermission || hasLeadingWork || canDepartmentBudgets || canFn('navigation.team_supervision')) {
      const reviewDest = resolveInboxUpdateDestination(item, 'head');
      if (reviewDest) {
        if (
          reviewDest.section === 'reviews' &&
          (hasReviewPermission || hasLeadingWork)
        ) {
          return { ...reviewDest, page: reviewDestinationPage };
        }
        if (reviewDest.section === 'budget' && canDepartmentBudgets) {
          return reviewDest;
        }
        if (reviewDest.section === 'team' && canFn('navigation.team_supervision')) {
          return reviewDest;
        }
      }
    }

    const fallback = resolveInboxUpdateDestination(item, role);
    if (fallback && canOpenSectionForActor(fallback.section)) {
      return fallback;
    }
    if (fallback?.section === 'reviews') {
      return fallback;
    }

    const matchingFinancialToken = pendingWorkflowApprovals.find(
      (token) =>
        FINANCIAL_WORKFLOW_ENTITY_TYPES.has(token.entityType) &&
        ((item.financialRecordId && token.entityId === item.financialRecordId) ||
          (item.projectId && token.entityId === item.projectId) ||
          (item.taskId && token.entityId === item.taskId)),
    );
    if (
      matchingFinancialToken ||
      (isFinancialOrWorkflowAlert(item) && hasPendingFinancialWorkflow)
    ) {
      return {
        section: 'inbox',
        page: 'Needs action',
        label: 'Open pending approval',
        intent: {
          notificationId: item.id,
          kind: 'workflow',
          taskId: item.taskId,
          projectId: item.projectId,
          financialRecordId: item.financialRecordId,
          financialRecordType: item.financialRecordType,
        },
      };
    }

    return fallback;
  };

  const openAction = (item: ActionItem) => {
    if (item.source === 'task-review' ? error : subtasks.error) {
      showWarning('Retry the review list before opening this submission.');
      return;
    }
    if(item.source==='task-review') {
      if(!tasks.some(task=>task.id===item.taskId && canUserReviewTask(task,user?.id,role) && task.status==='for_review')) {showWarning('This submission was withdrawn or is no longer yours to review.');return;}
      inspector.openTask(item.taskId,{view:'Inbox',restoreFocus:()=>(document.querySelector<HTMLElement>(`[data-action-key="${item.key}"]`) || document.getElementById("inbox-action-summary") || document.getElementById('inbox-updates-context') || document.getElementById("inbox-updates"))?.focus()});
    } else {
      if(!personalReviewActions([],subtasks.rows,user?.id,role).some(row=>row.key===item.key)){showWarning('This subtask submission is no longer yours to review.');return;}
      navigate('reviews', reviewDestinationPage, {notificationId:item.key,kind:'subtask_review',taskId:item.taskId,entityLabel:item.entityLabel,entityId:item.entityId});
    }
  };
  const recipientRef = useRef(user?.id); recipientRef.current = user?.id;
  const openUpdate = async (item: Notification) => {
    const recipient = user?.id, href = window.location.href;
    const destination = resolveDestinationForActor(item);
    setNotice(null);
    if (destination?.section === 'reviews' && !canOpenSectionForActor('reviews')) {
      showReviewAccessDenied();
      return;
    }
    const skipsPersonalTaskCheck = Boolean(
      destination &&
        [
          'personal_work',
          'budget',
          'project_approval',
          'project_completion_review',
          'project',
          'proposal',
          'collaboration',
          'conversation',
          'workflow',
        ].includes(destination.intent.kind),
    );
    if(item.taskId && !skipsPersonalTaskCheck && !tasks.some(task=>task.id===item.taskId)&&!(destination?.intent.entityId&&['subtask','leading_task','subtask_review'].includes(destination.intent.kind))) {showWarning('The referenced task is unavailable, deleted or outside your access. Open your current work or review queue.');return;}
    if(!destination || !canOpenSectionForActor(destination.section)) {showWarning('This update has no available destination under your current access. Your current queues remain available.');return;}
    if(item.taskId && destination && ['task','leading_task','task_review'].includes(destination.intent.kind) && !destination.intent.entityId) {
      inspector.openTask(item.taskId,{view:'Inbox Updates',restoreFocus:() => (document.querySelector<HTMLElement>(`[data-update-id="${item.id}"]`) || document.getElementById('inbox-updates-context') || document.getElementById('inbox-updates'))?.focus()});return;
    }
    if (['subtask','subtask_review'].includes(destination.intent.kind) || (destination.intent.kind==='leading_task'&&destination.intent.entityId)) {
      try {
        if(destination.intent.entityId&&destination.intent.kind!=='subtask_review'){
          await fetchNotificationSubitem(destination.intent,recipient||'',tasks.find(task=>task.id===item.taskId));
          if(recipientRef.current!==recipient||window.location.href!==href)return;
          navigate(destination.section,destination.page,destination.intent);return;
        }
        const children = destination.intent.kind === 'subtask_review'
          ? subtasks.rows.map(row => row.subtask)
          : item.taskId ? await fetchTaskSubtasks(item.taskId) : [];
        if (recipientRef.current !== recipient || window.location.href !== href) return;
        const eligible=children.filter(child=>child.taskId===item.taskId&&(destination.intent.kind==='subtask_review'||child.assignedToIds.includes(recipient||'')||child.assignedTo===recipient||child.leadId===recipient||destination.intent.kind==='leading_task'));
        const target=resolveNotificationSubitem(destination.intent,eligible);
        if(target.status!=='resolved') {showWarning('The referenced subtask is unavailable or its older label is ambiguous. Open the current subtask queue or inspect its accessible parent task.');return;}
        destination.intent.entityId = target.item.id;
      } catch(caught) {showWarning(readableUiError(caught, "The subtask destination could not be checked.", 'read'));return;}
    }
    navigate(destination.section,destination.page,destination.intent);
  };
  const openAccountingWorkspace = () => {
    if (canAccountingOverview) {
      navigate('accounting_overview', 'Accounting Overview');
    } else if (canAccountingReleases) {
      navigate('accounting_releases', 'Voucher & Cash Releases');
    } else if (canAccountingJournal) {
      navigate('accounting_journal', 'General Journal');
    } else if (canAccountingAudit) {
      navigate('accounting_audit', 'Financial Audit Trail');
    }
  };
  const taskReviewCount = actions.filter(item => item.source === 'task-review').length;
  const subtaskReviewCount = actions.filter(item => item.source === 'subtask-review').length;
  const selectedHasTaskWorkflowToken = Boolean(
    selected &&
      !isAdmin &&
      pendingWorkflowApprovals.some(
        (token) =>
          token.entityType === 'task_submission' &&
          token.entityId === selected.id &&
          token.requesterId !== user?.id,
      ),
  );
  return <section className="eflow-personal-inbox space-y-5 min-w-0" aria-label="Personal Inbox">
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--eflow-border)] pb-4">
      <div>
        <h1 className="text-[22px] font-semibold text-[var(--eflow-text)]">
          {category === 'updates' ? 'Notifications' : 'Needs action'}
        </h1>
        <p className="mt-1 text-[13px] text-[var(--eflow-text-muted)]">
          {category === 'updates'
            ? 'Recent activity, mentions, and status alerts across your work.'
            : 'Work submissions and financial reviews waiting for your decision.'}
        </p>
      </div>
    </header>
    <div className="inbox-destination-host flex flex-wrap gap-2 lg:hidden" role="group" aria-label="Inbox categories">
      <Button id="inbox-updates" aria-current={category === 'updates' ? 'page' : undefined} aria-pressed={category === 'updates'} variant={category === 'updates' ? 'default' : 'outline'} size="sm" onClick={() => setCategory('updates')}>Notifications</Button>
      <Button variant="outline" size="sm" onClick={() => onNavigate ? onNavigate('inbox', 'Messages') : void requestNavigation(() => writeNavigationLocation('inbox', 'Messages'))}>Messages</Button>
    </div>
    {notice && <FeedbackState tone={notice.tone} title={notice.title}>{notice.message}</FeedbackState>}
    {category === 'updates' ? <UpdatesFeed onOpen={item => void openUpdate(item)} /> : <>
      <WorkflowPendingApprovalsPanel onPendingChange={setPendingWorkflow} />
      <AssignedIndependentReviews onPendingChange={setPendingFinancial} />
      {!canReview ? pendingFinancial === 0 && pendingWorkflow === 0 ? <FeedbackState title="No review queue under your current access">Notifications remain available. Account roles do not grant operational approval authority.</FeedbackState> : null : <>
        <div id="inbox-action-summary" tabIndex={-1} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-4 py-3">
            <span className="block text-[12px] font-medium text-[var(--eflow-text-muted)]">Task reviews</span>
            <strong className="mt-1 block text-[20px] font-semibold tabular-nums text-[var(--eflow-text)]">
              {loading ? '…' : error ? 'Unavailable' : taskReviewCount}
            </strong>
          </div>
          <div className="rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-4 py-3">
            <span className="block text-[12px] font-medium text-[var(--eflow-text-muted)]">Subtask reviews</span>
            <strong className="mt-1 block text-[20px] font-semibold tabular-nums text-[var(--eflow-text)]">
              {subtasks.loading ? '…' : subtasks.error ? 'Unavailable' : subtaskReviewCount}
            </strong>
          </div>
        </div>
        {error && <FeedbackState tone={visibleTasks.length ? "warning" : "error"} title={visibleTasks.length ? "Task reviews could not refresh" : "Task reviews could not be loaded"} onRetry={retry}>{readableUiError(error, "Reload the task reviews to check what needs your attention.", 'read')}</FeedbackState>}
        {subtasks.error && <FeedbackState tone={subtasks.rows.length ? "warning" : "error"} title={subtasks.rows.length ? "Subtask reviews could not refresh" : "Subtask reviews could not be loaded"} onRetry={subtasks.retry}>{readableUiError(subtasks.error, "Reload the subtask reviews to check what needs your attention.", 'read')}</FeedbackState>}
        {(loading || subtasks.loading) ? (
          <div role="status" aria-busy="true" className="space-y-2">
            <span className="sr-only">Refreshing review sources…</span>
            {!actions.length && <PersonalActionRowsSkeleton rows={3} />}
          </div>
        ) : null}
        {!pendingFinancial && !pendingWorkflow && !actions.length && !loading && !subtasks.loading && !error && !subtasks.error && <EmptyState fill illustration="complete" title="All caught up" description="No task, subtask, or financial reviews are waiting for your decision."/>}
        <PersonalActionRows items={actions} onOpen={openAction} />
        <div className="inbox-workflow-fallback"><Button variant="outline" onClick={() => navigate('reviews', reviewDestinationPage)}>Open all review queues</Button></div>
      </>}
      {hasAnyAccountingAccess && <div className="inbox-workflow-fallback"><Button variant="outline" onClick={openAccountingWorkspace}>Open Accounting</Button></div>}
    </>}
    <TaskInspector task={selected} taskId={inspector.taskId || undefined} origin={inspector.origin} onClose={inspector.close} readOnly={isAdmin || !!error} canDiscuss canReview={!!selected && !isAdmin && ((canReview && (typeof can === 'function' ? can('tasks.verify') : true) && canUserReviewTask(selected, user?.id, role)) || selectedHasTaskWorkflowToken)} />
  </section>;
}
