// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowApprovalJourney } from "../../src/app/features/workflows/types";

const mocks = vi.hoisted(() => ({
  fetchClearance: vi.fn(),
  fetchJourney: vi.fn(),
  finalizeWork: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../src/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-1" },
    userProfile: { id: "user-1", full_name: "Gabriel Cahiyang", role: "member", org_id: "org-1" },
  }),
}));

vi.mock("../../src/app/components/ui/Toast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("../../src/app/features/budget/services/workFinancialClearanceService", () => ({
  fetchWorkFinancialClearance: mocks.fetchClearance,
  finalizeClearedWork: mocks.finalizeWork,
  verifySavedCompletion: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../src/app/features/workflows/services/workflowService", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../src/app/features/workflows/services/workflowService")
  >();
  return {
    ...actual,
    fetchEntityApprovalJourney: mocks.fetchJourney,
  };
});

import { WorkFinancialClearancePanel } from "../../src/app/features/budget/components/WorkFinancialClearancePanel";
import {
  ApprovalJourneyStrip,
  ApprovalStageBadgeButton,
} from "../../src/app/features/workflows/components/ApprovalJourneyStrip";

function makeTwoStageTaskJourney(): WorkflowApprovalJourney {
  return {
    instanceId: "inst-2stage",
    workflowKey: "task_review_flow",
    workflowName: "Task Output Review",
    versionNumber: 3,
    entityType: "task_submission",
    entityId: "task-dsadsadas",
    entityTitle: "dsadsadas",
    status: "in_progress",
    requesterId: "user-1",
    requesterName: "Gabriel Cahiyang",
    startedAt: "2026-12-03T07:59:11.000Z",
    completedAt: null,
    startLabel: "Work Submitted",
    terminalLabel: "Completed & Verified",
    totalSteps: 2,
    completedSteps: 0,
    currentStepIndex: 1,
    stages: [
      {
        stepNumber: 1,
        nodeId: "node-1",
        label: "Project Lead Review",
        targetRoleKey: "project_lead",
        targetRoleLabel: "Project Lead",
        approvalPolicy: "any_one",
        slaHours: null,
        status: "active",
        tokenId: "tok-1",
        enteredAt: "2026-12-03T07:59:11.000Z",
        dueAt: null,
        canAct: false,
        canReturn: true,
        canReject: false,
        approvalsRecorded: 0,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "head-1",
            fullName: "James Adrian Denoy",
            roleKey: "head",
            roleLabel: "Office Head",
            hasApproved: false,
          },
        ],
        sodEscalation: null,
        decision: null,
      },
      {
        stepNumber: 2,
        nodeId: "node-2",
        label: "Bagong Role Review",
        targetRoleKey: "bagong_role",
        targetRoleLabel: "Bagong Role",
        approvalPolicy: "any_one",
        slaHours: 24,
        status: "upcoming",
        tokenId: null,
        enteredAt: null,
        dueAt: null,
        canAct: false,
        canReturn: false,
        canReject: false,
        approvalsRecorded: 0,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "bagong-1",
            fullName: "Andres Manili",
            roleKey: "bagong_role",
            roleLabel: "Bagong Role",
            hasApproved: false,
          },
        ],
        sodEscalation: {
          mode: "auto",
          triggered: false,
          deduped: false,
          fromRoleLabel: "Bagong Role",
          toRoleLabel: "Project Lead / Office Head",
          note: "Escalates automatically if the sole officer submits.",
        },
        decision: null,
      },
    ],
    logs: [
      {
        id: "log-1",
        action: "start",
        nodeId: "node-start",
        nodeLabel: "Work Submitted",
        actorName: "Gabriel Cahiyang",
        actorRole: "Member",
        remarks: "Task submitted for review",
        actedAt: "2026-12-03T07:59:11.000Z",
        sodEscalated: false,
        sodDeduped: false,
      },
    ],
  };
}

function makeFiveStageJourney(): WorkflowApprovalJourney {
  return {
    ...makeTwoStageTaskJourney(),
    instanceId: "inst-5stage",
    entityId: "task-5stage",
    entityTitle: "Major LGU Procurement Report",
    totalSteps: 5,
    completedSteps: 1,
    currentStepIndex: 2,
    terminalLabel: "Fully Cleared & Verified",
    stages: [
      {
        stepNumber: 1,
        nodeId: "n1",
        label: "Initial Check",
        targetRoleKey: "member",
        targetRoleLabel: "Member",
        approvalPolicy: "any_one",
        slaHours: 12,
        status: "completed",
        tokenId: null,
        enteredAt: "2026-12-03T01:00:00.000Z",
        dueAt: null,
        canAct: false,
        canReturn: false,
        canReject: false,
        approvalsRecorded: 1,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "m1",
            fullName: "Maria Santos",
            roleKey: "member",
            roleLabel: "Member",
            hasApproved: true,
          },
        ],
        sodEscalation: null,
        decision: {
          action: "approve",
          actorName: "Maria Santos",
          actorRole: "Member",
          remarks: "Attachments verified.",
          actedAt: "2026-12-03T02:00:00.000Z",
        },
      },
      {
        stepNumber: 2,
        nodeId: "n2",
        label: "Bagong Role Review",
        targetRoleKey: "bagong_role",
        targetRoleLabel: "Bagong Role",
        approvalPolicy: "any_one",
        slaHours: 24,
        status: "active",
        tokenId: "tok-2",
        enteredAt: "2026-12-03T02:00:00.000Z",
        dueAt: "2026-12-04T02:00:00.000Z",
        canAct: false,
        canReturn: true,
        canReject: false,
        approvalsRecorded: 0,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "bagong-1",
            fullName: "Andres Manili",
            roleKey: "bagong_role",
            roleLabel: "Bagong Role",
            hasApproved: false,
          },
        ],
        sodEscalation: null,
        decision: null,
      },
      {
        stepNumber: 3,
        nodeId: "n3",
        label: "Accounting Audit",
        targetRoleKey: "accounting_staff",
        targetRoleLabel: "Accounting Staff",
        approvalPolicy: "any_one",
        slaHours: 24,
        status: "upcoming",
        tokenId: null,
        enteredAt: null,
        dueAt: null,
        canAct: false,
        canReturn: false,
        canReject: false,
        approvalsRecorded: 0,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "acct-1",
            fullName: "Kurt Dichosa",
            roleKey: "accounting_staff",
            roleLabel: "Accounting Staff",
            hasApproved: false,
          },
        ],
        sodEscalation: null,
        decision: null,
      },
      {
        stepNumber: 4,
        nodeId: "n4",
        label: "Division Review",
        targetRoleKey: "project_lead",
        targetRoleLabel: "Project Lead",
        approvalPolicy: "any_one",
        slaHours: 48,
        status: "upcoming",
        tokenId: null,
        enteredAt: null,
        dueAt: null,
        canAct: false,
        canReturn: false,
        canReject: false,
        approvalsRecorded: 0,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "lead-1",
            fullName: "Liza Reyes",
            roleKey: "project_lead",
            roleLabel: "Project Lead",
            hasApproved: false,
          },
        ],
        sodEscalation: null,
        decision: null,
      },
      {
        stepNumber: 5,
        nodeId: "n5",
        label: "Office Head Sign-off",
        targetRoleKey: "head",
        targetRoleLabel: "Office Head",
        approvalPolicy: "any_one",
        slaHours: 24,
        status: "upcoming",
        tokenId: null,
        enteredAt: null,
        dueAt: null,
        canAct: false,
        canReturn: false,
        canReject: false,
        approvalsRecorded: 0,
        approvalsRequired: 1,
        assignees: [
          {
            userId: "head-1",
            fullName: "James Adrian Denoy",
            roleKey: "head",
            roleLabel: "Office Head",
            hasApproved: false,
          },
        ],
        sodEscalation: null,
        decision: null,
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("Dynamic Approval Journey UI & conditional Accounting clearance", () => {
  it("hides Accounting settlement on unfunded tasks and opens a strictly read-only tracker modal for multi-stage flows", async () => {
    mocks.fetchClearance.mockResolvedValue({
      version: 1,
      rootId: "task-dsadsadas",
      nodeId: null,
      workAccepted: false,
      completionSubmitted: true,
      cashOutstanding: false,
      hasFinancialActivity: false,
      completed: false,
      canFinalize: false,
      workReviewState: "pending",
      financeState: "not_applicable",
      financeMessage: null,
    });
    mocks.fetchJourney.mockResolvedValue(makeTwoStageTaskJourney());

    render(<WorkFinancialClearancePanel root="task-dsadsadas" entityTitle="dsadsadas" />);

    await screen.findByText(/Waiting on James Adrian Denoy/i);
    expect(screen.getByText(/Next: 2\. Bagong Role Review \(Andres Manili/i)).toBeTruthy();
    expect(screen.getAllByText(/Project Lead Review/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Bagong Role Review/i).length).toBeGreaterThan(0);

    // Unfunded task MUST NOT display false Accounting settlement cleared text
    expect(screen.queryByText(/Accounting settlement/i)).toBeNull();
    expect(screen.queryByText(/All cash and receipts cleared/i)).toBeNull();

    // Press the strip to open the read-only tracker modal
    fireEvent.click(screen.getByRole("button", { name: /approval progress/i }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/1\.\s*Project Lead Review/i)).toBeTruthy();
    expect(within(dialog).getByText(/2\.\s*Bagong Role Review/i)).toBeTruthy();
    expect(within(dialog).getByText("James Adrian Denoy")).toBeTruthy();
    expect(within(dialog).getByText("Andres Manili")).toBeTruthy();
    expect(within(dialog).getByText("Completed & Verified")).toBeTruthy();

    // Strictly read-only modal: ZERO Approve/Reject/Return action buttons
    expect(within(dialog).queryByRole("button", { name: /approve/i })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /reject|decline|send back|return/i })).toBeNull();
    // Still no Accounting settlement section inside the modal for an unfunded task
    expect(within(dialog).queryByText(/Accounting settlement/i)).toBeNull();
  });

  it("shows Accounting settlement cleanly when the task has actual funding or petty cash activity", async () => {
    mocks.fetchClearance.mockResolvedValue({
      version: 1,
      rootId: "task-funded",
      nodeId: null,
      workAccepted: false,
      completionSubmitted: true,
      cashOutstanding: true,
      hasFinancialActivity: true,
      completed: false,
      canFinalize: false,
      workReviewState: "pending",
      financeState: "pending_accounting",
      financeMessage: "Accounting is reviewing the submitted receipts.",
    });
    mocks.fetchJourney.mockResolvedValue({
      ...makeTwoStageTaskJourney(),
      entityId: "task-funded",
      entityTitle: "Funded Field Inspection",
    });

    render(<WorkFinancialClearancePanel root="task-funded" entityTitle="Funded Field Inspection" />);

    await screen.findByText(/Waiting on James Adrian Denoy/i);
    expect(screen.getByText(/Accounting settlement/i)).toBeTruthy();
    expect(screen.getByText(/Pending Accounting/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /approval progress/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Accounting settlement/i)).toBeTruthy();
    expect(within(dialog).getByText(/Accounting is reviewing the submitted receipts/i)).toBeTruthy();
  });

  it("scales cleanly to 5+ approval stages using the compact numbered rail and renders all 5 stages in the modal", async () => {
    const fiveStage = makeFiveStageJourney();
    mocks.fetchJourney.mockResolvedValue(fiveStage);

    render(
      <ApprovalJourneyStrip
        entityType="task_submission"
        entityId="task-5stage"
        entityTitle="Major LGU Procurement Report"
        initialJourney={fiveStage}
      />,
    );

    await screen.findByText(/Stage 2 of 5/i);
    expect(screen.getByText(/Waiting on Andres Manili/i)).toBeTruthy();
    expect(screen.getByText(/Next: 3\. Accounting Audit \(Kurt Dichosa.*\).*\+2 more/i)).toBeTruthy();
    expect(screen.getByLabelText("5 approval stages")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /approval progress/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/1\.\s*Initial Check/i)).toBeTruthy();
    expect(within(dialog).getByText(/2\.\s*Bagong Role Review/i)).toBeTruthy();
    expect(within(dialog).getByText(/3\.\s*Accounting Audit/i)).toBeTruthy();
    expect(within(dialog).getByText(/4\.\s*Division Review/i)).toBeTruthy();
    expect(within(dialog).getByText(/5\.\s*Office Head Sign-off/i)).toBeTruthy();
    expect(within(dialog).getByText("Fully Cleared & Verified")).toBeTruthy();
    // PH MM/DD/YYYY hh:mm AM/PM timestamps displayed for submission & completed Stage 1
    expect(within(dialog).getAllByText(/12\/03\/2026, \d{2}:\d{2} (AM|PM)/).length).toBeGreaterThanOrEqual(2);
    expect(within(dialog).queryByRole("button", { name: /approve|reject|return/i })).toBeNull();
  });

  it("opens the full approval tracker modal from compact queue ApprovalStageBadgeButton pills", async () => {
    const twoStage = makeTwoStageTaskJourney();
    mocks.fetchJourney.mockResolvedValue(twoStage);

    render(
      <ApprovalStageBadgeButton
        entityType="task_submission"
        entityId="task-dsadsadas"
        entityTitle="dsadsadas"
        workflowState={{
          instanceId: "inst-2stage",
          workflowName: "Task Output Review",
          instanceStatus: "in_progress",
          tokenId: "tok-1",
          nodeId: "node-1",
          nodeLabel: "Project Lead Review",
          targetRoleKey: "project_lead",
          targetRoleLabel: "Project Lead",
          approvalPolicy: "any_one",
          approvalsRecorded: 0,
          approvalsRequired: 1,
          dueAt: null,
          canAct: false,
          canReturn: false,
          canReject: false,
          currentStepIndex: 1,
          totalSteps: 2,
          completedSteps: 0,
          currentAssignees: ["James Adrian Denoy"],
          nextNodeLabel: "Bagong Role Review",
          nextRoleLabel: "Bagong Role",
          nextAssignees: ["Andres Manili"],
        }}
      />,
    );

    const badge = screen.getByRole("button", { name: /Stage 1\/2 · Project Lead Review/i });
    fireEvent.click(badge);

    await waitFor(() => expect(mocks.fetchJourney).toHaveBeenCalledWith("task_submission", "task-dsadsadas"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/1\.\s*Project Lead Review/i)).toBeTruthy();
    expect(within(dialog).getByText(/2\.\s*Bagong Role Review/i)).toBeTruthy();
  });
});
