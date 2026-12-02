// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Notification } from "../../src/app/services/notificationService";
import {
  completeNotificationNavigationIntent,
  peekNotificationNavigationIntent,
} from "../../src/app/features/notifications/navigationIntent";

const mocks = vi.hoisted(() => ({
  role: "accounting_staff" as "accounting_staff" | "member" | "head",
  customRoleKey: null as string | null,
  allowedPermissions: null as Set<string> | null,
  pendingWorkflowApprovals: [] as Array<Record<string, unknown>>,
  sampleNotification: {
    id: "notif-acct-1",
    type: "petty_cash_liquidation_accounting_review",
    title: "Liquidation ready for accounting settlement",
    message: 'Receipt package for "Field Inspection" is ready for settlement.',
    taskId: "other-employee-task-999",
    financialRecordId: "liq-999",
    financialRecordType: "petty_cash_liquidation",
    read: false,
    createdAt: Date.parse("2026-11-22T04:00:00Z"),
  } as Notification,
  pushNavigationHistory: vi.fn(),
}));

vi.mock("../../src/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "acct-user-1" },
    userProfile: {
      id: "acct-user-1",
      role: mocks.role,
      custom_role_key: mocks.customRoleKey,
      org_id: "org-1",
    },
    can: (permission: string) =>
      mocks.allowedPermissions ? mocks.allowedPermissions.has(permission) : true,
  }),
}));

vi.mock("../../src/app/hooks/useSupabaseData", () => ({
  useTasksData: () => ({ tasks: [], loading: false, error: null, retry: vi.fn() }),
}));

vi.mock("../../src/app/features/action-center/components/UpdatesFeed", () => ({
  UpdatesFeed: ({ onOpen }: { onOpen: (item: Notification) => void }) => (
    <button type="button" onClick={() => onOpen(mocks.sampleNotification)}>
      Open settlement update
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

vi.mock("../../src/app/shared/navigationHistory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/shared/navigationHistory")>();
  return {
    ...actual,
    pushNavigationHistory: (...args: unknown[]) => mocks.pushNavigationHistory(...args),
  };
});

import { ActionCenter } from "../../src/app/features/action-center/components/ActionCenter";

beforeEach(() => {
  sessionStorage.clear();
  mocks.role = "accounting_staff";
  mocks.customRoleKey = null;
  mocks.allowedPermissions = null;
  mocks.pendingWorkflowApprovals = [];
  mocks.sampleNotification = {
    id: "notif-acct-1",
    type: "petty_cash_liquidation_accounting_review",
    title: "Liquidation ready for accounting settlement",
    message: 'Receipt package for "Field Inspection" is ready for settlement.',
    taskId: "other-employee-task-999",
    financialRecordId: "liq-999",
    financialRecordType: "petty_cash_liquidation",
    read: false,
    createdAt: Date.parse("2026-11-22T04:00:00Z"),
  };
  mocks.pushNavigationHistory.mockReset();
  window.history.replaceState({}, "", "/inbox?page=Notifications");
});

afterEach(() => {
  completeNotificationNavigationIntent("notif-acct-1");
  completeNotificationNavigationIntent("notif-custom-funding");
  completeNotificationNavigationIntent("notif-wf-petty");
  cleanup();
});

describe("ActionCenter Accounting Staff notification routing", () => {
  it("opens settlement notifications carrying another user's taskId without blocking on personal task membership", async () => {
    render(<ActionCenter role="accounting_staff" page="Notifications" />);

    fireEvent.click(screen.getByRole("button", { name: "Open settlement update" }));

    await waitFor(() => {
      expect(mocks.pushNavigationHistory).toHaveBeenCalledWith(
        "/voucher-cash-releases?page=Settlements",
      );
    });
    expect(screen.queryByText(/referenced task is unavailable/i)).toBeNull();
    expect(peekNotificationNavigationIntent("acct-user-1")).toMatchObject({
      notificationId: "notif-acct-1",
      kind: "budget",
      financialRecordId: "liq-999",
      financialRecordType: "petty_cash_liquidation",
    });
  });

  it("routes a custom role granted accounting permissions straight to Settlements and Accounting Overview", async () => {
    mocks.role = "member";
    mocks.customRoleKey = "treasury_analyst";
    mocks.allowedPermissions = new Set([
      "navigation.accounting_overview",
      "navigation.accounting_releases",
      "accounting.release_cash",
      "accounting.settle_liquidation",
    ]);

    const view = render(<ActionCenter role="member" page="Notifications" />);
    fireEvent.click(screen.getByRole("button", { name: "Open settlement update" }));

    await waitFor(() => {
      expect(mocks.pushNavigationHistory).toHaveBeenCalledWith(
        "/voucher-cash-releases?page=Settlements",
      );
    });

    mocks.pushNavigationHistory.mockReset();
    mocks.sampleNotification = {
      id: "notif-custom-funding",
      type: "project_funding_certification",
      title: "Project funding awaiting certification",
      message: 'Funding request for "Public Market Upgrade" is ready for certification.',
      projectId: "proj-42",
      financialRecordId: "pf-42",
      financialRecordType: "project_funding",
      read: false,
      createdAt: Date.parse("2026-11-22T05:00:00Z"),
    };

    fireEvent.click(screen.getByRole("button", { name: "Open settlement update" }));
    await waitFor(() => {
      expect(mocks.pushNavigationHistory).toHaveBeenCalledWith(
        "/accounting-overview?page=Accounting+Overview",
      );
    });
    view.unmount();
  });

  it("routes a custom role holding a pending financial workflow token to Needs action without blocking", async () => {
    mocks.role = "member";
    mocks.customRoleKey = "budget_reviewer";
    mocks.allowedPermissions = new Set(["navigation.projects"]);
    mocks.pendingWorkflowApprovals = [
      {
        tokenId: "tok-1",
        instanceId: "inst-1",
        blueprintId: "bp-1",
        workflowKey: "office_petty_cash_flow",
        workflowName: "Office Petty Cash",
        versionId: "ver-1",
        versionNumber: 1,
        entityType: "office_petty_cash",
        entityId: "opc-77",
        entityTitle: "Office Supplies Replenishment",
        originOfficeId: "org-1",
        officeName: "LEDIPO",
        requesterId: "other-user",
        requesterName: "Staff",
        nodeId: "node-1",
        nodeLabel: "Budget Reviewer Check",
        targetRoleKey: "budget_reviewer",
        targetRoleLabel: "Budget Reviewer",
        contextSnapshot: { amount: 2500 },
        enteredAt: "2026-11-22T05:00:00Z",
        dueAt: null,
        canReturn: true,
        canReject: true,
      },
    ];
    mocks.sampleNotification = {
      id: "notif-wf-petty",
      type: "petty_cash_request",
      title: "Office petty cash awaiting review",
      message: "Office Supplies Replenishment needs approval.",
      financialRecordId: "opc-77",
      financialRecordType: "office_petty_cash",
      read: false,
      createdAt: Date.parse("2026-11-22T05:00:00Z"),
    };

    render(<ActionCenter role="member" page="Notifications" />);
    await waitFor(() => {
      // Allow the pending workflow approvals effect to hydrate.
      expect(screen.getByRole("button", { name: "Open settlement update" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Open settlement update" }));

    await waitFor(() => {
      expect(mocks.pushNavigationHistory).toHaveBeenCalledWith(
        "/inbox?page=Needs+action",
      );
    });
    expect(screen.queryByText(/no available destination/i)).toBeNull();
  });
});
