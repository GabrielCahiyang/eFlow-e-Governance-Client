// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  autoLayoutWorkflowNodes,
  evaluateConditionRule,
  getTopologicalFlowOrder,
  getValidReturnTargets,
  insertNodeOnEdge,
  removeNodeWithBridge,
  simulateWorkflowRoute,
  validateWorkflowGraph,
  wouldCreateRoleCycle,
} from "../../src/app/features/workflows/engine/graphValidator";
import type {
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowOfficeOption,
  WorkflowStaffMember,
} from "../../src/app/features/workflows/types";

const serviceMocks = vi.hoisted(() => ({
  advanceWorkflowToken: vi.fn(),
  resubmitWorkflowInstance: vi.fn(),
}));

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/app/features/workflows/services/workflowService", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../src/app/features/workflows/services/workflowService")
  >();
  return {
    ...actual,
    advanceWorkflowToken: serviceMocks.advanceWorkflowToken,
    resubmitWorkflowInstance: serviceMocks.resubmitWorkflowInstance,
  };
});

vi.mock("../../src/app/components/ui/Toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

import {
  administrativeSubPages,
  resolveSupportPage,
  resolveSupportSubTab,
} from "../../src/app/features/navigation/administrativePages";
import { WorkflowActionBar } from "../../src/app/features/workflows/components/WorkflowActionBar";
import { WorkflowRouteSimulator } from "../../src/app/features/workflows/components/WorkflowRouteSimulator";
import { WorkflowTableView } from "../../src/app/features/workflows/components/WorkflowTableView";

function makeNode(
  id: string,
  nodeType: WorkflowNodeRecord["nodeType"],
  overrides: Partial<WorkflowNodeRecord> = {},
): WorkflowNodeRecord {
  return {
    id,
    versionId: "v1",
    nodeKey: id,
    label: id,
    nodeType,
    targetRoleKey: nodeType === "role_step" ? "head" : null,
    scopeResolution: "same_office_as_requester",
    specificOfficeId: null,
    approvalPolicy: "any_one",
    joinPolicy: "any_incoming",
    actionHook: null,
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
  overrides: Partial<WorkflowEdgeRecord> = {},
): WorkflowEdgeRecord {
  return {
    id,
    versionId: "v1",
    sourceNodeId,
    targetNodeId,
    edgeType,
    label: edgeType,
    priority: edgeType === "default" ? 20 : 10,
    conditionJson: null,
    ...overrides,
  };
}

const SAMPLE_STAFF: WorkflowStaffMember[] = [
  {
    id: "u-head",
    fullName: "James Adrian Denoy",
    role: "head",
    customRoleKey: null,
    effectiveRoleKey: "head",
    orgId: "org-ledipo",
    isActive: true,
  },
  {
    id: "u-acct",
    fullName: "Kurt Dichosa",
    role: "accounting_staff",
    customRoleKey: null,
    effectiveRoleKey: "accounting_staff",
    orgId: "org-ledipo",
    isActive: true,
  },
  {
    id: "u-ojt",
    fullName: "Andres Manili",
    role: "member",
    customRoleKey: "ojt",
    effectiveRoleKey: "ojt",
    orgId: "org-ledipo",
    isActive: true,
  },
];

describe("Dynamic Workflow DAG Engine & System Navigation", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("places Approval Flows under System & Maintenance and omits Role Hierarchy from Admin sub-pages", () => {
    expect(resolveSupportPage("administration", "Approval Flows")).toBe("System & Maintenance");
    expect(resolveSupportSubTab("administration", "Approval Flows")).toBe("approval-flows");
    expect(
      administrativeSubPages.some((item) => item.label === "Approval Flows" && item.section === "administration"),
    ).toBe(true);
    expect(
      administrativeSubPages.some((item) => String(item.label).toLowerCase().includes("hierarchy")),
    ).toBe(false);
  });

  it("validates a branching cash flow with controlled return arrows and simulates ₱15k vs ₱65k accurately", () => {
    const nodes: WorkflowNodeRecord[] = [
      makeNode("start", "start", { label: "Cash Request Submitted" }),
      makeNode("check", "condition_gateway", {
        label: "Amount ₱50,000 or more?",
        configJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeNode("head", "role_step", { label: "Office Head Approval", targetRoleKey: "head" }),
      makeNode("acct", "role_step", {
        label: "Accounting Verification",
        targetRoleKey: "accounting_staff",
      }),
      makeNode("done", "terminal_approved", { label: "Approved for Release" }),
    ];

    const edges: WorkflowEdgeRecord[] = [
      makeEdge("e1", "start", "check", "approve"),
      makeEdge("e2", "check", "head", "conditional", {
        conditionJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeEdge("e3", "check", "acct", "default"),
      makeEdge("e4", "head", "acct", "approve"),
      makeEdge("e5", "head", "start", "return_for_revision"),
      makeEdge("e6", "acct", "done", "approve"),
    ];

    const check = validateWorkflowGraph(nodes, edges, SAMPLE_STAFF);
    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);
    // Single-officer SoD advisories are non-blocking warnings when only 1 staff holds each role
    expect(check.warnings.every((w) => w.code === "single_approver_sod_risk")).toBe(true);

    const highRoute = simulateWorkflowRoute(nodes, edges, SAMPLE_STAFF, {
      amount: 65000,
      officeId: "org-ledipo",
    });
    expect(highRoute.visitedNodeIds).toEqual(["start", "check", "head", "acct", "done"]);
    expect(highRoute.outcome).toBe("approved");
    expect(highRoute.steps.find((s) => s.nodeId === "head")?.assignees[0]?.fullName).toBe(
      "James Adrian Denoy",
    );

    const lowRoute = simulateWorkflowRoute(nodes, edges, SAMPLE_STAFF, {
      amount: 15000,
      officeId: "org-ledipo",
    });
    expect(lowRoute.visitedNodeIds).toEqual(["start", "check", "acct", "done"]);
    expect(lowRoute.outcome).toBe("approved");
  });

  it("blocks forward approval cycles, missing rule fallback, Admin operational assignment, and flags unstaffed custom roles", () => {
    const cyclicNodes = [
      makeNode("start", "start"),
      makeNode("a", "role_step", { label: "Step A", targetRoleKey: "head" }),
      makeNode("b", "role_step", { label: "Step B", targetRoleKey: "unstaffed_role" }),
      makeNode("done", "terminal_approved"),
    ];
    const cyclicEdges = [
      makeEdge("e1", "start", "a", "approve"),
      makeEdge("e2", "a", "b", "approve"),
      makeEdge("e3", "b", "a", "approve"),
      makeEdge("e4", "b", "done", "approve"),
    ];

    const res = validateWorkflowGraph(cyclicNodes, cyclicEdges, SAMPLE_STAFF, {
      unstaffed_role: "Budget Examiner",
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.code === "cycle")).toBe(true);
    expect(res.warnings.some((w) => w.code === "unstaffed_role")).toBe(true);

    const adminNodes = [
      makeNode("start", "start"),
      makeNode("bad", "role_step", { label: "Admin Signoff", targetRoleKey: "admin" }),
      makeNode("done", "terminal_approved"),
    ];
    const adminRes = validateWorkflowGraph(
      adminNodes,
      [makeEdge("e1", "start", "bad"), makeEdge("e2", "bad", "done")],
      SAMPLE_STAFF,
    );
    expect(adminRes.valid).toBe(false);
    expect(adminRes.errors.some((e) => e.code === "admin_operational_block")).toBe(true);
  });

  it("evaluates centavo-safe thresholds, auto-arranges nodes, and blocks role hierarchy loops", () => {
    expect(
      evaluateConditionRule({ field: "amount", op: "gte", value: 50000 }, { amount: 49999.99 }),
    ).toBe(false);
    expect(
      evaluateConditionRule({ field: "amount", op: "gte", value: 50000 }, { amount: 50000 }),
    ).toBe(true);

    const laidOut = autoLayoutWorkflowNodes(
      [makeNode("start", "start"), makeNode("done", "terminal_approved")],
      [makeEdge("e1", "start", "done")],
      "TB",
    );
    expect(laidOut[1].positionY).toBeGreaterThan(laidOut[0].positionY);

    const parentMap = new Map<string, string | null>([
      ["head", null],
      ["member", "head"],
      ["ojt", "member"],
    ]);
    expect(wouldCreateRoleCycle("head", "ojt", parentMap)).toBe(true);
    expect(wouldCreateRoleCycle("ojt", "head", parentMap)).toBe(false);
  });

  it("enforces separation of duties & required remarks on Send back in WorkflowActionBar", async () => {
    // Requester cannot see approval controls
    const { rerender } = render(
      <WorkflowActionBar
        tokenId="tok-1"
        instanceId="inst-1"
        mode="decide"
        isRequester
        isAdmin={false}
      />,
    );
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();

    // Admin cannot bypass operational approvals
    rerender(
      <WorkflowActionBar
        tokenId="tok-1"
        instanceId="inst-1"
        mode="decide"
        isRequester={false}
        isAdmin
      />,
    );
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();

    // Authorized custom-role approver can decide; Send back requires remarks
    serviceMocks.advanceWorkflowToken.mockResolvedValue({
      instanceId: "inst-1",
      status: "returned",
    });
    const onCompleted = vi.fn();
    rerender(
      <WorkflowActionBar
        tokenId="tok-1"
        instanceId="inst-1"
        mode="decide"
        canReturn
        canReject
        isRequester={false}
        isAdmin={false}
        onCompleted={onCompleted}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /send back/i }));
    expect(serviceMocks.advanceWorkflowToken).not.toHaveBeenCalled();
    expect(
      screen.getByText(/add a short note before sending back or rejecting/i),
    ).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Attach official receipt scan." },
    });
    fireEvent.click(screen.getByRole("button", { name: /send back/i }));

    await waitFor(() =>
      expect(serviceMocks.advanceWorkflowToken).toHaveBeenCalledWith(
        "tok-1",
        "return",
        "Attach official receipt scan.",
      ),
    );
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it("enforces production validations: Specific Office, distinct Amount Check targets, SLA bounds, duplicates, and high-quorum warning", () => {
    const offices: WorkflowOfficeOption[] = [
      { id: "org-ledipo", name: "LEDIPO" },
      { id: "org-acct", name: "City Accounting Office" },
    ];
    const manyAccountants: WorkflowStaffMember[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `acct-${idx + 1}`,
      fullName: `Accounting Officer ${idx + 1}`,
      role: "accounting_staff",
      customRoleKey: null,
      effectiveRoleKey: "accounting_staff",
      orgId: "org-acct",
      isActive: true,
    }));

    const badNodes: WorkflowNodeRecord[] = [
      makeNode("start", "start", { label: "Request Submitted" }),
      makeNode("check", "condition_gateway", {
        label: "Amount ≥ ₱50,000",
        configJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeNode("missingOffice", "role_step", {
        label: "Specific Office Review",
        targetRoleKey: "accounting_staff",
        scopeResolution: "specific_office",
        specificOfficeId: null,
        slaHours: 5000, // exceeds 2,160h max
      }),
      makeNode("quorumStage", "role_step", {
        label: "Unanimous Accounting Panel",
        targetRoleKey: "accounting_staff",
        scopeResolution: "specific_office",
        specificOfficeId: "org-acct",
        approvalPolicy: "all_in_scope",
        slaHours: 24,
      }),
      makeNode("done", "terminal_approved", { label: "Final Approval" }),
    ];

    const badEdges: WorkflowEdgeRecord[] = [
      makeEdge("e1", "start", "check", "approve"),
      // Both branches go to the exact same target -> gateway_same_target error
      makeEdge("e2", "check", "missingOffice", "conditional", {
        conditionJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeEdge("e3", "check", "missingOffice", "default"),
      // Duplicate transition
      makeEdge("e4", "missingOffice", "quorumStage", "approve"),
      makeEdge("e5", "missingOffice", "quorumStage", "approve"),
      makeEdge("e6", "quorumStage", "done", "approve"),
    ];

    const res = validateWorkflowGraph(badNodes, badEdges, manyAccountants, {}, offices);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.code === "missing_office")).toBe(true);
    expect(res.errors.some((e) => e.code === "invalid_sla")).toBe(true);
    expect(res.errors.some((e) => e.code === "gateway_same_target")).toBe(true);
    expect(res.errors.some((e) => e.code === "duplicate_transition")).toBe(true);
    expect(res.warnings.some((w) => w.code === "high_quorum_risk")).toBe(true);
  });

  it("supports inline edge splicing, linear delete auto-bridge, ancestor-only return targets, and topological ordering", () => {
    const start = makeNode("start", "start", { label: "Submission" });
    const head = makeNode("head", "role_step", { label: "Office Head", targetRoleKey: "head" });
    const acct = makeNode("acct", "role_step", { label: "Accounting", targetRoleKey: "accounting_staff" });
    const done = makeNode("done", "terminal_approved", { label: "Final Approval" });

    const baseNodes = [done, acct, start, head];
    const baseEdges = [
      makeEdge("e1", "start", "head", "approve"),
      makeEdge("e2", "head", "acct", "approve"),
      makeEdge("e3", "acct", "done", "approve"),
    ];

    // Topological order always puts Submission first and Final Approval last
    expect(getTopologicalFlowOrder(baseNodes, baseEdges).map((n) => n.id)).toEqual([
      "start",
      "head",
      "acct",
      "done",
    ]);

    // Ancestor-only return targets for "head" only includes Submission (never downstream "acct")
    expect(getValidReturnTargets("head", baseNodes, baseEdges).map((n) => n.id)).toEqual(["start"]);
    expect(getValidReturnTargets("acct", baseNodes, baseEdges).map((n) => n.id).sort()).toEqual([
      "head",
      "start",
    ]);

    // Inline splice on e2 (head -> acct) inserts budget review cleanly in between
    const budget = makeNode("budget", "role_step", { label: "Budget Check", targetRoleKey: "head" });
    const spliced = insertNodeOnEdge(baseNodes, baseEdges, "e2", budget);
    expect(spliced.edges.some((e) => e.sourceNodeId === "head" && e.targetNodeId === "budget")).toBe(true);
    expect(spliced.edges.some((e) => e.sourceNodeId === "budget" && e.targetNodeId === "acct")).toBe(true);

    // Deleting middle linear stage "budget" cleanly auto-bridges head -> acct
    const bridged = removeNodeWithBridge(spliced.nodes, spliced.edges, "budget");
    expect(bridged.bridged).toBe(true);
    expect(bridged.nodes.some((n) => n.id === "budget")).toBe(false);
    expect(bridged.edges.some((e) => e.sourceNodeId === "head" && e.targetNodeId === "acct")).toBe(true);
  });

  it("scales cleanly with 15 Accounting Officers in Route Simulator & Step Table (no name overflow + searchable popover + SoD check)", () => {
    const offices: WorkflowOfficeOption[] = [
      { id: "org-ledipo", name: "LEDIPO" },
      { id: "org-acct", name: "City Accounting Office" },
    ];
    const officeNameMap = { "org-ledipo": "LEDIPO", "org-acct": "City Accounting Office" };
    const largeStaff: WorkflowStaffMember[] = [
      SAMPLE_STAFF[0], // 1 Head in LEDIPO
      ...Array.from({ length: 15 }, (_, idx) => ({
        id: `acct-${idx + 1}`,
        fullName: `Accounting Officer ${String(idx + 1).padStart(2, "0")}`,
        role: "accounting_staff",
        customRoleKey: null,
        effectiveRoleKey: "accounting_staff",
        orgId: "org-acct",
        isActive: true,
      })),
    ];

    const nodes = [
      makeNode("start", "start", { label: "Cash Request Submitted" }),
      makeNode("head", "role_step", {
        label: "Office Head Approval",
        targetRoleKey: "head",
        scopeResolution: "same_office_as_requester",
        slaHours: 24,
      }),
      makeNode("acct", "role_step", {
        label: "Accounting Verification",
        targetRoleKey: "accounting_staff",
        scopeResolution: "specific_office",
        specificOfficeId: "org-acct",
        slaHours: 24,
      }),
      makeNode("done", "terminal_approved", { label: "Final Approval" }),
    ];
    const edges = [
      makeEdge("e1", "start", "head", "approve"),
      makeEdge("e2", "head", "acct", "approve"),
      makeEdge("e3", "acct", "done", "approve"),
    ];

    // Simulate as Head (triggers SoD block on Office Head Approval since only 1 Head exists in LEDIPO)
    const sim = simulateWorkflowRoute(nodes, edges, largeStaff, {
      amount: 65000,
      officeId: "org-ledipo",
      requesterRoleKey: "head",
      roleLabels: { head: "Head", accounting_staff: "Accounting Staff" },
      officeNameMap,
    });
    expect(sim.totalSlaHours).toBe(48);
    expect(sim.sodBlockedNodeIds).toEqual(["head"]);
    expect(sim.steps.find((s) => s.nodeId === "acct")?.assignees).toHaveLength(15);

    render(
      <WorkflowRouteSimulator
        offices={offices}
        assignableRoles={[
          { key: "head", label: "Head" },
          { key: "accounting_staff", label: "Accounting Staff" },
        ]}
        officeId="org-ledipo"
        onOfficeChange={vi.fn()}
        amountRaw="65000"
        onAmountChange={vi.fn()}
        requesterRoleKey="head"
        onRequesterRoleChange={vi.fn()}
        simulation={sim}
        onFocusNode={vi.fn()}
      />,
    );

    // Must render compact "15 eligible" button — NOT raw comma-separated list of 15 officers
    expect(screen.queryByText(/Accounting Officer 01, Accounting Officer 02/)).toBeNull();
    expect(screen.getByText(/0 eligible \(SoD\)/i)).toBeTruthy();
    const eligibleBtn = screen.getByRole("button", { name: /15 eligible/i });
    fireEvent.click(eligibleBtn);

    // Searchable portal popover opens and filters cleanly
    const searchInput = screen.getByLabelText(/Filter eligible approvers/i);
    fireEvent.change(searchInput, { target: { value: "Officer 14" } });
    expect(screen.getByText("Accounting Officer 14")).toBeTruthy();
    expect(screen.queryByText("Accounting Officer 01")).toBeNull();

    // Table view also updates inline role cleanly
    cleanup();
    const onUpdateNode = vi.fn();
    render(
      <WorkflowTableView
        nodes={nodes}
        edges={edges}
        staff={largeStaff}
        offices={offices}
        officeNameMap={officeNameMap}
        assignableRoles={[
          { key: "head", label: "Head" },
          { key: "accounting_staff", label: "Accounting Staff" },
        ]}
        roleLabelMap={{ head: "Head", accounting_staff: "Accounting Staff" }}
        isDraft
        selectedNodeId="acct"
        errorsByNodeId={new Map()}
        warningsByNodeId={new Map()}
        onSelectNode={vi.fn()}
        onUpdateNode={onUpdateNode}
        onSetPrimaryForwardTarget={vi.fn()}
        onInsertAfterNode={vi.fn()}
        onDuplicateNode={vi.fn()}
        onDeleteNode={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: /15 eligible/i })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Approval policy for Accounting Verification/i), {
      target: { value: "all_in_scope" },
    });
    expect(onUpdateNode).toHaveBeenCalledWith("acct", { approvalPolicy: "all_in_scope" });
  });
});
