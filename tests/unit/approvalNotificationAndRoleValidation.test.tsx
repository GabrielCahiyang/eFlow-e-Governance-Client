// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Notification } from "../../src/app/services/notificationService";
import {
  getReviewQueueAccessDeniedMessage,
  resolveNotificationDestination,
} from "../../src/app/features/notifications/navigation";
import {
  completeNotificationNavigationIntent,
  peekNotificationNavigationIntent,
  queueNotificationNavigationIntent,
} from "../../src/app/features/notifications/navigationIntent";
import { resolvePermissions } from "../../src/app/features/permissions/selectors";
import {
  auditApproverRolePermissions,
  validateWorkflowGraph,
} from "../../src/app/features/workflows/engine/graphValidator";
import { analyzeWorkflowHealth } from "../../src/app/features/workflows/engine/workflowFlowAdvisor";
import type {
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowStaffMember,
} from "../../src/app/features/workflows/types";

const mocks = vi.hoisted(() => ({
  role: "member" as "member" | "head" | "accounting_staff",
  customRoleKey: "bagong_role" as string | null,
  allowedPermissions: new Set<string>(["navigation.projects", "navigation.tasks"]),
  pendingWorkflowApprovals: [] as Array<Record<string, unknown>>,
  notifications: [] as Notification[],
  sampleNotification: {
    id: "notif-wf-ggg",
    type: "workflow_approval",
    title: "Approval needed: GGG",
    message:
      'Gabriel Cahiyang submitted "GGG" — waiting for your decision at "Office Head Review" (Task Output Review).',
    entityType: "workflow_token",
    taskId: "task-ggg",
    projectId: "proj-1",
    read: false,
    createdAt: Date.parse("2026-12-02T07:30:00Z"),
  } as Notification,
  pushNavigationHistory: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../src/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "andres-1" },
    userProfile: {
      id: "andres-1",
      role: mocks.role,
      custom_role_key: mocks.customRoleKey,
      org_id: "org-ledipo",
    },
    can: (permission: string) => mocks.allowedPermissions.has(permission),
  }),
}));

vi.mock("../../src/app/hooks/useSupabaseData", () => ({
  useTasksData: () => ({ tasks: [], loading: false, error: null, retry: vi.fn() }),
}));

vi.mock("../../src/app/features/action-center/components/UpdatesFeed", () => ({
  UpdatesFeed: ({ onOpen }: { onOpen: (item: Notification) => void }) => (
    <button type="button" onClick={() => onOpen(mocks.sampleNotification)}>
      Open approval request
    </button>
  ),
}));

vi.mock("../../src/app/features/budget", () => ({
  AssignedIndependentReviews: () => null,
}));

vi.mock("../../src/app/features/workflows", () => ({
  WORKFLOWS_CHANGED_EVENT: "eflow:workflows-changed",
  WorkflowPendingApprovalsPanel: () => null,
  fetchMyPendingWorkflowApprovals: vi.fn(async () => mocks.pendingWorkflowApprovals),
}));

vi.mock("../../src/app/features/task-inspector", () => ({
  TaskInspector: () => null,
  useTaskInspector: () => ({ taskId: null, origin: undefined, openTask: vi.fn(), close: vi.fn() }),
}));

vi.mock("../../src/app/features/subtasks", () => ({
  fetchPersonalSubtaskReviews: vi.fn(async () => []),
  fetchTaskSubtasks: vi.fn(async () => []),
}));

vi.mock("../../src/app/components/ui/Toast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("../../src/app/services/notificationService", () => ({
  markAllNotificationsRead: vi.fn(async () => undefined),
  markRecentNotificationRead: vi.fn(async () => undefined),
  subscribeToNotifications: (
    _userId: string,
    onUpdate: (items: Notification[], unreadCount: number) => void,
  ) => {
    onUpdate(mocks.notifications, mocks.notifications.filter((n) => !n.read).length);
    return () => {};
  },
}));

vi.mock("../../src/app/shared/navigationHistory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/shared/navigationHistory")>();
  return {
    ...actual,
    pushNavigationHistory: (...args: unknown[]) => mocks.pushNavigationHistory(...args),
  };
});

import { ActionCenter } from "../../src/app/features/action-center/components/ActionCenter";
import { NotificationBell } from "../../src/app/components/ui/NotificationBell";

function makeNode(
  id: string,
  nodeType: WorkflowNodeRecord["nodeType"],
  overrides: Partial<WorkflowNodeRecord> = {},
): WorkflowNodeRecord {
  return {
    id,
    versionId: "v2",
    nodeKey: id,
    label: id,
    nodeType,
    targetRoleKey: nodeType === "role_step" ? "bagong_role" : null,
    scopeResolution: "same_office_as_requester",
    specificOfficeId: null,
    approvalPolicy: "any_one",
    joinPolicy: "any_incoming",
    actionHook: nodeType === "terminal_approved" ? "complete_work_item" : null,
    requireRemarksOnReturn: true,
    slaHours: null,
    configJson: {},
    positionX: 0,
    positionY: 0,
    ...overrides,
  };
}

function makeEdge(
  id: string,
  sourceNodeId: string,
  targetNodeId: string,
  edgeType: WorkflowEdgeRecord["edgeType"] = "approve",
): WorkflowEdgeRecord {
  return {
    id,
    versionId: "v2",
    sourceNodeId,
    targetNodeId,
    edgeType,
    label: edgeType === "return_for_revision" ? "Request changes" : "Approve",
    priority: 1,
    conditionJson: null,
  };
}

beforeEach(() => {
  sessionStorage.clear();
  mocks.role = "member";
  mocks.customRoleKey = "bagong_role";
  mocks.allowedPermissions = new Set(["navigation.projects", "navigation.tasks"]);
  mocks.pendingWorkflowApprovals = [
    {
      tokenId: "tok-ggg",
      instanceId: "inst-ggg",
      blueprintId: "bp-task-review",
      workflowKey: "task_review_flow",
      workflowName: "Task Output Review",
      versionId: "v2",
      versionNumber: 2,
      entityType: "task_submission",
      entityId: "task-ggg",
      entityTitle: "GGG",
      originOfficeId: "org-ledipo",
      officeName: "LEDIPO",
      requesterId: "gabriel-1",
      requesterName: "Gabriel Cahiyang",
      nodeId: "node-review",
      nodeLabel: "Office Head Review",
      targetRoleKey: "bagong_role",
      targetRoleLabel: "Bagong Role",
      contextSnapshot: {},
      enteredAt: "2026-12-02T07:30:00Z",
      dueAt: null,
      canReturn: true,
      canReject: false,
    },
  ];
  mocks.notifications = [mocks.sampleNotification];
  mocks.pushNavigationHistory.mockReset();
  mocks.toast.mockReset();
  window.history.replaceState({}, "", "/inbox?page=Notifications");
});

afterEach(() => {
  completeNotificationNavigationIntent("notif-wf-ggg");
  cleanup();
});

describe("workflow approval notification routing & Review Queues access guard", () => {
  it("routes workflow_approval notifications straight to Leader Reviews / For Review instead of dead inbox/Needs action", () => {
    const memberDest = resolveNotificationDestination(mocks.sampleNotification, "member");
    expect(memberDest).toMatchObject({
      section: "reviews",
      page: "Leader Reviews",
      label: "Open approval request",
      intent: {
        kind: "workflow",
        taskId: "task-ggg",
        projectId: "proj-1",
      },
    });

    const headDest = resolveNotificationDestination(mocks.sampleNotification, "head");
    expect(headDest).toMatchObject({
      section: "reviews",
      page: "For Review",
      label: "Open approval request",
      intent: {
        kind: "workflow",
        taskId: "task-ggg",
        projectId: "proj-1",
      },
    });

    const returnedDest = resolveNotificationDestination(
      {
        ...mocks.sampleNotification,
        id: "notif-wf-ret",
        type: "workflow_returned",
        title: "Changes requested: GGG",
      },
      "member",
    );
    expect(returnedDest).toMatchObject({
      section: "projects",
      page: "Projects",
      label: "Review returned task",
      intent: {
        kind: "task",
        taskId: "task-ggg",
        projectId: "proj-1",
      },
    });

    // Ensure sessionStorage persistence accepts kind: "workflow"
    queueNotificationNavigationIntent(memberDest!.intent, "andres-1");
    expect(peekNotificationNavigationIntent("andres-1")).toMatchObject({
      notificationId: "notif-wf-ggg",
      kind: "workflow",
      taskId: "task-ggg",
    });
  });

  it("shows a clear Leader Reviews access error in ActionCenter when Review Queues is denied", async () => {
    render(<ActionCenter role="member" page="Notifications" />);

    fireEvent.click(screen.getByRole("button", { name: "Open approval request" }));

    const expectedError = getReviewQueueAccessDeniedMessage("member");
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Leader Reviews access required");
      expect(screen.getByRole("alert").textContent).toContain(expectedError);
    });
    expect(mocks.toast).toHaveBeenCalledWith(expectedError, "error");
    expect(mocks.pushNavigationHistory).not.toHaveBeenCalled();
  });

  it("automatically navigates to Leader Reviews with workflow intent when Review Queues is allowed", async () => {
    mocks.allowedPermissions = new Set([
      "navigation.projects",
      "navigation.tasks",
      "navigation.reviews",
      "tasks.verify",
    ]);

    render(<ActionCenter role="member" page="Notifications" />);

    fireEvent.click(screen.getByRole("button", { name: "Open approval request" }));

    await waitFor(() => {
      expect(mocks.pushNavigationHistory).toHaveBeenCalledWith("/reviews?page=Leader+Reviews");
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(peekNotificationNavigationIntent("andres-1")).toMatchObject({
      notificationId: "notif-wf-ggg",
      kind: "workflow",
      taskId: "task-ggg",
      projectId: "proj-1",
    });
  });

  it("blocks opening review approvals from NotificationBell with a clear error when Review Queues is denied, and navigates when allowed", async () => {
    const onNavigate = vi.fn(async () => true);

    const deniedView = render(
      <NotificationBell
        userId="andres-1"
        role="member"
        canOpenReviews={false}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /notifications/i }));
    fireEvent.click(screen.getByText("Approval needed: GGG"));

    const expectedError = getReviewQueueAccessDeniedMessage("member");
    await waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith(expectedError, "error");
    });
    expect(onNavigate).not.toHaveBeenCalled();
    deniedView.unmount();

    mocks.toast.mockReset();
    const allowedView = render(
      <NotificationBell
        userId="andres-1"
        role="member"
        canOpenReviews={true}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /notifications/i }));
    fireEvent.click(screen.getByText("Approval needed: GGG"));

    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith("reviews", "Leader Reviews");
    });
    expect(peekNotificationNavigationIntent("andres-1")).toMatchObject({
      notificationId: "notif-wf-ggg",
      kind: "workflow",
      taskId: "task-ggg",
    });
    allowedView.unmount();
  });
});

describe("Approval Flows role Review Queues validation", () => {
  const nodes: WorkflowNodeRecord[] = [
    makeNode("n-start", "start", { label: "Work Submitted" }),
    makeNode("n-review", "role_step", {
      label: "Office Head Review",
      targetRoleKey: "bagong_role",
    }),
    makeNode("n-done", "terminal_approved", { label: "Completed & Verified" }),
  ];
  const edges: WorkflowEdgeRecord[] = [
    makeEdge("e1", "n-start", "n-review", "approve"),
    makeEdge("e2", "n-review", "n-done", "approve"),
    makeEdge("e3", "n-review", "n-start", "return_for_revision"),
  ];
  const staff: WorkflowStaffMember[] = [
    {
      id: "andres-1",
      fullName: "Andres Manili",
      role: "member",
      customRoleKey: "bagong_role",
      effectiveRoleKey: "bagong_role",
      orgId: "org-ledipo",
      isActive: true,
    },
    {
      id: "andres-2",
      fullName: "Backup Officer",
      role: "member",
      customRoleKey: "bagong_role",
      effectiveRoleKey: "bagong_role",
      orgId: "org-ledipo",
      isActive: true,
    },
  ];

  it("warns in validateWorkflowGraph and analyzeWorkflowHealth when Review Queues is 0/2 or 1/2 denied for the assigned role", () => {
    const deniedPerms = resolvePermissions(
      "member",
      [
        { role: "bagong_role", permission: "navigation.reviews", allowed: false },
        { role: "bagong_role", permission: "tasks.verify", allowed: false },
      ],
      [],
      { key: "bagong_role", baseRole: "member" },
    );

    const deniedAudit = auditApproverRolePermissions(
      "bagong_role",
      deniedPerms,
      "Bagong Role",
      "task_submission",
    );
    expect(deniedAudit).toMatchObject({
      allowedCount: 0,
      totalCount: 2,
      hasRequiredAccess: false,
    });

    const validation = validateWorkflowGraph(
      nodes,
      edges,
      staff,
      { bagong_role: "Bagong Role" },
      [],
      "task_submission",
      { rolePermissions: new Map([["bagong_role", deniedPerms]]) },
    );
    expect(validation.warnings).toContainEqual(
      expect.objectContaining({
        code: "approver_missing_review_permissions",
        nodeId: "n-review",
        roleKey: "bagong_role",
      }),
    );

    const health = analyzeWorkflowHealth({
      nodes,
      edges,
      staff,
      entityType: "task_submission",
      roleLabels: { bagong_role: "Bagong Role" },
      validation,
    });
    expect(health.findings).toContainEqual(
      expect.objectContaining({
        severity: "high",
        title: "Bagong Role lacks Review Queues access",
      }),
    );

    // 1/2 allowed (View only: Open Review Queues allowed, Review and verify submissions denied)
    const viewOnlyPerms = resolvePermissions(
      "member",
      [
        { role: "bagong_role", permission: "navigation.reviews", allowed: true },
        { role: "bagong_role", permission: "tasks.verify", allowed: false },
      ],
      [],
      { key: "bagong_role", baseRole: "member" },
    );
    const viewOnlyAudit = auditApproverRolePermissions(
      "bagong_role",
      viewOnlyPerms,
      "Bagong Role",
      "task_submission",
    );
    expect(viewOnlyAudit).toMatchObject({
      allowedCount: 1,
      totalCount: 2,
      hasRequiredAccess: false,
    });
  });

  it("clears Review Queues warnings once 2/2 permissions are allowed and skips accounting/sub-role false positives", () => {
    const allowedPerms = resolvePermissions(
      "member",
      [
        { role: "bagong_role", permission: "navigation.reviews", allowed: true },
        { role: "bagong_role", permission: "tasks.verify", allowed: true },
      ],
      [],
      { key: "bagong_role", baseRole: "member" },
    );
    const validation = validateWorkflowGraph(
      nodes,
      edges,
      staff,
      { bagong_role: "Bagong Role" },
      [],
      "task_submission",
      { rolePermissions: new Map([["bagong_role", allowedPerms]]) },
    );
    expect(
      validation.warnings.some((w) => w.code === "approver_missing_review_permissions"),
    ).toBe(false);

    // Accounting Staff on monetary workflow should not trigger Review Queues warning
    const accountingPerms = resolvePermissions("accounting_staff", [], [], null);
    const accountingAudit = auditApproverRolePermissions(
      "accounting_staff",
      accountingPerms,
      "Accounting Staff",
      "petty_cash_request",
    );
    expect(accountingAudit?.hasRequiredAccess).toBe(true);

    // Dynamic sub-roles resolve per work item and skip static role permission audit
    expect(
      auditApproverRolePermissions("nearest_lead", new Set(), "Nearest Work Lead", "task_submission"),
    ).toBeNull();
  });
});
