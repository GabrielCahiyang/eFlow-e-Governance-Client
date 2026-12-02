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
  validateWorkflowConnection,
  validateWorkflowGraph,
  wouldCreateRoleCycle,
} from "../../src/app/features/workflows/engine/graphValidator";
import type {
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowStaffMember,
} from "../../src/app/features/workflows/types";

const serviceMocks = vi.hoisted(() => ({
  advanceWorkflowToken: vi.fn(),
  resubmitWorkflowInstance: vi.fn(),
  supabaseRpc: vi.fn(),
}));

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/supabase", () => ({
  supabase: {
    rpc: serviceMocks.supabaseRpc,
  },
}));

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
import { analyzeWorkflowHealth } from "../../src/app/features/workflows/engine/workflowFlowAdvisor";
import { answerWorkflowQuestion } from "../../src/app/features/workflows/engine/workflowHelperBrain";
import { fetchWorkflowPublishLock } from "../../src/app/features/workflows/services/workflowService";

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
        configJson: { sod_escalation_mode: "manual", sod_escalation_role_key: "head" },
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
      makeEdge("e7", "acct", "start", "return_for_revision"),
    ];

    const check = validateWorkflowGraph(nodes, edges, SAMPLE_STAFF);
    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);
    // Office Head (top authority) is NOT blocked even with 1 officer, and Accounting Staff has Manual escalation set.
    expect(check.warnings).toEqual([]);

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
    expect(res.errors.some((e) => e.code === "unstaffed_role")).toBe(true);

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

  it("enforces LEDIPO production validations: distinct Amount Check targets, SLA bounds, duplicates, and high-quorum warning", () => {
    const manyAccountants: WorkflowStaffMember[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `acct-${idx + 1}`,
      fullName: `Accounting Officer ${idx + 1}`,
      role: "accounting_staff",
      customRoleKey: null,
      effectiveRoleKey: "accounting_staff",
      orgId: "org-ledipo",
      isActive: true,
    }));

    const badNodes: WorkflowNodeRecord[] = [
      makeNode("start", "start", { label: "Request Submitted" }),
      makeNode("check", "condition_gateway", {
        label: "Amount ≥ ₱50,000",
        configJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeNode("badSla", "role_step", {
        label: "Initial Verification",
        targetRoleKey: "accounting_staff",
        slaHours: 5000, // exceeds 2,160h max
      }),
      makeNode("quorumStage", "role_step", {
        label: "Unanimous Accounting Panel",
        targetRoleKey: "accounting_staff",
        approvalPolicy: "all_in_scope",
        slaHours: 24,
      }),
      makeNode("done", "terminal_approved", { label: "Final Approval" }),
    ];

    const badEdges: WorkflowEdgeRecord[] = [
      makeEdge("e1", "start", "check", "approve"),
      // Both branches go to the exact same target -> gateway_same_target error
      makeEdge("e2", "check", "badSla", "conditional", {
        conditionJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeEdge("e3", "check", "badSla", "default"),
      // Duplicate transition
      makeEdge("e4", "badSla", "quorumStage", "approve"),
      makeEdge("e5", "badSla", "quorumStage", "approve"),
      makeEdge("e6", "quorumStage", "done", "approve"),
    ];

    const res = validateWorkflowGraph(badNodes, badEdges, manyAccountants, {}, [], "petty_cash_request");
    expect(res.valid).toBe(false);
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

    // Return-for-Revision targets must strictly point back to Submission (never another approval stage)
    expect(getValidReturnTargets("head", baseNodes, baseEdges).map((n) => n.id)).toEqual(["start"]);
    expect(getValidReturnTargets("acct", baseNodes, baseEdges).map((n) => n.id)).toEqual(["start"]);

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

  it("scales cleanly with 15 LEDIPO Accounting Officers in Route Simulator & Step Table (no multi-office chrome + searchable popover + SoD check)", () => {
    const largeStaff: WorkflowStaffMember[] = [
      SAMPLE_STAFF[0], // 1 Head in LEDIPO
      ...Array.from({ length: 15 }, (_, idx) => ({
        id: `acct-${idx + 1}`,
        fullName: `Accounting Officer ${String(idx + 1).padStart(2, "0")}`,
        role: "accounting_staff",
        customRoleKey: null,
        effectiveRoleKey: "accounting_staff",
        orgId: "org-ledipo",
        isActive: true,
      })),
    ];

    const nodes = [
      makeNode("start", "start", { label: "Cash Request Submitted" }),
      makeNode("head", "role_step", {
        label: "Office Head Approval",
        targetRoleKey: "head",
        slaHours: 24,
      }),
      makeNode("acct", "role_step", {
        label: "Accounting Verification",
        targetRoleKey: "accounting_staff",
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
      officeId: null,
      requesterRoleKey: "head",
      roleLabels: { head: "Head", accounting_staff: "Accounting Staff" },
    });
    expect(sim.totalSlaHours).toBe(48);
    expect(sim.sodBlockedNodeIds).toEqual(["head"]);
    expect(sim.steps.find((s) => s.nodeId === "acct")?.assignees).toHaveLength(15);

    render(
      <WorkflowRouteSimulator
        assignableRoles={[
          { key: "head", label: "Head" },
          { key: "accounting_staff", label: "Accounting Staff" },
        ]}
        amountRaw="65000"
        onAmountChange={vi.fn()}
        requesterRoleKey="head"
        onRequesterRoleChange={vi.fn()}
        simulation={sim}
        onFocusNode={vi.fn()}
      />,
    );

    // Must NOT render Submitting Office dropdown (LEDIPO-only)
    expect(screen.queryByLabelText(/Submitting Office/i)).toBeNull();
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

    // Table view also updates inline role cleanly with zero multi-office selector
    cleanup();
    const onUpdateNode = vi.fn();
    render(
      <WorkflowTableView
        nodes={nodes}
        edges={edges}
        staff={largeStaff}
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

    expect(screen.queryByLabelText(/Approver scope/i)).toBeNull();
    expect(screen.getByRole("button", { name: /15 eligible/i })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Approval policy for Accounting Verification/i), {
      target: { value: "all_in_scope" },
    });
    expect(onUpdateNode).toHaveBeenCalledWith("acct", { approvalPolicy: "all_in_scope" });
  });

  it("maps Strict Active-Project Publish Lock payload cleanly for blocked and clear states", async () => {
    serviceMocks.supabaseRpc.mockResolvedValueOnce({
      data: {
        can_publish: false,
        active_project_count: 2,
        active_projects: [
          { id: "p1", title: "Public Market Upgrade", status: "active", org_name: "LEDIPO" },
          { id: "p2", title: "Drainage Phase 2", status: "planning", org_name: "Engineering" },
        ],
        open_instance_count: 1,
        open_instances: [
          { id: "i1", entity_title: "CA-2026-01", status: "in_progress", workflow_name: "Cash Advance" },
        ],
      },
      error: null,
    });

    const locked = await fetchWorkflowPublishLock();
    expect(locked.canPublish).toBe(false);
    expect(locked.activeProjectCount).toBe(2);
    expect(locked.activeProjects.map((p) => p.title)).toEqual([
      "Public Market Upgrade",
      "Drainage Phase 2",
    ]);
    expect(locked.openInstanceCount).toBe(1);

    serviceMocks.supabaseRpc.mockResolvedValueOnce({
      data: {
        can_publish: true,
        active_project_count: 0,
        active_projects: [],
        open_instance_count: 0,
        open_instances: [],
      },
      error: null,
    });

    const unlocked = await fetchWorkflowPublishLock();
    expect(unlocked.canPublish).toBe(true);
    expect(unlocked.activeProjectCount).toBe(0);
    expect(unlocked.openInstanceCount).toBe(0);
  });

  it("supports dynamic Project/Task/Subtask/Nearest Lead sub-roles without false unstaffed warnings and simulates SoD auto-climb", () => {
    const nodes = [
      makeNode("start", "start", { label: "Subtask Submitted" }),
      makeNode("near", "role_step", {
        label: "Nearest Work Lead Review",
        targetRoleKey: "nearest_lead",
        slaHours: 24,
      }),
      makeNode("pl", "role_step", {
        label: "Project Lead Sign-off",
        targetRoleKey: "project_lead",
        slaHours: 24,
      }),
      makeNode("done", "terminal_approved", {
        label: "Subtask Verified",
        actionHook: "approve_subtask_output",
      }),
    ];
    const edges = [
      makeEdge("e1", "start", "near", "approve"),
      makeEdge("e2", "near", "pl", "approve"),
      makeEdge("e3", "pl", "done", "approve"),
      makeEdge("e4", "near", "start", "return_for_revision"),
      makeEdge("e5", "pl", "start", "return_for_revision"),
    ];

    const check = validateWorkflowGraph(nodes, edges, SAMPLE_STAFF, {}, [], "subtask_submission");
    expect(check.valid).toBe(true);
    expect(check.warnings.some((w) => w.code === "unstaffed_role")).toBe(false);

    // If Task Lead submits, Nearest Work Lead auto-climbs to Project Lead (no SoD block)
    const simTaskLead = simulateWorkflowRoute(nodes, edges, SAMPLE_STAFF, {
      amount: 0,
      officeId: null,
      requesterRoleKey: "task_lead",
    });
    expect(simTaskLead.sodBlockedNodeIds).toEqual([]);
    expect(simTaskLead.steps.find((s) => s.nodeId === "near")?.escalatedToLabel).toMatch(
      /Project Lead/i,
    );

    // If Project Lead submits, both Nearest Lead and Project Lead climb cleanly to root Office Head (no deadlock)
    const simProjectLead = simulateWorkflowRoute(nodes, edges, SAMPLE_STAFF, {
      amount: 0,
      officeId: null,
      requesterRoleKey: "project_lead",
    });
    expect(simProjectLead.steps.find((s) => s.nodeId === "near")?.escalatedToLabel).toMatch(
      /Office Head/i,
    );
    expect(simProjectLead.steps.find((s) => s.nodeId === "pl")?.escalatedToLabel).toMatch(
      /Office Head/i,
    );
    expect(simProjectLead.sodBlockedNodeIds).toEqual([]);
  });

  it("detects useless blocks, inverted hierarchy, missing Accounting SoD, and answers live Helper Q&A", () => {
    const weirdNodes = [
      makeNode("start", "start", { label: "Subtask Submitted" }),
      makeNode("gw", "condition_gateway", {
        label: "Pointless Peso Check",
        configJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeNode("head1", "role_step", {
        label: "Office Head Review",
        targetRoleKey: "head",
      }),
      makeNode("head2", "role_step", {
        label: "Second Head Check",
        targetRoleKey: "head",
      }),
      makeNode("pl", "role_step", {
        label: "Project Lead Review",
        targetRoleKey: "project_lead",
        approvalPolicy: "all_in_scope",
      }),
      makeNode("done", "terminal_approved", { label: "Completed" }),
    ];
    const weirdEdges = [
      makeEdge("e1", "start", "gw", "approve"),
      makeEdge("e2", "gw", "head1", "conditional", {
        conditionJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeEdge("e3", "gw", "pl", "default"),
      makeEdge("e4", "head1", "head2", "approve"),
      makeEdge("e5", "head2", "pl", "approve"),
      makeEdge("e6", "pl", "done", "approve"),
    ];

    const validation = validateWorkflowGraph(
      weirdNodes,
      weirdEdges,
      SAMPLE_STAFF,
      { head: "Office Head", project_lead: "Project Lead" },
      [],
      "subtask_submission",
    );
    const report = analyzeWorkflowHealth({
      nodes: weirdNodes,
      edges: weirdEdges,
      staff: SAMPLE_STAFF,
      entityType: "subtask_submission",
      roleLabels: { head: "Office Head", project_lead: "Project Lead" },
      validation,
    });

    expect(report.verdict).toBe("issues_found");
    expect(report.findings.some((f) => f.id.startsWith("dup-role-"))).toBe(true);
    expect(report.findings.some((f) => f.id.startsWith("useless-gw-"))).toBe(true);
    expect(report.findings.some((f) => f.id.startsWith("inverted-order-"))).toBe(true);
    expect(validation.errors.some((e) => e.code === "missing_return_path")).toBe(true);
    expect(report.findings.some((f) => f.id.startsWith("quorum-subrole-"))).toBe(true);

    // Helper Q&A reads live publish lock and live Flow Audit findings
    const lockReply = answerWorkflowQuestion("Why can't I publish right now?", {
      blueprintName: "Subtask Output Review",
      entityType: "subtask_submission",
      isDraft: true,
      nodes: weirdNodes,
      edges: weirdEdges,
      validation,
      health: report,
      publishLock: {
        canPublish: false,
        activeProjectCount: 1,
        activeProjects: [{ id: "p1", title: "LEDIPO Q4 Trade Fair", status: "active", orgName: "LEDIPO" }],
        openInstanceCount: 0,
        openInstances: [],
      },
    });
    expect(lockReply.bullets?.some((b) => b.includes("LEDIPO Q4 Trade Fair"))).toBe(true);

    const weirdReply = answerWorkflowQuestion("Is my flow weird or missing anything?", {
      blueprintName: "Subtask Output Review",
      entityType: "subtask_submission",
      isDraft: true,
      nodes: weirdNodes,
      edges: weirdEdges,
      validation,
      health: report,
      publishLock: null,
    });
    expect(weirdReply.title).toMatch(/Flow Audit/i);
    expect(weirdReply.actions?.some((a) => a.kind === "open_audit")).toBe(true);
  });

  it("hard-blocks duplicate Final Approvals, Amount Checks on Task/Subtask reviews, and Rejection on work output flows while protecting the sole Final Approval", () => {
    const start = makeNode("start", "start", { label: "Work Submitted" });
    const rev = makeNode("rev", "role_step", { label: "Lead Review", targetRoleKey: "project_lead" });
    const gw = makeNode("gw", "condition_gateway", {
      label: "Amount ≥ ₱50k",
      configJson: { field: "amount", op: "gte", value: 50000 },
    });
    const ok1 = makeNode("ok1", "terminal_approved", { label: "Completed & Verified" });
    const ok2 = makeNode("ok2", "terminal_approved", { label: "Duplicate Final Approval" });
    const rej = makeNode("rej", "terminal_rejected", { label: "Rejected" });

    const nodes = [start, rev, gw, ok1, ok2, rej];
    const edges = [
      makeEdge("e1", "start", "gw", "approve"),
      makeEdge("e2", "gw", "rev", "conditional", {
        conditionJson: { field: "amount", op: "gte", value: 50000 },
      }),
      makeEdge("e3", "gw", "ok1", "default"),
      makeEdge("e4", "rev", "ok1", "approve"),
      makeEdge("e5", "rev", "ok2", "approve"),
      makeEdge("e6", "rev", "rej", "reject"),
    ];

    const check = validateWorkflowGraph(nodes, edges, SAMPLE_STAFF, {}, [], "task_submission");
    expect(check.valid).toBe(false);
    expect(check.errors.some((e) => e.code === "duplicate_approved")).toBe(true);
    expect(check.errors.some((e) => e.code === "disallowed_amount_check")).toBe(true);
    expect(check.errors.some((e) => e.code === "disallowed_rejection")).toBe(true);

    // Sole Final Approval cannot be deleted by removeNodeWithBridge
    const cleanNodes = [start, rev, ok1];
    const cleanEdges = [makeEdge("c1", "start", "rev", "approve"), makeEdge("c2", "rev", "ok1", "approve")];
    const protectedRes = removeNodeWithBridge(cleanNodes, cleanEdges, "ok1");
    expect(protectedRes.nodes.some((n) => n.id === "ok1")).toBe(true);

    // Simulator hides Request Amount (₱) when allowAmountCheck is false
    const sim = simulateWorkflowRoute(cleanNodes, cleanEdges, SAMPLE_STAFF, {
      amount: 0,
      officeId: null,
    });
    render(
      <WorkflowRouteSimulator
        assignableRoles={[{ key: "head", label: "Head" }]}
        allowAmountCheck={false}
        allowedSubRoles={["nearest_lead", "project_lead", "task_lead"]}
        amountRaw="0"
        onAmountChange={vi.fn()}
        requesterRoleKey=""
        onRequesterRoleChange={vi.fn()}
        simulation={sim}
        onFocusNode={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText(/Request Amount/i)).toBeNull();
  });

  it("blocks publishing when any approval stage lacks Return for Revision, blocks lower-to-upper approval loops/returns, and flags misleading/placeholder stage names", () => {
    const start = makeNode("start", "start", { label: "Work Submitted" });
    const stage1 = makeNode("stage1", "role_step", {
      label: "Office Head Review",
      targetRoleKey: "bagong_role",
      slaHours: 24,
    });
    const stage2 = makeNode("stage2", "role_step", {
      label: "New Approval Stage",
      targetRoleKey: "head",
      slaHours: 24,
    });
    const done = makeNode("done", "terminal_approved", {
      label: "Completed & Verified",
      actionHook: "complete_work_item",
    });

    const nodes = [start, stage1, stage2, done];
    const edgesMissingSecondReturn = [
      makeEdge("e1", "start", "stage1", "approve"),
      makeEdge("e2", "stage1", "start", "return_for_revision"),
      makeEdge("e3", "stage1", "stage2", "approve"),
      makeEdge("e4", "stage2", "done", "approve"),
    ];

    // 1. Stage 2 missing Return for Revision is a RED blocking error (cannot publish)
    const missingCheck = validateWorkflowGraph(
      nodes,
      edgesMissingSecondReturn,
      SAMPLE_STAFF,
      { bagong_role: "Bagong Role", head: "Head" },
      [],
      "task_submission",
    );
    expect(missingCheck.valid).toBe(false);
    expect(missingCheck.errors).toContainEqual(
      expect.objectContaining({
        code: "missing_return_path",
        nodeId: "stage2",
      }),
    );

    // 2. Placeholder "New Approval Stage" and mismatched "Office Head Review" -> Bagong Role are now RED blocking errors
    expect(missingCheck.errors).toContainEqual(
      expect.objectContaining({
        code: "placeholder_stage_name",
        nodeId: "stage2",
      }),
    );
    expect(missingCheck.errors).toContainEqual(
      expect.objectContaining({
        code: "role_label_mismatch",
        nodeId: "stage1",
      }),
    );

    const health = analyzeWorkflowHealth({
      nodes,
      edges: edgesMissingSecondReturn,
      staff: SAMPLE_STAFF,
      entityType: "task_submission",
      roleLabels: { bagong_role: "Bagong Role", head: "Head" },
      validation: missingCheck,
    });
    expect(health.findings).toContainEqual(
      expect.objectContaining({
        id: "role-label-mismatch-stage1",
        quickFix: expect.objectContaining({
          type: "rename_stage",
          nodeId: "stage1",
          nextLabel: "Bagong Role Review",
        }),
      }),
    );
    expect(health.findings).toContainEqual(
      expect.objectContaining({
        id: "placeholder-name-stage2",
        quickFix: expect.objectContaining({
          type: "rename_stage",
          nodeId: "stage2",
          nextLabel: "Head Review",
        }),
      }),
    );

    // 3. Trying to wire stage2 (below) back up to stage1 (above) is blocked with a clear reason + quick fix to Work Submitted
    const backwardDrag = validateWorkflowConnection({
      sourceNodeId: "stage2",
      targetNodeId: "stage1",
      nodes,
      edges: edgesMissingSecondReturn,
      entityType: "task_submission",
    });
    expect(backwardDrag.allowed).toBe(false);
    expect(backwardDrag.reason).toMatch(/Not allowed.*approval loop.*Work Submitted/i);
    expect(backwardDrag.suggestedQuickFix).toMatchObject({
      type: "connect_return_to_start",
      sourceNodeId: "stage2",
      startNodeId: "start",
    });

    // 4. Trying to set Return for Revision from stage2 -> stage1 (another approval stage) is also blocked
    const returnToUpperStage = validateWorkflowConnection({
      sourceNodeId: "stage2",
      targetNodeId: "stage1",
      nodes,
      edges: edgesMissingSecondReturn,
      entityType: "task_submission",
      requestedEdgeType: "return_for_revision",
    });
    expect(returnToUpperStage.allowed).toBe(false);
    expect(returnToUpperStage.reason).toMatch(/cannot return for revision.*Work Submitted/i);

    // 5. Even if an invalid return edge to stage1 exists in draft data, validateWorkflowGraph blocks publishing
    const invalidReturnGraph = validateWorkflowGraph(
      nodes,
      [...edgesMissingSecondReturn, makeEdge("e5", "stage2", "stage1", "return_for_revision")],
      SAMPLE_STAFF,
      { bagong_role: "Bagong Role", head: "Head" },
      [],
      "task_submission",
    );
    expect(invalidReturnGraph.valid).toBe(false);
    expect(invalidReturnGraph.errors).toContainEqual(
      expect.objectContaining({
        code: "invalid_return",
        nodeId: "stage2",
        edgeId: "e5",
      }),
    );

    // 6. Submission -> Final Approval direct bypass is blocked
    const bypassCheck = validateWorkflowConnection({
      sourceNodeId: "start",
      targetNodeId: "done",
      nodes,
      edges: edgesMissingSecondReturn,
      entityType: "task_submission",
    });
    expect(bypassCheck.allowed).toBe(false);
    expect(bypassCheck.reason).toMatch(/cannot skip straight/i);

    // 7. Connecting stage2 -> Work Submitted is allowed as return_for_revision and resolves the blocking error
    const validReturn = validateWorkflowConnection({
      sourceNodeId: "stage2",
      targetNodeId: "start",
      nodes,
      edges: edgesMissingSecondReturn,
      entityType: "task_submission",
    });
    expect(validReturn).toMatchObject({ allowed: true, edgeType: "return_for_revision" });

    const fixedNodes = nodes.map((n) =>
      n.id === "stage1"
        ? {
            ...n,
            label: "Bagong Role Review",
            configJson: { sod_escalation_mode: "auto" },
          }
        : n.id === "stage2"
          ? { ...n, label: "Office Head Review" }
          : n,
    );
    const staffWithBagong: WorkflowStaffMember[] = [
      ...SAMPLE_STAFF,
      {
        id: "u-bagong",
        fullName: "Andres Manili",
        role: "member",
        customRoleKey: "bagong_role",
        effectiveRoleKey: "bagong_role",
        orgId: "org-ledipo",
        isActive: true,
      },
    ];
    const fixedCheck = validateWorkflowGraph(
      fixedNodes,
      [...edgesMissingSecondReturn, makeEdge("e5-ok", "stage2", "start", "return_for_revision")],
      staffWithBagong,
      { bagong_role: "Bagong Role", head: "Office Head" },
      [],
      "task_submission",
    );
    expect(fixedCheck.valid).toBe(true);
    expect(fixedCheck.errors).toEqual([]);
  });

  it("enforces blocking 1-officer SoD errors with explicit Auto/Manual escalation while never forcing Office Head downward", () => {
    const ledipoStaff: WorkflowStaffMember[] = [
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
        id: "u-bagong",
        fullName: "Andres Manili",
        role: "member",
        customRoleKey: "bagong_role",
        effectiveRoleKey: "bagong_role",
        orgId: "org-ledipo",
        isActive: true,
      },
    ];
    const labels = {
      bagong_role: "Bagong Role",
      head: "Office Head",
      accounting_staff: "Accounting Staff",
    };

    const start = makeNode("start", "start", { label: "Work Submitted" });
    const done = makeNode("done", "terminal_approved", {
      label: "Completed & Verified",
      actionHook: "complete_work_item",
    });

    // 1. Office Head alone (1 officer, mode = none) is NEVER blocked
    const headOnly = validateWorkflowGraph(
      [start, makeNode("h", "role_step", { label: "Office Head Review", targetRoleKey: "head" }), done],
      [
        makeEdge("e1", "start", "h", "approve"),
        makeEdge("e2", "h", "done", "approve"),
        makeEdge("e3", "h", "start", "return_for_revision"),
      ],
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(headOnly.valid).toBe(true);
    expect(headOnly.errors).toEqual([]);

    // 2. Non-Head 1-officer role (Bagong Role) with mode = none is a BLOCKING ERROR
    const bagongNone = validateWorkflowGraph(
      [start, makeNode("b", "role_step", { label: "Bagong Role Review", targetRoleKey: "bagong_role" }), done],
      [
        makeEdge("e1", "start", "b", "approve"),
        makeEdge("e2", "b", "done", "approve"),
        makeEdge("e3", "b", "start", "return_for_revision"),
      ],
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(bagongNone.valid).toBe(false);
    expect(bagongNone.errors).toContainEqual(
      expect.objectContaining({ code: "single_approver_sod_risk", nodeId: "b" }),
    );

    // 3. 1-stage task flow with Auto mode WORKS (Project Lead -> Office Head root) with 0 errors!
    const bagong1StageAutoNodes = [
      start,
      makeNode("b", "role_step", {
        label: "Bagong Role Review",
        targetRoleKey: "bagong_role",
        configJson: { sod_escalation_mode: "auto" },
      }),
      done,
    ];
    const bagong1StageEdges = [
      makeEdge("e1", "start", "b", "approve"),
      makeEdge("e2", "b", "done", "approve"),
      makeEdge("e3", "b", "start", "return_for_revision"),
    ];
    const bagong1StageAuto = validateWorkflowGraph(
      bagong1StageAutoNodes,
      bagong1StageEdges,
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(bagong1StageAuto.valid).toBe(true);
    expect(bagong1StageAuto.errors).toEqual([]);

    const oneStageAutoSim = simulateWorkflowRoute(
      bagong1StageAutoNodes,
      bagong1StageEdges,
      ledipoStaff,
      {
        amount: 0,
        officeId: "org-ledipo",
        entityType: "task_submission",
        requesterRoleKey: "bagong_role",
        roleLabels: labels,
      },
    );
    expect(oneStageAutoSim.sodBlockedNodeIds).toEqual([]);
    const oneStageAutoStep = oneStageAutoSim.steps.find((s) => s.nodeId === "b");
    expect(oneStageAutoStep?.escalatedToLabel).toBe("Auto → Project Lead / Head");
    expect(oneStageAutoStep?.assignees.map((a) => a.fullName)).toEqual(["James Adrian Denoy"]);

    // 3b. Office Head is root authority: Auto on Office Head is blocked; Auto without any active Office Head is blocked
    const headAutoBlocked = validateWorkflowGraph(
      [
        start,
        makeNode("h", "role_step", {
          label: "Office Head Review",
          targetRoleKey: "head",
          configJson: { sod_escalation_mode: "auto" },
        }),
        done,
      ],
      [
        makeEdge("e1", "start", "h", "approve"),
        makeEdge("e2", "h", "done", "approve"),
        makeEdge("e3", "h", "start", "return_for_revision"),
      ],
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(headAutoBlocked.valid).toBe(false);
    expect(headAutoBlocked.errors).toContainEqual(
      expect.objectContaining({ code: "invalid_escalation_config", nodeId: "h" }),
    );

    const noHeadStaff = ledipoStaff.filter((p) => p.role !== "head");
    const autoNoHeadFallback = validateWorkflowGraph(
      bagong1StageAutoNodes,
      bagong1StageEdges,
      noHeadStaff,
      labels,
      [],
      "task_submission",
    );
    expect(autoNoHeadFallback.valid).toBe(false);
    expect(autoNoHeadFallback.errors).toContainEqual(
      expect.objectContaining({ code: "invalid_escalation_config", nodeId: "b" }),
    );

    // 4. Manual mode with blank role is a BLOCKING ERROR; with explicit role passes & simulates cleanly
    const bagongManualBlank = validateWorkflowGraph(
      [
        start,
        makeNode("b", "role_step", {
          label: "Bagong Role Review",
          targetRoleKey: "bagong_role",
          configJson: { sod_escalation_mode: "manual" },
        }),
        done,
      ],
      bagong1StageEdges,
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(bagongManualBlank.valid).toBe(false);
    expect(bagongManualBlank.errors).toContainEqual(
      expect.objectContaining({ code: "invalid_escalation_config", nodeId: "b" }),
    );

    const twoStageManualNodes = [
      start,
      makeNode("b", "role_step", {
        label: "Bagong Role Review",
        targetRoleKey: "bagong_role",
        configJson: { sod_escalation_mode: "manual", sod_escalation_role_key: "accounting_staff" },
      }),
      makeNode("h", "role_step", { label: "Office Head Review", targetRoleKey: "head" }),
      done,
    ];
    const twoStageEdges = [
      makeEdge("e1", "start", "b", "approve"),
      makeEdge("e2", "b", "start", "return_for_revision"),
      makeEdge("e3", "b", "h", "approve"),
      makeEdge("e4", "h", "start", "return_for_revision"),
      makeEdge("e5", "h", "done", "approve"),
    ];
    const twoStageManualCheck = validateWorkflowGraph(
      twoStageManualNodes,
      twoStageEdges,
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(twoStageManualCheck.valid).toBe(true);
    expect(twoStageManualCheck.errors).toEqual([]);

    const manualSim = simulateWorkflowRoute(twoStageManualNodes, twoStageEdges, ledipoStaff, {
      amount: 0,
      officeId: "org-ledipo",
      entityType: "task_submission",
      requesterRoleKey: "bagong_role",
      roleLabels: labels,
    });
    expect(manualSim.sodBlockedNodeIds).toEqual([]);
    const manualStage1 = manualSim.steps.find((s) => s.nodeId === "b");
    expect(manualStage1?.escalatedToLabel).toBe("Manual → Accounting Staff");
    expect(manualStage1?.assignees.map((a) => a.fullName)).toEqual(["Kurt Dichosa"]);

    // 5. Auto mode on 2-stage task flow passes & simulates Auto -> Project Lead / Head (root Office Head)
    const twoStageAutoNodes = twoStageManualNodes.map((n) =>
      n.id === "b" ? { ...n, configJson: { sod_escalation_mode: "auto" } } : n,
    );
    const twoStageAutoCheck = validateWorkflowGraph(
      twoStageAutoNodes,
      twoStageEdges,
      ledipoStaff,
      labels,
      [],
      "task_submission",
    );
    expect(twoStageAutoCheck.valid).toBe(true);
    expect(twoStageAutoCheck.errors).toEqual([]);

    const autoSim = simulateWorkflowRoute(twoStageAutoNodes, twoStageEdges, ledipoStaff, {
      amount: 0,
      officeId: "org-ledipo",
      entityType: "task_submission",
      requesterRoleKey: "bagong_role",
      roleLabels: labels,
    });
    expect(autoSim.sodBlockedNodeIds).toEqual([]);
    const autoStage1 = autoSim.steps.find((s) => s.nodeId === "b");
    expect(autoStage1?.escalatedToLabel).toBe("Auto → Project Lead / Head");
    expect(autoStage1?.assignees.map((a) => a.fullName)).toEqual(["James Adrian Denoy"]);

    // 6. Auto mode on non-task 1-stage flow (project_opening) escalates straight to Office Head root
    const openingAuto = validateWorkflowGraph(
      bagong1StageAutoNodes,
      bagong1StageEdges,
      ledipoStaff,
      labels,
      [],
      "project_opening",
    );
    expect(openingAuto.valid).toBe(true);
    const openingSim = simulateWorkflowRoute(
      bagong1StageAutoNodes,
      bagong1StageEdges,
      ledipoStaff,
      {
        amount: 0,
        officeId: "org-ledipo",
        entityType: "project_opening",
        requesterRoleKey: "bagong_role",
        roleLabels: labels,
      },
    );
    expect(openingSim.sodBlockedNodeIds).toEqual([]);
    expect(openingSim.steps.find((s) => s.nodeId === "b")?.escalatedToLabel).toBe(
      "Auto → Office Head",
    );
  });
});
