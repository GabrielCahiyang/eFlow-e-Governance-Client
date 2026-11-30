import {
  getWorkflowEntityCapabilities,
  type GraphValidationResult,
  type WorkflowEdgeRecord,
  type WorkflowNodeRecord,
  type WorkflowPublishLockStatus,
} from "../types";
import type { WorkflowHealthReport } from "./workflowFlowAdvisor";

export type HelperDemoSceneId = "add_drag" | "connect_branch" | "subroles" | "simulate_publish";

export type HelperReplyAction =
  | { kind: "watch_demo"; scene: HelperDemoSceneId; label: string }
  | { kind: "open_audit"; label: string }
  | { kind: "focus_node"; nodeId: string; label: string }
  | { kind: "open_simulator"; label: string }
  | { kind: "create_draft"; label: string };

export interface WorkflowHelperReply {
  title: string;
  body: string;
  bullets?: string[];
  actions?: HelperReplyAction[];
}

export interface WorkflowHelperContext {
  blueprintName: string;
  entityType: string;
  isDraft: boolean;
  nodes: readonly WorkflowNodeRecord[];
  edges: readonly WorkflowEdgeRecord[];
  validation: GraphValidationResult;
  health: WorkflowHealthReport;
  publishLock: WorkflowPublishLockStatus | null;
}

export const HELPER_QUICK_QUESTIONS: readonly string[] = [
  "Is my flow weird or missing anything?",
  "Why can't I publish right now?",
  "How do I add, drag, and connect stages?",
  "How do Subtask Lead, Task Lead & Project Lead work?",
  "How does Amount Check branching work?",
  "What if there are multiple Accounting Staff?",
];

/**
 * Deterministic, live context-aware Q&A engine for the LEDIPO Approval Flows Studio.
 * Reads live graph errors, Flow Advisor findings, and active-project publish locks.
 */
export function answerWorkflowQuestion(
  rawQuestion: string,
  ctx: WorkflowHelperContext,
): WorkflowHelperReply {
  const q = rawQuestion.trim().toLowerCase();

  // 1. Live Flow Critique / Weird / Useless / Optimize
  if (
    /(weird|useless|wrong|audit|check|review|optim|improv|better|clean|bad|fix|issue|error|problem|health)/.test(
      q,
    )
  ) {
    const errList = ctx.validation.errors.map((e) => `Error: ${e.message}`);
    const tipList = ctx.health.findings.map((f) => `${f.title} — ${f.detail}`);
    const combined = [...errList, ...tipList].slice(0, 5);
    const firstNodeId = ctx.validation.errors[0]?.nodeId || ctx.health.findings[0]?.nodeId;

    if (combined.length === 0) {
      return {
        title: `"${ctx.blueprintName}" looks clean (${ctx.health.score}/100)`,
        body: "No useless blocks, weird hierarchy order, or blocking structural issues were found in this flow.",
        bullets: [
          `${ctx.nodes.filter((n) => n.nodeType === "role_step").length} approval stages configured cleanly for LEDIPO.`,
          "You can run Simulate Route to double-check who gets notified under different roles or amounts.",
        ],
        actions: [
          { kind: "open_simulator", label: "Open Simulate Route" },
          { kind: "watch_demo", scene: "simulate_publish", label: "Watch test & publish demo" },
        ],
      };
    }

    const actions: HelperReplyAction[] = [
      { kind: "open_audit", label: `Open Audit & Optimize (${ctx.health.findings.length})` },
    ];
    if (firstNodeId) {
      actions.push({ kind: "focus_node", nodeId: firstNodeId, label: "Focus first issue" });
    }
    return {
      title: `Flow Audit for "${ctx.blueprintName}" (${ctx.health.score}/100)`,
      body: `Found ${ctx.validation.errors.length} blocking ${
        ctx.validation.errors.length === 1 ? "error" : "errors"
      } and ${ctx.health.findings.length} optimization ${
        ctx.health.findings.length === 1 ? "tip" : "tips"
      }:`,
      bullets: combined,
      actions,
    };
  }

  // 2. Publish Lock / Active Projects / Draft Mode
  if (/(publish|lock|active project|v2|draft|save|live|version)/.test(q)) {
    if (!ctx.isDraft) {
      return {
        title: "You're viewing a Published (read-only) version",
        body: `Published versions of "${ctx.blueprintName}" are locked so running LEDIPO records keep an immutable audit trail.`,
        bullets: [
          'Click "Create Draft" (or "Open Draft") in the top bar to start editing v2.',
          "You can edit and save drafts anytime — even while active projects are running.",
        ],
        actions: [{ kind: "create_draft", label: "Create / Open Draft" }],
      };
    }

    const reasons: string[] = [];
    if (!ctx.validation.valid) {
      reasons.push(
        `Fix ${ctx.validation.errors.length} blocking validation ${
          ctx.validation.errors.length === 1 ? "issue" : "issues"
        } first (top issue: ${ctx.validation.errors[0]?.message}).`,
      );
    }
    if (ctx.publishLock && !ctx.publishLock.canPublish) {
      if (ctx.publishLock.activeProjectCount > 0) {
        const names = ctx.publishLock.activeProjects
          .slice(0, 3)
          .map((p) => `"${p.title}"`)
          .join(", ");
        reasons.push(
          `${ctx.publishLock.activeProjectCount} active ${
            ctx.publishLock.activeProjectCount === 1 ? "project is" : "projects are"
          } still open (${names}). Complete or archive all active projects before publishing a new version.`,
        );
      }
      if (ctx.publishLock.openInstanceCount > 0) {
        reasons.push(
          `${ctx.publishLock.openInstanceCount} in-progress approval ${
            ctx.publishLock.openInstanceCount === 1 ? "request" : "requests"
          } must finish first.`,
        );
      }
    }

    if (reasons.length === 0) {
      return {
        title: "Ready to Publish!",
        body: `"${ctx.blueprintName}" passed all validation checks and has zero blocking active projects right now.`,
        bullets: [
          'Click "Save Draft" if you have unsaved changes, then click "Publish" to make this version live for LEDIPO.',
        ],
        actions: [{ kind: "watch_demo", scene: "simulate_publish", label: "Watch Publish demo" }],
      };
    }

    const actions: HelperReplyAction[] = [
      { kind: "watch_demo", scene: "simulate_publish", label: "Watch Publish Lock demo" },
    ];
    if (ctx.validation.errors[0]?.nodeId) {
      actions.unshift({
        kind: "focus_node",
        nodeId: ctx.validation.errors[0].nodeId,
        label: "Focus blocking error",
      });
    }
    return {
      title: "Why Publish is currently blocked",
      body: "You can keep editing and saving this draft safely, but publishing is guarded until these clear:",
      bullets: reasons,
      actions,
    };
  }

  // 3. Sub-roles (Project Lead, Task Lead, Subtask Lead, Nearest Work Lead)
  if (/(subtask|task lead|project lead|nearest|subrole|sub-role|lead|hierarchy|climb)/.test(q)) {
    return {
      title: "LEDIPO Project & Work Sub-Roles",
      body: "Approval stages can target dynamic work leads (resolved automatically per project, task, or subtask) or LEDIPO office roles.",
      bullets: [
        "Nearest Work Lead (Recommended for Subtasks): Automatically climbs Parent Subtask Lead → Task Lead → Project Lead → Office Head, skipping whoever submitted the work.",
        "Subtask Lead: Routes specifically to the subtask's assigned lead (or parent subtask lead).",
        "Task Lead: Routes specifically to the task's assigned Task Lead.",
        "Project Lead: Routes specifically to the project's assigned Project Lead.",
      ],
      actions: [
        { kind: "watch_demo", scene: "subroles", label: "Watch Sub-Role chain demo" },
        { kind: "open_simulator", label: "Test SoD in Simulator" },
      ],
    };
  }

  // 4. Rejection / Final Approval meaning & rules
  if (/(reject|declin|final approval|two final|endpoint|terminal|outcome)/.test(q)) {
    const caps = getWorkflowEntityCapabilities(ctx.entityType);
    return {
      title: `Outcomes on "${ctx.blueprintName}"`,
      body: "Every LEDIPO approval flow keeps strictly ONE Submission start and ONE Final Approval endpoint so requests never split into conflicting end states.",
      bullets: [
        caps.allowRejection
          ? `Rejection (optional, max 1): ${caps.rejectionDescription}`
          : 'No Rejection block here: Work reviews and closeouts use "Send back for revision" so staff can fix and resubmit outputs instead of permanently killing work.',
        caps.allowAmountCheck
          ? "Amount Check is enabled because this is a financial request flow."
          : "Amount Check is hidden here because this flow does not carry a ₱ request amount.",
      ],
      actions: [{ kind: "open_audit", label: "Run Flow Audit" }],
    };
  }

  // 5. Amount Check / Conditional Branching
  if (/(amount|50|peso|₱|branch|condition|gateway|threshold|split|otherwise)/.test(q)) {
    return {
      title: "How Amount Check Branching Works",
      body: "Use an Amount Check block on financial flows (like Cash Advance) to route higher amounts through extra sign-offs.",
      bullets: [
        'Click the inline "+" button on any arrow (or drag "Amount Check" from + Add Stage).',
        "Set the peso threshold (e.g., ₱50,000.00 or more) in the right Inspector.",
        'Connect BOTH outgoing paths: "Matches rule" (high amount → Office Head) and "Otherwise" (smaller amount → Accounting Staff).',
      ],
      actions: [
        { kind: "watch_demo", scene: "connect_branch", label: "Watch Amount Check demo" },
        { kind: "open_simulator", label: "Test amounts in Simulator" },
      ],
    };
  }

  // 5. Multiple Officers / Quorum / Separation of Duties
  if (/(multiple|two|quorum|all required|any 1|accounting|sod|self|same person|who approves)/.test(q)) {
    return {
      title: "Multiple Officers & Separation of Duties (SoD)",
      body: "When LEDIPO has multiple staff in an office role (e.g., 2+ Accounting Staff), Approval Policy controls how many must sign off:",
      bullets: [
        "Any 1 Approver: First independent officer who approves moves the request forward (best for speed).",
        "All Required: Every active independent officer in that role must approve before advancing (unanimous sign-off).",
        "Separation of Duties: EflowWeb automatically blocks anyone from approving their own submission — and Admin accounts can never approve operational requests.",
      ],
      actions: [
        { kind: "open_simulator", label: "Test SoD in Simulator" },
        { kind: "open_audit", label: "Check flow health" },
      ],
    };
  }

  // 6. Dragging, Adding, Connecting, Send Back
  if (/(drag|move|pan|add|stage|block|connect|link|arrow|line|wire|send back|return|delete)/.test(q)) {
    return {
      title: "Adding, Moving & Connecting Blocks",
      body: ctx.isDraft
        ? "In Draft mode, dragging blocks and panning the canvas both work at the same time — no tool switching needed:"
        : "First switch to Draft mode to edit blocks — then everything works with direct drag-and-drop:",
      bullets: [
        "Move a block: Drag any stage card directly. Pan canvas: Drag any empty dotted space.",
        'Add a block: Open "+ Add Stage" and either drag a block straight onto the canvas OR click it to auto-connect.',
        "Connect two blocks: Drag from the bottom dot of one block to the top dot of another (or pick Next Stage in the right Inspector).",
        'Send back for revision: Select an approval block and set "Return for Revision" in the Inspector — it routes cleanly along the outer margin.',
      ],
      actions: [
        { kind: "watch_demo", scene: "add_drag", label: "Watch Add & Drag demo" },
        { kind: "watch_demo", scene: "connect_branch", label: "Watch Connect demo" },
      ],
    };
  }

  // Default helpful summary grounded in live state
  return {
    title: `Quick Guide for "${ctx.blueprintName}"`,
    body: `This flow is currently ${ctx.isDraft ? "in Draft mode (editable)" : "Published (read-only)"} with ${ctx.nodes.length} stages and a health score of ${ctx.health.score}/100.`,
    bullets: [
      'Open "Audit & Optimize" to see if any blocks are useless, redundant, or out of order.',
      'Open "Watch How It Works" to see an animated mouse demonstrate adding, dragging, connecting, and simulating flows.',
      'Try asking: "Is my flow weird?", "Why can\'t I publish?", or "How does Nearest Work Lead work?"',
    ],
    actions: [
      { kind: "open_audit", label: `Audit & Optimize (${ctx.health.findings.length})` },
      { kind: "watch_demo", scene: "add_drag", label: "Watch animated demo" },
    ],
  };
}
