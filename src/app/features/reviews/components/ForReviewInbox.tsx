// ─── ForReviewInbox ──────────────────────────────────────────────
// A dedicated review workspace, not a filtered Kanban column.
// Single inbox for all review work across eFlow:
// 1. Work Plan Reviews (incoming proposals & collaborative plans)
// 2. Project Task Reviews (submitted tasks & completion evidence)
// 3. Governance / Approval (formal approvals and governance commits)
// 4. Subtasks & Budget reviews

import { requestNavigation } from '../../../shared/navigationGuard';
import { writeNavigationLocation } from '../../navigation';
import { resolveReviewView } from '../reviewView';
import '../reviewWorkspace.css';
import { NAVIGATION_LOCATION_EVENT } from '../../../shared/navigationHistory';
import { useCallback, useEffect, useMemo, useState } from "react";
import { Dropdown, Search as VibeSearch } from "@vibe/core";
import {
  Inbox,
  Clock,
  CheckCircle2,
  Search,
  Building2,
  Layers,
  ChevronRight,
  Gauge,
  ClipboardCheck,
  ExternalLink,
  GitBranch,
} from "lucide-react";
import { useAuth } from "../../../contexts/AuthContext";
import { useTasks } from "../../../hooks/useFirebaseData";
import { useProjectsData, useScopedOrgIds } from "../../../hooks/useSupabaseData";
import { notifyTaskListeners } from "../../tasks";
import type { Task } from "../../../services/taskService";
import {
  canUserReviewTask,
  getInitialReviewWorkspaceKind,
  isTaskVisibleInReviewQueue,
} from "../selectors";
import {
  fetchProgressUpdates,
  type ProgressUpdate,
} from "../../../services/taskDiscussionService";
import {
  PageHeader,
  SectionEmpty,
  formatDate,
} from "../../../components/workflow/primitives";
import { InitialsAvatar, PriorityPill } from "../../../components/workflow/StatusBadges";
import { TaskReviewPanel } from "./TaskReviewPanel";
import { fetchDecidedSubmissionIds } from '../services/reviewService';
import { TaskActivityTimeline } from "../../../components/workflow/TaskActivityTimeline";
import { getHeadWorkspaceLabel, isAdminRole } from "../../../shared/roles";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import { canOpenBudgetReviewWorkspace } from "../selectors";
import { BudgetReviewInbox, type CashReviewFocus } from "../../budget";
import { SubtaskReviewInbox } from "./SubtaskReviewInbox";
import { ReviewKindSwitch, type ReviewKind } from "./ReviewKindSwitch";
import { TaskSubtaskEvidenceSection } from "./TaskSubtaskEvidenceSection";
import { ReadyToCompleteInbox } from "./ReadyToCompleteInbox";
import { ProjectCompletionReviewQueue } from "./ProjectCompletionReviewQueue";
import { PendingProjectApprovalsQueue } from "./PendingProjectApprovalsQueue";
import { useReadyToCompleteTasks } from "../hooks/useReadyToCompleteTasks";
import { useTaskReviewEvidence } from "../hooks/useTaskReviewEvidence";
import {
  useNotificationNavigationIntent,
  type NotificationNavigationIntent,
} from "../../notifications";
import {
  ApprovalStageBadgeButton,
  WORKFLOWS_CHANGED_EVENT,
  WORKFLOW_ENTITY_TYPE_OPTIONS,
  WorkflowActionBar,
  fetchActiveEntityStates,
  fetchMyPendingWorkflowApprovals,
  getWorkflowEntityCapabilities,
  type PendingWorkflowApproval,
  type WorkflowActiveEntityState,
} from "../../workflows";
import { Button } from "../../../components/ui/button";

const reviewSortOptions = [
  { value: "oldest", label: "Oldest first" },
  { value: "newest", label: "Newest first" },
];

function timeAgo(ts: number): string {
  const h = Math.floor((Date.now() - ts) / 3600000);
  if (h < 1) return "just now";
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function TaskReviewsSplitSkeleton() {
  const pulse = "animate-pulse rounded bg-muted";
  return (
    <div
      className="grid grid-cols-1 lg:grid-cols-[minmax(300px,380px)_1fr] gap-4"
      role="status"
      aria-label="Loading task submissions for review…"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">Loading task submissions for review…</span>
      {/* Queue column skeleton */}
      <div
        aria-hidden="true"
        className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]"
      >
        <div className="flex flex-col gap-2 border-b border-border bg-muted/40 px-4 py-3">
          <div className={`h-8 w-full rounded-md ${pulse}`} />
          <div className={`h-8 w-full rounded-md ${pulse}`} />
        </div>
        <div className="divide-y divide-border">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex w-full gap-3 p-3.5">
              <div className={`h-8 w-8 shrink-0 rounded-full ${pulse}`} />
              <div className="flex-1 min-w-0 space-y-1.5">
                <div className="flex items-center gap-2">
                  <div className={`h-4 flex-1 ${pulse}`} />
                  <div className={`h-4 w-14 rounded-full ${pulse}`} />
                </div>
                <div className={`h-3 w-3/4 ${pulse}`} />
                <div className={`h-2.5 w-24 ${pulse}`} />
              </div>
              <div className={`h-3.5 w-3.5 self-center shrink-0 ${pulse}`} />
            </div>
          ))}
        </div>
      </div>

      {/* Detail column skeleton */}
      <div aria-hidden="true" className="min-w-0 space-y-4">
        <div className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)] space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-2 flex-1">
              <div className={`h-5 w-1/2 ${pulse}`} />
              <div className="flex flex-wrap gap-3">
                <div className={`h-3.5 w-28 ${pulse}`} />
                <div className={`h-3.5 w-32 ${pulse}`} />
                <div className={`h-3.5 w-24 ${pulse}`} />
              </div>
            </div>
            <div className={`h-5 w-16 rounded-full ${pulse}`} />
          </div>
          <div className={`h-3.5 w-4/5 ${pulse}`} />
          <div className="rounded-[14px] border border-border bg-muted/30 p-3 space-y-1.5">
            <div className={`h-3 w-28 ${pulse}`} />
            <div className={`h-3.5 w-3/5 ${pulse}`} />
          </div>
        </div>
        <div className="rounded-[10px] border border-border bg-card px-4 py-3">
          <div className={`h-4 w-40 ${pulse}`} />
        </div>
        <div className="rounded-[10px] border border-border bg-card px-4 py-3">
          <div className={`h-4 w-48 ${pulse}`} />
        </div>
        <div className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)] space-y-3">
          <div className="flex items-start gap-2.5">
            <div className={`h-8 w-8 rounded-lg ${pulse}`} />
            <div className="space-y-1.5 flex-1">
              <div className={`h-3.5 w-40 ${pulse}`} />
              <div className={`h-3 w-72 max-w-full ${pulse}`} />
            </div>
          </div>
          <div className={`h-20 w-full rounded-lg ${pulse}`} />
        </div>
        <div className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)] space-y-3">
          <div className={`h-3.5 w-32 ${pulse}`} />
          <div className={`h-16 w-full rounded-lg ${pulse}`} />
          <div className="flex gap-2">
            <div className={`h-9 w-28 rounded-lg ${pulse}`} />
            <div className={`h-9 w-36 rounded-lg ${pulse}`} />
          </div>
        </div>
      </div>
    </div>
  );
}

export type ReviewInboxScope = "department" | "leading";

export interface ForReviewInboxProps {
  scope?: ReviewInboxScope;
}

const WORKFLOW_ENTITY_LABELS: Record<string, string> = Object.fromEntries(
  WORKFLOW_ENTITY_TYPE_OPTIONS.map((opt) => [opt.value, opt.label]),
);

const FINANCIAL_WORKFLOW_ENTITIES = new Set([
  "petty_cash_request",
  "project_funding",
  "office_petty_cash",
]);

export function ForReviewInbox({ scope = "department" }: ForReviewInboxProps) {
  const { user, userProfile, can } = useAuth();
  const isAdmin = isAdminRole(userProfile?.role);
  const canFn = typeof can === "function" ? can : undefined;
  const hasReviewPermission =
    !isAdmin && (canFn ? canFn("navigation.reviews") || canFn("tasks.verify") : true);
  const canVerifyTasks = !isAdmin && (canFn ? canFn("tasks.verify") : true);
  const hasBudgetPermission =
    !isAdmin &&
    Boolean(
      canFn &&
        (canFn("navigation.department_budgets") ||
          canFn("navigation.accounting_overview") ||
          canFn("navigation.accounting_releases")),
    );
  const { tasks, loading: tasksLoading } = useTasks();
  const { includeAllAccessibleWork } = useScopedOrgIds();
  const { projects, loading: projectsLoading } = useProjectsData();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("oldest");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressUpdate[]>([]);
  const [pendingWorkflows, setPendingWorkflows] = useState<PendingWorkflowApproval[]>([]);
  const [pendingWorkflowsLoaded, setPendingWorkflowsLoaded] = useState(false);
  const [taskWorkflowStates, setTaskWorkflowStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const [workflowRefreshTick, setWorkflowRefreshTick] = useState(0);
  const [subtaskFocus, setSubtaskFocus] = useState<NotificationNavigationIntent | null>(null);
  const [budgetFocus, setBudgetFocus] = useState<NotificationNavigationIntent | null>(null);
  const [cashReviewFocus, setCashReviewFocus] = useState<CashReviewFocus | null>(null);
  const [projectApprovalFocusId, setProjectApprovalFocusId] = useState<string | undefined>();
  const [completionReviewFocusId, setCompletionReviewFocusId] = useState<string | undefined>();

  useEffect(() => {
    if (isAdmin || !user?.id) {
      setPendingWorkflows([]);
      setPendingWorkflowsLoaded(true);
      return;
    }
    let active = true;
    const loadWorkflows = () => {
      if (typeof fetchMyPendingWorkflowApprovals !== "function") {
        if (active) setPendingWorkflowsLoaded(true);
        return;
      }
      void fetchMyPendingWorkflowApprovals()
        .then((items) => {
          if (active) {
            setPendingWorkflows(Array.isArray(items) ? items : []);
            setPendingWorkflowsLoaded(true);
          }
        })
        .catch(() => {
          if (active) {
            setPendingWorkflows([]);
            setPendingWorkflowsLoaded(true);
          }
        });
    };
    loadWorkflows();
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadWorkflows);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadWorkflows);
    };
  }, [isAdmin, user?.id, workflowRefreshTick]);

  const forReviewTaskIds = useMemo(
    () =>
      tasks
        .filter((task) => task.status === "for_review" && !task.archivedAt)
        .map((task) => task.id),
    [tasks],
  );
  const forReviewTaskKey = forReviewTaskIds.join(",");

  useEffect(() => {
    if (isAdmin || !user?.id || forReviewTaskIds.length === 0) {
      setTaskWorkflowStates({});
      return;
    }
    let active = true;
    const loadStates = () => {
      if (typeof fetchActiveEntityStates !== "function") return;
      void fetchActiveEntityStates("task_submission", forReviewTaskIds)
        .then((states) => {
          if (active) setTaskWorkflowStates(states || {});
        })
        .catch(() => {
          if (active) setTaskWorkflowStates({});
        });
    };
    loadStates();
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, loadStates);
    return () => {
      active = false;
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, loadStates);
    };
  }, [isAdmin, user?.id, forReviewTaskKey, workflowRefreshTick]);

  const hasPendingFinancialWorkflow = useMemo(
    () =>
      pendingWorkflows.some((item) =>
        FINANCIAL_WORKFLOW_ENTITIES.has(item.entityType),
      ),
    [pendingWorkflows],
  );
  const hasPendingProjectOpeningWorkflow = useMemo(
    () => pendingWorkflows.some((item) => item.entityType === "project_opening"),
    [pendingWorkflows],
  );
  const hasPendingProjectCloseoutWorkflow = useMemo(
    () => pendingWorkflows.some((item) => item.entityType === "project_closeout"),
    [pendingWorkflows],
  );
  const pendingTaskWorkflowIds = useMemo(
    () =>
      new Set(
        pendingWorkflows
          .filter((item) => item.entityType === "task_submission")
          .map((item) => item.entityId),
      ),
    [pendingWorkflows],
  );

  const canReviewBudget =
    !isAdmin &&
    (canOpenBudgetReviewWorkspace(scope, userProfile?.role) ||
      hasBudgetPermission ||
      hasPendingFinancialWorkflow);

  const resolveLocalReviewView = useCallback(
    (view: string | null): ReviewKind => {
      if (view === "budget" && canReviewBudget) return "budget";
      return resolveReviewView(view, scope, userProfile?.role);
    },
    [canReviewBudget, scope, userProfile?.role],
  );

  const [reviewKind, setReviewKindState] = useState<ReviewKind>(() => {
    if (typeof window !== "undefined") {
      const view = new URLSearchParams(window.location.search).get("view");
      if (view === "budget" && canReviewBudget) return "budget";
      return resolveReviewView(view, scope, userProfile?.role);
    }
    return getInitialReviewWorkspaceKind(scope);
  });

  const setReviewKind = useCallback(
    (next: ReviewKind) => {
      void requestNavigation(() => {
        const view = resolveLocalReviewView(next);
        setReviewKindState(view);
        if (typeof window === "undefined") return;
        const url = new URL(window.location.href);
        writeNavigationLocation(
          "reviews",
          scope === "leading" ? "Leader Reviews" : "For Review",
          "push",
          { parameters: { ...Object.fromEntries(url.searchParams), view } },
        );
      });
    },
    [resolveLocalReviewView, scope],
  );

  useEffect(() => {
    const onPopState = () => {
      if (window.location.pathname !== "/reviews") return;
      const url = new URL(window.location.href),
        view = url.searchParams.get("view");
      const resolved = resolveLocalReviewView(view);
      setReviewKindState(resolved);
      if (userProfile?.role && view && view !== resolved) {
        writeNavigationLocation(
          "reviews",
          scope === "leading" ? "Leader Reviews" : "For Review",
          "replace",
          { parameters: { ...Object.fromEntries(url.searchParams), view: resolved } },
        );
      }
    };
    onPopState();
    window.addEventListener("popstate", onPopState);
    window.addEventListener(NAVIGATION_LOCATION_EVENT, onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener(NAVIGATION_LOCATION_EVENT, onPopState);
    };
  }, [resolveLocalReviewView, scope, user?.id, userProfile?.role]);

  const canReviewTaskViaWorkflow = useCallback(
    (task: Task): boolean => {
      if (isAdmin || !user?.id || task.archivedAt || task.status !== "for_review") {
        return false;
      }
      if (task.latestSubmission?.submitterId === user.id) return false;
      const activeState = taskWorkflowStates[task.id];
      if (activeState?.canAct && activeState.tokenId) return true;
      return pendingTaskWorkflowIds.has(task.id);
    },
    [isAdmin, pendingTaskWorkflowIds, taskWorkflowStates, user?.id],
  );

  const [decided, setDecided] = useState<{ actor?: string; ids: Set<string> }>({ ids: new Set() });
  const candidateIds = useMemo(
    () =>
      tasks
        .filter(
          (task) =>
            !isAdmin &&
            (isTaskVisibleInReviewQueue(task, user?.id, userProfile?.role) ||
              canReviewTaskViaWorkflow(task)),
        )
        .flatMap((task) => (task.latestSubmission?.id ? [task.latestSubmission.id] : [])),
    [canReviewTaskViaWorkflow, isAdmin, tasks, user?.id, userProfile?.role],
  );
  useEffect(() => {
    let active = true;
    if (user?.id && candidateIds.length) void fetchDecidedSubmissionIds(candidateIds).then(ids => {
      if (active) setDecided(previous => ({ actor: user.id, ids: new Set([...(previous.actor === user.id ? previous.ids : []), ...ids]) }));
    }).catch(() => {});
    return () => { active = false; };
  }, [candidateIds, user?.id]);

  const queue = useMemo(() => {
    let rows = tasks.filter(
      (task) =>
        !isAdmin &&
        (isTaskVisibleInReviewQueue(task, user?.id, userProfile?.role) ||
          canReviewTaskViaWorkflow(task)) &&
        (!task.latestSubmission?.id ||
          decided.actor !== user?.id ||
          !decided.ids.has(task.latestSubmission.id)),
    );
    if (query.trim()) {
      const q = query.toLowerCase();
      rows = rows.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          (t.assigneeName || "").toLowerCase().includes(q) ||
          (projects.find((project) => project.id === t.linkedProjectId)?.title || t.projectTitle || "").toLowerCase().includes(q),
      );
    }
    const submitAt = (t: Task) => t.latestSubmission?.submittedAt || t.updatedAt;
    rows.sort((a, b) =>
      sort === "oldest" ? submitAt(a) - submitAt(b) : submitAt(b) - submitAt(a),
    );
    return rows;
  }, [
    tasks,
    scope,
    user?.id,
    userProfile?.role,
    isAdmin,
    canReviewTaskViaWorkflow,
    query,
    sort,
    projects,
    decided,
  ]);

  const routedReviewWorkflows = useMemo(() => {
    if (isAdmin) return [];
    const queuedTaskIds = new Set(queue.map((task) => task.id));
    return pendingWorkflows.filter(
      (item) =>
        ["subtask_submission", "project_opening", "project_closeout"].includes(
          item.entityType,
        ) ||
        (item.entityType === "task_submission" && !queuedTaskIds.has(item.entityId)),
    );
  }, [isAdmin, pendingWorkflows, queue]);

  const closedProjectIds = useMemo(
    () =>
      new Set(
        projects
          .filter((project) => ["completed", "archived"].includes(project.status))
          .map((project) => project.id),
      ),
    [projects],
  );
  const clearanceCandidates = useMemo(
    () =>
      tasks.filter(
        (task) => !task.linkedProjectId || !closedProjectIds.has(task.linkedProjectId),
      ),
    [closedProjectIds, tasks],
  );
  const clearanceQueue = useReadyToCompleteTasks(clearanceCandidates, user?.id);

  const reviewCounts = useMemo(() => ({
    tasks: queue.length,
    clearance: clearanceQueue.items.length,
  }), [queue.length, clearanceQueue.items.length]);

  // Keep a valid selection in tasks tab.
  useEffect(() => {
    if (queue.length === 0) {
      setSelectedId(null);
    } else if (!selectedId || !queue.find((t) => t.id === selectedId)) {
      setSelectedId(queue[0].id);
    }
  }, [queue, selectedId]);

  const selected = queue.find((t) => t.id === selectedId) || null;

  useNotificationNavigationIntent(
    (intent) =>
      intent.kind === "task_review" ||
      intent.kind === "subtask_review" ||
      intent.kind === "budget" ||
      intent.kind === "project_approval" ||
      intent.kind === "project_completion_review" ||
      intent.kind === "workflow",
    (intent) => {
      if (tasksLoading || projectsLoading) return false;
      if (intent.kind === "workflow") {
        if ((intent.financialRecordId || intent.financialRecordType) && canReviewBudget) {
          setCashReviewFocus(null);
          setBudgetFocus(intent);
          setReviewKind("budget");
          return true;
        }
        if (intent.entityId) {
          setSubtaskFocus(intent);
          setReviewKind("subtasks");
          return false;
        }
        if (intent.taskId) {
          const match = queue.find((task) => task.id === intent.taskId);
          if (!match && !pendingWorkflowsLoaded) return false;
          setReviewKind("tasks");
          if (match) setSelectedId(match.id);
          return true;
        }
        if (intent.projectId) {
          setProjectApprovalFocusId(intent.projectId);
          setCompletionReviewFocusId(intent.projectId);
          setReviewKind("tasks");
          return true;
        }
        setReviewKind("tasks");
        return true;
      }
      if (intent.kind === "project_approval") {
        setProjectApprovalFocusId(intent.projectId);
        setCompletionReviewFocusId(undefined);
        return true;
      }
      if (intent.kind === "project_completion_review") {
        setCompletionReviewFocusId(intent.projectId);
        setProjectApprovalFocusId(undefined);
        return true;
      }
      if (intent.kind === "budget" && canReviewBudget) {
        setCashReviewFocus(null);
        setBudgetFocus(intent);
        setReviewKind("budget");
      } else if (intent.kind === "subtask_review") {
        setSubtaskFocus(intent);
        setReviewKind("subtasks");
        // The Subitem queue owns fresh target resolution and completion.
        return false;
      } else {
        setReviewKind("tasks");
        const match = queue.find((task) => task.id === intent.taskId);
        if (match) setSelectedId(match.id);
      }
      return true;
    },
    [canReviewBudget, pendingWorkflowsLoaded, projectsLoading, queue, setReviewKind, tasksLoading],
  );

  const selectedWorkflowState = selected ? taskWorkflowStates[selected.id] ?? null : null;
  const selectedPendingTaskToken = useMemo(
    () =>
      selected
        ? pendingWorkflows.find(
            (item) =>
              item.entityType === "task_submission" && item.entityId === selected.id,
          ) ?? null
        : null,
    [pendingWorkflows, selected],
  );
  const activeSelectedWorkflowToken = useMemo(() => {
    if (isAdmin || !selected) return null;
    const isRequester = selected.latestSubmission?.submitterId === user?.id;
    if (selectedWorkflowState?.canAct && selectedWorkflowState.tokenId) {
      const caps = getWorkflowEntityCapabilities("task_submission");
      return {
        tokenId: selectedWorkflowState.tokenId,
        instanceId: selectedWorkflowState.instanceId,
        nodeLabel: selectedWorkflowState.nodeLabel || "Review Step",
        workflowName: selectedWorkflowState.workflowName || "Task Review Flow",
        canReturn: selectedWorkflowState.canReturn,
        canReject: selectedWorkflowState.canReject && caps.allowRejection,
        dueAt: selectedWorkflowState.dueAt,
        isRequester,
      };
    }
    if (selectedPendingTaskToken) {
      const caps = getWorkflowEntityCapabilities(selectedPendingTaskToken.entityType);
      return {
        tokenId: selectedPendingTaskToken.tokenId,
        instanceId: selectedPendingTaskToken.instanceId,
        nodeLabel: selectedPendingTaskToken.nodeLabel,
        workflowName: selectedPendingTaskToken.workflowName,
        canReturn: selectedPendingTaskToken.canReturn,
        canReject: selectedPendingTaskToken.canReject && caps.allowRejection,
        dueAt: selectedPendingTaskToken.dueAt,
        isRequester: isRequester || selectedPendingTaskToken.requesterId === user?.id,
      };
    }
    return null;
  }, [isAdmin, selected, selectedPendingTaskToken, selectedWorkflowState, user?.id]);

  const canReviewSelected = Boolean(
    !isAdmin &&
      selected &&
      (canVerifyTasks || canReviewTaskViaWorkflow(selected)) &&
      (canUserReviewTask(selected, user?.id, userProfile?.role) ||
        canReviewTaskViaWorkflow(selected)),
  );

  useEffect(() => {
    if (!selected) { setProgress([]); return; }
    fetchProgressUpdates(selected.id).then(setProgress);
  }, [selected?.id]);

  const latestProgress = progress[0];
  const {
    evidence: subtaskEvidence,
    loading: subtaskEvidenceLoading,
    error: subtaskEvidenceError,
  } = useTaskReviewEvidence(selected?.id);

  const handleWorkflowDecisionComplete = async () => {
    setWorkflowRefreshTick((value) => value + 1);
    if (typeof notifyTaskListeners === "function") {
      await notifyTaskListeners();
    }
    await clearanceQueue.refresh();
  };

  return (
    <div className="eflow-operational-workspace eflow-review-workspace min-h-full min-w-0">
      <PageHeader
        eyebrow={
          scope === "leading"
            ? "Leader Workspace · Reviews"
            : includeAllAccessibleWork
              ? "Administration · Reviews"
              : userProfile?.role === "head" && !userProfile?.custom_role_key
                ? `${getHeadWorkspaceLabel(userProfile?.role)} · Reviews`
                : "Office Workspace · Reviews"
        }
        title="For Review"
        subtitle="Review submitted project tasks and financial approvals in one queue."
        actions={reviewKind === 'tasks' ? (
                <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-[var(--eflow-warning-bg)] px-3 py-1.5 text-xs font-semibold text-[var(--eflow-warning-text)]">
                  <Inbox size={14} /> {tasksLoading || projectsLoading ? '…' : queue.length} {query.trim() ? 'matching submissions' : 'awaiting review'}
                </div>
        ) : reviewKind === 'clearance' ? (
                <div className="inline-flex items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800">
                  <CheckCircle2 size={14} /> {clearanceQueue.loading && clearanceQueue.items.length === 0 ? '…' : clearanceQueue.readyCount} ready to complete
                </div>
        ) : undefined}
      />

      {!isAdmin && routedReviewWorkflows.length > 0 && (
        <section
          className="mb-4 rounded-[10px] border border-border bg-card p-4 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.08)] space-y-3"
          aria-label="Routed approval steps"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <GitBranch size={15} className="text-primary" aria-hidden="true" />
                Assigned approval steps ({routedReviewWorkflows.length})
              </h2>
              <p className="text-xs text-muted-foreground">
                Approval flow steps routed to your role or lead assignment.
              </p>
            </div>
          </div>

          <div className="space-y-2.5">
            {routedReviewWorkflows.map((item) => {
              const caps = getWorkflowEntityCapabilities(item.entityType);
              const flowLabel =
                WORKFLOW_ENTITY_LABELS[item.entityType] || item.workflowName;
              const isProjectEntity =
                item.entityType === "project_opening" ||
                item.entityType === "project_closeout";
              return (
                <article
                  key={item.tokenId}
                  className="rounded-lg border border-border bg-background p-3.5 space-y-2.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {typeof ApprovalStageBadgeButton === "function" ? (
                          <ApprovalStageBadgeButton
                            entityType={item.entityType}
                            entityId={item.entityId}
                            entityTitle={item.entityTitle}
                            instanceId={item.instanceId}
                            stageLabel={
                              item.nodeLabel === "Office Head Review" && item.targetRoleKey !== "head"
                                ? "Approver Review"
                                : item.nodeLabel
                            }
                          />
                        ) : (
                          <span className="inline-flex items-center rounded-[5px] border border-[#0d544f]/20 bg-teal-50 px-2 py-0.5 text-[11px] font-semibold text-[#0d544f]">
                            {item.nodeLabel === "Office Head Review" && item.targetRoleKey !== "head"
                              ? "Approver Review"
                              : item.nodeLabel}
                          </span>
                        )}
                        <span className="inline-flex items-center rounded-[5px] border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {flowLabel}
                        </span>
                      </div>
                      <h3 className="text-sm font-semibold text-foreground">
                        {item.entityTitle}
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        {item.requesterName ? `From ${item.requesterName} · ` : ""}
                        {item.officeName ? `${item.officeName} · ` : ""}
                        Routed {formatManilaDateTime(item.enteredAt)}
                        {item.dueAt ? ` · Due ${formatManilaDateTime(item.dueAt)}` : ""}
                      </p>
                    </div>
                    {isProjectEntity && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          writeNavigationLocation("projects", item.entityTitle, "push", {
                            parameters: {
                              project: item.entityId,
                              ...(item.entityType === "project_opening"
                                ? { view: "settings" }
                                : {}),
                            },
                          })
                        }
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                        <span className="ml-1.5">Open project</span>
                      </Button>
                    )}
                  </div>
                  <WorkflowActionBar
                    tokenId={item.tokenId}
                    instanceId={item.instanceId}
                    mode="decide"
                    canReturn={item.canReturn}
                    canReject={item.canReject && caps.allowRejection}
                    isRequester={item.requesterId === user?.id}
                    isAdmin={isAdmin}
                    onCompleted={handleWorkflowDecisionComplete}
                  />
                </article>
              );
            })}
          </div>
        </section>
      )}

      {!isAdmin && userProfile?.org_id && (
        <>
          {!hasPendingProjectOpeningWorkflow &&
            (hasReviewPermission || Boolean(projectApprovalFocusId)) && (
              <PendingProjectApprovalsQueue
                orgId={userProfile.org_id}
                projects={projects}
                focusProjectId={projectApprovalFocusId}
              />
            )}
          {!hasPendingProjectCloseoutWorkflow &&
            (hasReviewPermission || Boolean(completionReviewFocusId)) && (
              <ProjectCompletionReviewQueue
                orgId={userProfile.org_id}
                projects={projects}
                focusProjectId={completionReviewFocusId}
              />
            )}
        </>
      )}

      <div className="mb-4 min-w-0">
        <ReviewKindSwitch active={reviewKind} includeBudget={canReviewBudget} counts={reviewCounts} onChange={setReviewKind} />
      </div>

      {/* Review Category Content */}
      {reviewKind === "budget" && canReviewBudget && (
        <BudgetReviewInbox
          key={`${cashReviewFocus?.orgId || "default"}:${cashReviewFocus?.fiscalYear || "current"}`}
          embedded
          focus={budgetFocus}
          cashReviewFocus={cashReviewFocus}
          scope={scope}
        />
      )}

      {reviewKind === "tasks" && (
        <>
          {tasksLoading || projectsLoading ? (
            <TaskReviewsSplitSkeleton />
          ) : queue.length === 0 && !query ? (
            <div className="rounded-[10px] border border-border bg-card shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
              <SectionEmpty
                fill
                illustration="complete"
                icon={<CheckCircle2 size={36} className="text-[var(--eflow-positive-text)]" />}
                title={scope === "leading" ? "No task reviews waiting" : "No task submissions awaiting review"}
                description={
                  scope === "leading"
                    ? "Task completion submissions from work you lead will appear here when ready for review."
                    : "Submitted project tasks waiting for review will appear here. Other review tabs remain available above."
                }
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(300px,380px)_1fr] gap-4">
              {/* Queue */}
              <div className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
                <div className="flex flex-col gap-2 border-b border-border bg-muted/40 px-4 py-3">
                  <VibeSearch value={query} onChange={setQuery} onClear={() => setQuery("")} placeholder="Search submissions…" inputAriaLabel="Search review submissions" showClearIcon size="small" className="eflow-review-search w-full" />
                  <Dropdown
                    aria-label="Sort review submissions"
                    className="w-full"
                    clearable={false}
                    value={reviewSortOptions.find((option) => option.value === sort)}
                    onChange={(option) => setSort(String(option.value))}
                    options={reviewSortOptions}
                    size="small"
                  />
                </div>
                <div className="divide-y divide-border overflow-y-auto max-h-[calc(100vh-260px)]">
                  {queue.length === 0 ? (
                    <div className="py-10 text-center text-xs text-muted-foreground">No matches for “{query}”.</div>
                  ) : (
                    queue.map((t) => {
                      const isSel = t.id === selectedId;
                      const submittedAt = t.latestSubmission?.submittedAt || t.updatedAt;
                      const projectTitle = projects.find((project) => project.id === t.linkedProjectId)?.title || t.projectTitle;
                      return (
                        <button
                          key={t.id}
                          aria-current={isSel ? "true" : undefined}
                          onClick={() => setSelectedId(t.id)}
                          className={`flex w-full cursor-pointer gap-3 p-3.5 text-left transition-colors ${isSel ? "bg-primary/5" : "hover:bg-muted/60"}`}
                        >
                          <InitialsAvatar name={t.assigneeName} size={32} />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-semibold text-foreground break-words flex-1">
                                {t.title}
                              </span>
                              <PriorityPill priority={t.priority} />
                            </div>
                            <div className="text-[11px] text-muted-foreground truncate mt-0.5">
                              {t.assigneeName || "Unassigned"}{t.teamMemberNames && t.teamMemberNames.length > 1 ? ` + ${t.teamMemberNames.length - 1}` : ""}
                              {projectTitle ? ` · ${projectTitle}` : ""}
                            </div>
                            <div className="flex items-center gap-1 text-[10.5px] text-muted-foreground mt-1">
                              <Clock size={10} /> {timeAgo(submittedAt)}
                              {t.rejectionNote && (
                                <span className="ml-1 text-rose-500 font-semibold">· resubmitted</span>
                              )}
                            </div>
                          </div>
                          <ChevronRight size={14} className={`self-center shrink-0 ${isSel ? "text-primary" : "text-neutral-300"}`} />
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Detail */}
              <div className="min-w-0">
                {selected ? (
                  <div className="space-y-4">
                    <div className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
                      <div className="flex items-start justify-between gap-3 mb-3">
                        <div className="min-w-0">
                          <h2 className="text-base font-bold text-foreground">{selected.title}</h2>
                          <div className="flex items-center gap-3 mt-1.5 text-xs text-muted-foreground flex-wrap">
                            <span className="flex items-center gap-1"><InitialsAvatar name={selected.assigneeName} size={18} /> {selected.teamMemberNames && selected.teamMemberNames.length > 0 ? selected.teamMemberNames.join(", ") : selected.assigneeName || "Unassigned"}</span>
                            {selected.teamName && <span className="flex items-center gap-1"><Building2 size={12} /> {selected.teamName}</span>}
                            {(projects.find((project) => project.id === selected.linkedProjectId)?.title || selected.projectTitle) && (
                              <span className="flex items-center gap-1"><Layers size={12} /> {projects.find((project) => project.id === selected.linkedProjectId)?.title || selected.projectTitle}</span>
                            )}
                            <span className="flex items-center gap-1"><Clock size={12} /> {formatDate(selected.latestSubmission?.submittedAt || selected.updatedAt)}</span>
                          </div>
                        </div>
                        <PriorityPill priority={selected.priority} />
                      </div>

                      {selected.description && (
                        <div className="text-xs text-muted-foreground mb-3 whitespace-pre-wrap leading-relaxed">
                          {selected.description}
                        </div>
                      )}

                      {latestProgress && (
                        <div className="mb-3 rounded-[14px] border border-border bg-[var(--eflow-info-bg)] p-3">
                          <div className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wide text-[var(--eflow-info-text)] mb-1">
                            <Gauge size={12} /> Latest update
                          </div>
                          {latestProgress.nextStep && (
                            <div className="text-xs text-foreground"><b className="font-semibold">Next:</b> {latestProgress.nextStep}</div>
                          )}
                          {latestProgress.note && (
                            <div className="text-xs text-muted-foreground mt-0.5">{latestProgress.note}</div>
                          )}
                        </div>
                      )}

                    </div>

                    <details className="work-secondary"><summary>Approved subtask evidence</summary><TaskSubtaskEvidenceSection
                      task={selected}
                      evidence={subtaskEvidence}
                      loading={subtaskEvidenceLoading}
                      error={subtaskEvidenceError}
                    /></details>

                    <div className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
                      <div className="mb-3 flex items-start gap-2.5">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--eflow-positive-bg)] text-[var(--eflow-positive-text)]">
                          <ClipboardCheck size={16} />
                        </span>
                        <div>
                          <div className="text-xs font-bold uppercase tracking-wide text-foreground">Final task submission</div>
                          <div className="mt-0.5 text-xs text-muted-foreground">Review the completion note, parent-task attachments, and all previous attempts.</div>
                        </div>
                      </div>
                      {activeSelectedWorkflowToken && !activeSelectedWorkflowToken.isRequester ? (
                        <div className="mb-4 space-y-2.5 rounded-lg border border-[#0d544f]/20 bg-teal-50/40 p-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="inline-flex items-center gap-1.5 font-semibold text-[#0d544f]">
                                <GitBranch size={13} aria-hidden="true" />
                                {activeSelectedWorkflowToken.nodeLabel}
                                <span className="font-normal text-muted-foreground">
                                  · {activeSelectedWorkflowToken.workflowName}
                                </span>
                              </span>
                              {typeof ApprovalStageBadgeButton === "function" && (
                                <ApprovalStageBadgeButton
                                  entityType="task_submission"
                                  entityId={selected.id}
                                  entityTitle={selected.title}
                                  workflowState={taskWorkflowStates[selected.id]}
                                  instanceId={activeSelectedWorkflowToken.instanceId}
                                  stageLabel="View steps"
                                />
                              )}
                            </div>
                            {activeSelectedWorkflowToken.dueAt ? (
                              <span className="text-[11px] text-muted-foreground tabular-nums">
                                Due {formatManilaDateTime(activeSelectedWorkflowToken.dueAt)}
                              </span>
                            ) : null}
                          </div>
                          <WorkflowActionBar
                            tokenId={activeSelectedWorkflowToken.tokenId}
                            instanceId={activeSelectedWorkflowToken.instanceId}
                            mode="decide"
                            canReturn={activeSelectedWorkflowToken.canReturn}
                            canReject={activeSelectedWorkflowToken.canReject}
                            isRequester={activeSelectedWorkflowToken.isRequester}
                            isAdmin={isAdmin}
                            onCompleted={handleWorkflowDecisionComplete}
                          />
                        </div>
                      ) : null}
                      <TaskReviewPanel
                        task={selected}
                        compact
                        showDecision={!(activeSelectedWorkflowToken && !activeSelectedWorkflowToken.isRequester)}
                        canReview={canReviewSelected}
                        onOpenFinancialReview={canReviewBudget ? (focus) => {
                          setCashReviewFocus(focus);
                          setBudgetFocus(null);
                          setReviewKind("budget");
                        } : undefined}
                        onDecided={id => setDecided(previous => ({
                          actor: user?.id, ids: new Set([...(previous.actor === user?.id ? previous.ids : []), id]),
                        }))}
                      />
                    </div>

                    <div className="rounded-[10px] border border-border bg-card p-5 shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
                      <div className="text-xs font-bold uppercase tracking-wide text-foreground mb-0.5">Complete task timeline</div>
                      <div className="mb-3 text-xs text-muted-foreground">Status changes and structured parent-task progress updates, newest first.</div>
                      <details className="work-secondary"><summary>View activity</summary><TaskActivityTimeline taskId={selected.id} /></details>
                    </div>

                  </div>
                ) : (
                  <div className="flex min-h-[320px] h-full items-center justify-center rounded-[10px] border border-border bg-card shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]">
                    <SectionEmpty illustration="files" icon={<Search size={26} />} title="Select a submission" description="Pick a task from the queue to review it." />
                  </div>
                )}
              </div>
            </div>
          )}

        </>
      )}

      {reviewKind === "clearance" && (
        <ReadyToCompleteInbox
          items={clearanceQueue.items}
          loading={clearanceQueue.loading}
          projectTitleFor={(projectId, fallback) =>
            projects.find((project) => project.id === projectId)?.title || fallback
          }
          onChanged={async () => {
            if (typeof notifyTaskListeners === "function") {
              await notifyTaskListeners();
            }
            await clearanceQueue.refresh();
          }}
        />
      )}

      {reviewKind === "subtasks" && (
        <SubtaskReviewInbox
          embedded
          focus={subtaskFocus}
          onShowTasks={() => setReviewKind("tasks")}
          onShowBudget={canReviewBudget ? () => setReviewKind("budget") : undefined}
        />
      )}
    </div>
  );
}

export function LeaderReviewInbox() {
  return <ForReviewInbox scope="leading" />;
}
