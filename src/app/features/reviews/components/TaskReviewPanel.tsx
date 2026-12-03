import { readableUiError } from '../../../shared/userFacingError';
import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import type { Task } from "../../../services/taskService";
import { notifyTaskListeners } from "../../tasks";
import { useAuth } from "../../../contexts/AuthContext";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import { isAdminRole } from "../../../shared/roles";
import { fetchSubmissionAttachments, fetchTaskSubmissions } from "../services/reviewService";
import { canUserReviewTask } from "../selectors";
import type { ReviewAttachment, ReviewSubmission } from "../types";
import { ReviewDecisionForm } from "./ReviewDecisionForm";
import { SubmissionHistory } from "./SubmissionHistory";
import { SubmissionSummary } from "./SubmissionSummary";
import {
  TaskCashClearancePanel,
  useTaskCashClearance,
  type CashReviewFocus,
} from '../../budget';
import {
  ApprovalStageBadgeButton,
  WORKFLOWS_CHANGED_EVENT,
  WorkflowActionBar,
  fetchActiveEntityStates,
  getWorkflowEntityCapabilities,
  type WorkflowActiveEntityState,
} from "../../workflows";

export interface TaskReviewPanelProps {
  task: Task;
  onDone?: () => void;
  compact?: boolean;
  canReview?: boolean;
  showDecision?: boolean;
  onOpenFinancialReview?: (focus: CashReviewFocus) => void;
  onDecided?: (submissionId: string) => void;
}

export function TaskReviewPanel({
  task,
  onDone,
  compact,
  canReview = false,
  showDecision = true,
  onOpenFinancialReview,
  onDecided,
}: TaskReviewPanelProps) {
  const { user, userProfile } = useAuth();
  const isAdmin = isAdminRole(userProfile?.role);
  const [attachments, setAttachments] = useState<ReviewAttachment[]>([]);
  const [submissions, setSubmissions] = useState<ReviewSubmission[]>([]);
  const [workflowState, setWorkflowState] = useState<WorkflowActiveEntityState | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const cash = useTaskCashClearance(task.id);
  const latest = submissions[0];
  const latestSubmissionPending = latest?.status === 'pending';
  const isLatestSubmitter = Boolean(user?.id && latest?.submitterId === user.id);
  const activeWorkflowCanAct = Boolean(
    !isAdmin &&
      showDecision &&
      task.status === "for_review" &&
      !task.archivedAt &&
      latestSubmissionPending &&
      !isLatestSubmitter &&
      workflowState?.instanceStatus === "in_progress" &&
      workflowState.canAct &&
      workflowState.tokenId,
  );
  const waitingOnOtherWorkflowStage = Boolean(
    !isAdmin &&
      showDecision &&
      task.status === "for_review" &&
      !task.archivedAt &&
      latestSubmissionPending &&
      workflowState?.instanceStatus === "in_progress" &&
      !workflowState.canAct,
  );
  const effectiveCanReview = canReview && task.status === 'for_review' && latestSubmissionPending && !task.archivedAt &&
    (!task.latestSubmission?.id || latest.id === task.latestSubmission.id) && canUserReviewTask({ ...task,
      latestSubmission: { ...latest, attachments: [] },
    }, user?.id, userProfile?.role);

  useEffect(() => {
    let active = true;
    setAttachments([]); setSubmissions([]); setLoading(true); setError('');
    Promise.all([
      fetchSubmissionAttachments(task.id, task.latestSubmission?.id),
      fetchTaskSubmissions(task.id),
    ])
      .then(([nextAttachments, nextSubmissions]) => {
        if (!active) return;
        setAttachments(nextAttachments);
        setSubmissions(nextSubmissions); setLoading(false);
      })
      .catch(reason => {
        if (!active) return;
        setAttachments([]);
        setSubmissions([]); setLoading(false); setError(readableUiError(reason, "Could not load submission evidence.", 'write'));
      });
    return () => { active = false; };
  }, [task.id, task.latestSubmission?.id, task.status, task.updatedAt, user?.id, retry]);

  useEffect(() => {
    if (
      !showDecision ||
      isAdmin ||
      !user?.id ||
      task.status !== "for_review" ||
      task.archivedAt ||
      typeof fetchActiveEntityStates !== "function"
    ) {
      setWorkflowState(null);
      return;
    }
    let active = true;
    const loadWorkflow = () => {
      void fetchActiveEntityStates("task_submission", [task.id])
        .then((states) => {
          if (active) setWorkflowState(states?.[task.id] ?? null);
        })
        .catch(() => {
          if (active) setWorkflowState(null);
        });
    };
    loadWorkflow();
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadWorkflow);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadWorkflow);
    };
  }, [showDecision, isAdmin, user?.id, task.id, task.status, task.archivedAt, task.updatedAt, retry]);

  const wfCaps = getWorkflowEntityCapabilities("task_submission");

  return (
    <div className={compact ? "" : "rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] p-5 shadow-xs space-y-4"}>
      {loading && <p role="status" className="text-xs text-[var(--eflow-text-muted)]">Loading submission evidence…</p>}
      {error && <div role="alert" className="rounded-lg border border-[var(--eflow-negative-text)]/30 bg-[var(--eflow-negative-bg)] px-3 py-2 text-xs text-[var(--eflow-negative-text)]"><p>{error}</p><button type="button" className="underline font-medium mt-1" onClick={() => setRetry(value => value + 1)}>Retry evidence</button></div>}
      {!loading && !error && <SubmissionSummary task={task} attachments={attachments} />}
      {!loading && !error && activeWorkflowCanAct && workflowState?.tokenId && latest ? (
        <div className="space-y-3">
          <TaskCashClearancePanel
            {...cash}
            serverBlocked={false}
            currentUserId={user?.id}
            role={userProfile?.role}
            onRefresh={() => { void cash.refresh(); }}
            onOpenFinancialReview={onOpenFinancialReview}
          />
          <div className="space-y-2.5 rounded-lg border border-[#0d544f]/20 bg-teal-50/40 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#0d544f]">
                  <GitBranch size={13} aria-hidden="true" />
                  {workflowState.nodeLabel || "Review Stage"}
                  <span className="font-normal text-muted-foreground">
                    · {workflowState.workflowName || "Task Output Review"}
                  </span>
                </span>
                {typeof ApprovalStageBadgeButton === "function" && (
                  <ApprovalStageBadgeButton
                    entityType="task_submission"
                    entityId={task.id}
                    entityTitle={task.title}
                    workflowState={workflowState}
                    stageLabel="View steps"
                  />
                )}
              </div>
              {workflowState.dueAt ? (
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  Due {formatManilaDateTime(workflowState.dueAt)}
                </span>
              ) : null}
            </div>
            <WorkflowActionBar
              tokenId={workflowState.tokenId}
              instanceId={workflowState.instanceId}
              mode="decide"
              canReturn={workflowState.canReturn}
              canReject={workflowState.canReject && wfCaps.allowRejection}
              isRequester={isLatestSubmitter}
              isAdmin={isAdmin}
              onCompleted={async () => {
                setRetry((value) => value + 1);
                if (typeof notifyTaskListeners === "function") {
                  await notifyTaskListeners();
                }
                onDecided?.(latest.id);
                onDone?.();
              }}
            />
          </div>
        </div>
      ) : !loading && !error && waitingOnOtherWorkflowStage && workflowState ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] px-3 py-2.5 text-[12px] text-[var(--eflow-text-secondary)]"
        >
          <span>
            Currently awaiting{" "}
            <strong className="text-[var(--eflow-text)]">
              {workflowState.nodeLabel || "another approval stage"}
            </strong>
            {workflowState.currentAssignees && workflowState.currentAssignees.length > 0
              ? ` (${workflowState.currentAssignees.join(", ")})`
              : workflowState.targetRoleLabel
                ? ` (${workflowState.targetRoleLabel})`
                : ""}{" "}
            {workflowState.nextNodeLabel
              ? `· Next: ${workflowState.nextNodeLabel}`
              : "before the next review step."}
          </span>
          {typeof ApprovalStageBadgeButton === "function" && (
            <ApprovalStageBadgeButton
              entityType="task_submission"
              entityId={task.id}
              entityTitle={task.title}
              workflowState={workflowState}
            />
          )}
        </div>
      ) : showDecision && !loading && !error && effectiveCanReview && latest ? (
        <ReviewDecisionForm
          task={task}
          submission={latest}
          onOpenFinancialReview={onOpenFinancialReview}
          onDone={saved => {
            setRetry(value => value + 1);
            if (saved) onDecided?.(latest.id);
            onDone?.();
          }}
        />
      ) : null}
      {!loading && !error && task.status === 'for_review' && latest?.status === 'approved' && <p role="status">Work accepted. Financial clearance and finalization are tracked separately.</p>}
      {task.status === 'for_review' && latestSubmissionPending && !effectiveCanReview && !activeWorkflowCanAct && user?.id === latest.submitterId && (
        <div className="rounded-lg border border-[var(--eflow-warning-text)]/25 bg-[var(--eflow-warning-bg)] px-3 py-2 text-[12px] text-[var(--eflow-warning-text)]">
          You submitted this attempt, so another assigned reviewer must decide it.
        </div>
      )}
      {!loading && !error && <details className="work-secondary"><summary>Submission history · {submissions.length}</summary><SubmissionHistory submissions={submissions} /></details>}
    </div>
  );
}
