import { formatPeso } from "../../../shared/currency";
import {
  getWorkflowEntityCapabilities,
  isMonetaryWorkflowEntityType,
  type GraphValidationResult,
  type WorkflowBudgetMonetaryLockStatus,
  type WorkflowEdgeRecord,
  type WorkflowNodeRecord,
  type WorkflowPublishLockStatus,
} from "../types";
import type { WorkflowHealthReport } from "./workflowFlowAdvisor";

export type HelperDemoSceneId =
  | "blocks"
  | "add_drag"
  | "connect_branch"
  | "subroles"
  | "simulate_publish";

export type HelperReplyAction =
  | { kind: "watch_demo"; scene: HelperDemoSceneId; label: string }
  | { kind: "open_audit"; label: string }
  | { kind: "focus_node"; nodeId: string; label: string }
  | { kind: "open_simulator"; label: string }
  | { kind: "create_draft"; label: string }
  | { kind: "open_ai_builder"; label: string };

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
  monetaryLock?: WorkflowBudgetMonetaryLockStatus | null;
}

export const HELPER_QUICK_QUESTIONS: readonly string[] = [
  "Is my flow weird or missing anything?",
  "How does Office Budget lock ₱ thresholds?",
  "Why can't I publish right now?",
  "What does each block and arrow mean?",
  "How do I use AI Builder safely?",
  "How do Subtask, Task & Project Leads work?",
  "How do Restore Default & Archived versions work?",
];

/**
 * Deterministic, live context-aware Q&A engine for the LEDIPO Approval Flows Studio.
 * Reads live graph errors, Flow Advisor findings, entity capabilities, and publish locks.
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
        body: "No useless blocks, inverted role order, or blocking structural errors were found in this flow.",
        bullets: [
          `${ctx.nodes.filter((n) => n.nodeType === "role_step").length} approval stage(s) configured cleanly for LEDIPO.`,
          "Run Simulate Route to verify exact approvers under different peso amounts or submitting roles.",
        ],
        actions: [
          { kind: "open_simulator", label: "Open Simulate Route" },
          { kind: "watch_demo", scene: "simulate_publish", label: "View Test & Publish guide" },
        ],
      };
    }

    const actions: HelperReplyAction[] = [
      { kind: "open_audit", label: `Open Audit (${ctx.validation.errors.length + ctx.health.findings.length})` },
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

  // 1B. Rule 6: Office Budget Monetary Lock & Bi-Directional Sync + Corrected Defaults
  if (/(rule\s*6|office budget|fiscal|monetary|budget lock|sync|petty cash cap|revolving|default flow)/.test(q)) {
    const ml = ctx.monetaryLock;
    const isMon = isMonetaryWorkflowEntityType(ctx.entityType);
    const fy = ml?.fiscalYear ?? new Date().getFullYear();
    const cap = ml?.officePettyCashCap && ml.officePettyCashCap > 0 ? ml.officePettyCashCap : 30000;
    const lockedNames = ml?.lockedBudgets?.map((b) => b.orgName).filter(Boolean).join(", ");
    return {
      title:
        isMon && ml?.locked
          ? `Rule 6 Active: FY ${fy} Office Budget Monetary Lock`
          : "Rule 6: Office Budget Lock & Bi-Directional Threshold Sync",
      body:
        isMon && ml?.locked
          ? `The FY ${fy} Office Budget${lockedNames ? ` (${lockedNames})` : ""} is currently locked, so ₱ amount thresholds on monetary flows are read-only while roles, stages, and SLAs stay editable.`
          : "Office Budget is the single source of truth for fiscal limits and syncs bi-directionally with Approval Flows while unlocked:",
      bullets: [
        "When Office Budget is LOCKED: All ₱ thresholds and Amount Checks on Task Cash Request, Office Petty Cash, and Project Funding are frozen (both in the canvas and in AI Builder Gate 13). You can still edit approver roles, stage order, and SLAs.",
        "When Office Budget is UNLOCKED (Draft): Publishing updated ₱ thresholds here reflects automatically in the unlocked Office Budget, and saving thresholds in Office Budget syncs back to Approval Flows.",
        `Office Petty Cash Cap: Defaults to 1-stage Office Head Approval → Accounting physical cash release; any Amount Check threshold must stay within the live Office Budget revolving fund cap (${formatPeso(cap)}).`,
        "Task Cash Request & Subtask Review Defaults: Task Cash Request routes directly to Accounting Verification (Accounting Staff) by default; Subtask Output Review defaults to Nearest Work Lead (Parent Subtask Lead / Task Leader).",
      ],
      actions: [
        { kind: "watch_demo", scene: "connect_branch", label: "View Amount Split & Rule 6 guide" },
        { kind: "open_ai_builder", label: "Open AI Builder" },
      ],
    };
  }

  // 2. AI Flow Builder usage & safety rules
  if (/(ai builder|build with ai|generate|prompt|worker|gemini|ai\b)/.test(q)) {
    return {
      title: "How AI Builder Works Safely",
      body: `Click "AI Builder" in the top bar to describe a brand-new flow or edit stages on "${ctx.blueprintName}" in plain English or Taglish.`,
      bullets: [
        "Real Roles Only: If you mention a role that doesn't exist in eFlow (like \"worker\" or \"mayor\") or ask for Admin, AI Builder refuses to proceed and lists the valid roles with live active staff counts.",
        "13-Gate Verification (incl. Rule 6 Monetary Lock): Every generated flow must pass 0 blocking errors, financial SoD rules, live Office Petty Cash cap checks, Gate 13 locked-budget threshold protection, and automated route proofs before preview.",
        "Preview-First & Undoable: Nothing is saved or published automatically. Click \"Apply to Draft Canvas\" to inspect it live, and press Ctrl+Z anytime to undo.",
      ],
      actions: [
        { kind: "open_ai_builder", label: "Open AI Builder" },
        { kind: "watch_demo", scene: "simulate_publish", label: "View Test, AI & Publish guide" },
      ],
    };
  }

  // 3. Restore Default & Restore Archived Versions
  if (/(restore|default|original|reset|archive|archived|history|rollback|revert)/.test(q)) {
    return {
      title: "Restoring Default Flows & Archived Versions",
      body: "You can safely roll back to eFlow's built-in LEDIPO blueprint or restore any archived version without breaking live records:",
      bullets: [
        'Restore System Default: Open "Flow Actions" in the top toolbar and choose "Restore Default Flow" to load the original LEDIPO blueprint into an editable Draft.',
        'Restore Archived Version: Select an archived version (e.g. v1 · Archived) from the version dropdown, then open "Flow Actions" → "Restore to Draft" to clone it into a new Draft.',
        "Active-project safety still applies: restored flows start as Drafts so you can review and simulate them before publishing.",
      ],
      actions: [{ kind: "watch_demo", scene: "simulate_publish", label: "View Test & Publish guide" }],
    };
  }

  // 4. Block Anatomy & Arrow Colors Legend
  if (/(block|card|color|colour|arrow|wire|dashed|solid|legend|anatomy|mean|icon|pill|sla)/.test(q)) {
    const caps = getWorkflowEntityCapabilities(ctx.entityType);
    return {
      title: `Blocks & Arrows on "${ctx.blueprintName}"`,
      body: "Every block's left accent color and arrow style tells you its exact runtime behavior at a glance:",
      bullets: [
        "Blue (Submission): Entry point where a LEDIPO request or work output enters the flow (always 1).",
        "Navy (Approval): Operational role or dynamic work lead stage showing assigned role, active eligible staff count, and optional Target SLA.",
        caps.allowAmountCheck
          ? "Amber (Amount Check): Splits financial requests by a centavo-exact ₱ threshold into a matching path and an Otherwise fallback."
          : "Amount Check is disabled on this flow because it has no ₱ request amount.",
        "Green (Final Approval): Completes the request and runs the connected automatic system action hook (always 1).",
        caps.allowRejection
          ? `Red (Rejection, optional): ${caps.rejectionSummary}.`
          : 'Dashed Amber Arrow ("Send back"): Loops along the outer margin back to Submission so staff can revise and resubmit instead of permanently rejecting.',
      ],
      actions: [{ kind: "watch_demo", scene: "blocks", label: "Open visual Block Guide" }],
    };
  }

  // 5. Publish Lock / Active Projects / Draft Mode
  if (/(publish|lock|active project|v2|draft|save|live|version)/.test(q)) {
    if (!ctx.isDraft) {
      return {
        title: "You're viewing a read-only version",
        body: `Published and Archived versions of "${ctx.blueprintName}" are locked so running LEDIPO records keep an immutable audit trail.`,
        bullets: [
          'Click "Create Draft" (or "Open Draft") in the top bar to start editing a new version.',
          "You can edit, simulate, and save Drafts anytime — even while active projects are running.",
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
          'Click "Save Draft" if you have unsaved edits, then click "Publish" to make this version live for LEDIPO.',
        ],
        actions: [{ kind: "watch_demo", scene: "simulate_publish", label: "View Test & Publish guide" }],
      };
    }

    const actions: HelperReplyAction[] = [
      { kind: "watch_demo", scene: "simulate_publish", label: "View Publish Lock guide" },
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
      body: "You can keep editing and saving this draft safely, but publishing waits until these clear:",
      bullets: reasons,
      actions,
    };
  }

  // 6. Sub-roles (Project Lead, Task Lead, Subtask Lead, Nearest Work Lead)
  if (/(subtask|task lead|project lead|nearest|subrole|sub-role|lead|hierarchy|climb)/.test(q)) {
    return {
      title: "LEDIPO Project & Work Sub-Roles",
      body: "Approval stages can target dynamic work leads (resolved per project, task, or subtask) or LEDIPO office roles:",
      bullets: [
        "Nearest Work Lead (Recommended for Subtasks): Auto-climbs Subtask Lead → Task Lead → Project Lead → Office Head, skipping whoever submitted the work.",
        "Subtask Lead: Routes specifically to the subtask's assigned lead (or parent subtask lead).",
        "Task Lead: Routes specifically to the parent task's assigned Task Lead.",
        "Project Lead: Routes specifically to the project's assigned Project Lead.",
      ],
      actions: [
        { kind: "watch_demo", scene: "subroles", label: "View Sub-Role auto-climb guide" },
        { kind: "open_simulator", label: "Test SoD in Simulator" },
      ],
    };
  }

  // 7. Rejection / Final Approval meaning & rules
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
      actions: [{ kind: "watch_demo", scene: "blocks", label: "View Block Guide" }],
    };
  }

  // 8. Amount Check / Conditional Branching
  if (/(amount|50|peso|₱|branch|condition|gateway|threshold|split|otherwise)/.test(q)) {
    const caps = getWorkflowEntityCapabilities(ctx.entityType);
    const ml = ctx.monetaryLock;
    const isMonLocked = Boolean(isMonetaryWorkflowEntityType(ctx.entityType) && ml?.locked);
    const cap = ml?.officePettyCashCap && ml.officePettyCashCap > 0 ? ml.officePettyCashCap : 30000;
    const sampleThreshold =
      ctx.entityType === "office_petty_cash"
        ? Math.min(ml?.perReceiptLimit || 5000, cap)
        : ml?.perReceiptLimit || 10000;
    return {
      title: isMonLocked
        ? `Amount Check Thresholds Locked (FY ${ml?.fiscalYear ?? new Date().getFullYear()})`
        : "How Amount Check Branching Works",
      body: isMonLocked
        ? `Your FY ${ml?.fiscalYear ?? new Date().getFullYear()} Office Budget is locked, so ₱ amount thresholds on "${ctx.blueprintName}" are currently read-only (Rule 6). You can still edit approver roles, stage order, and SLAs.`
        : caps.allowAmountCheck
          ? "Use an Amount Check block on financial flows to route higher peso amounts through extra sign-offs:"
          : `Note: "${ctx.blueprintName}" is a non-financial flow, so Amount Check is disabled here. On financial flows (Task Cash Request, Office Petty Cash, Project Funding), it works like this:`,
      bullets: [
        'Click the inline "+" button on any arrow (or drag "Amount Check" from + Add Stage) while Office Budget is unlocked.',
        `Choose any of the 4 centavo-exact operators (≥, >, ≤, <) and a positive ₱ threshold (e.g., ${formatPeso(sampleThreshold)}). On Office Petty Cash, thresholds cannot exceed the live Office Budget revolving cap (${formatPeso(cap)}).`,
        "Rule 6 Sync: Unlocked Office Budgets sync ₱ thresholds bi-directionally with Approval Flows; locking the Office Budget freezes ₱ thresholds across Studio & AI Builder.",
      ],
      actions: [
        { kind: "watch_demo", scene: "connect_branch", label: "View Amount Split guide" },
        { kind: "open_simulator", label: "Test amounts in Simulator" },
      ],
    };
  }

  // 9. Multiple Officers / Quorum / Separation of Duties
  if (/(multiple|two|quorum|all required|any 1|accounting|sod|self|same person|who approves)/.test(q)) {
    return {
      title: "Multiple Officers & Separation of Duties (SoD)",
      body: "When LEDIPO has multiple active staff in a role (e.g., 2+ Accounting Staff), Approval Policy controls how many must sign off:",
      bullets: [
        "Any 1 Approver: The first independent officer who approves advances the request (best for speed).",
        "All Required: Every active independent officer in that role must approve before advancing (unanimous sign-off).",
        "Separation of Duties: eFlow automatically blocks anyone from approving their own submission — and Admin accounts can never approve operational requests.",
      ],
      actions: [
        { kind: "open_simulator", label: "Test SoD in Simulator" },
        { kind: "open_audit", label: "Check flow health" },
      ],
    };
  }

  // 10. Dragging, Adding, Connecting, Send Back
  if (/(drag|move|pan|add|stage|connect|link|line|send back|return|delete)/.test(q)) {
    return {
      title: "Adding, Moving & Connecting Blocks",
      body: ctx.isDraft
        ? "In Draft mode, dragging blocks and panning the canvas both work smoothly without switching tools:"
        : "Switch to Draft mode first to edit blocks — then everything works with direct drag-and-drop:",
      bullets: [
        "Move a block: Drag any stage card directly. Pan canvas: Drag any empty dotted space.",
        'Add a block: Open "+ Add Stage" at the bottom dock and either drag a stage onto the canvas OR click it to auto-connect.',
        "Connect two blocks: Drag from the bottom dot of one block to the top dot of another (or pick Next Stage in the Inspector).",
        'Send back for revision: Select an Approval stage and set "Return for Revision" in the Inspector — it routes neatly along the outer margin.',
      ],
      actions: [
        { kind: "watch_demo", scene: "add_drag", label: "View Add & Connect guide" },
        { kind: "watch_demo", scene: "blocks", label: "View Block Guide" },
      ],
    };
  }

  // Default helpful summary grounded in live state
  return {
    title: `Quick Guide for "${ctx.blueprintName}"`,
    body: `This flow is currently ${ctx.isDraft ? "in Draft mode (editable)" : "read-only"} with ${ctx.nodes.length} stages and a health score of ${ctx.health.score}/100.`,
    bullets: [
      'Open "Audit" to inspect live blocking errors, useless blocks, hierarchy order, and 1-click optimizations.',
      'Open "Guides" for authentic block references and interactive visual walkthroughs matching the canvas.',
      'Use "AI Builder" in the top toolbar to generate or edit verified flows using plain English or Taglish.',
    ],
    actions: [
      { kind: "open_audit", label: `Open Audit (${ctx.validation.errors.length + ctx.health.findings.length})` },
      { kind: "watch_demo", scene: "blocks", label: "View Block Guide" },
      { kind: "open_ai_builder", label: "Open AI Builder" },
    ],
  };
}
