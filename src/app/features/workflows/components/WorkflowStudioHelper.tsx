import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowDown,
  BookOpen,
  CheckCircle2,
  Clock3,
  CornerUpLeft,
  GitBranch,
  HelpCircle,
  Lightbulb,
  Lock,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Users,
  Wand2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { BoundedTextInput } from "../../../components/ui/BoundedInput";
import { Button } from "../../../components/ui/button";
import {
  getWorkflowEntityCapabilities,
  type WorkflowNodeType,
} from "../types";
import type {
  WorkflowAdvisorFinding,
  WorkflowAdvisorQuickFix,
} from "../engine/workflowFlowAdvisor";
import {
  HELPER_QUICK_QUESTIONS,
  answerWorkflowQuestion,
  type HelperDemoSceneId,
  type HelperReplyAction,
  type WorkflowHelperContext,
  type WorkflowHelperReply,
} from "../engine/workflowHelperBrain";

export type HelperTabId = "audit" | "watch" | "ask";

export interface WorkflowStudioHelperProps {
  open: boolean;
  initialTab?: HelperTabId;
  context: WorkflowHelperContext;
  onClose: () => void;
  onFocusNode: (nodeId: string) => void;
  onApplyQuickFix: (fix: WorkflowAdvisorQuickFix) => void;
  onOpenSimulator: () => void;
  onCreateOrOpenDraft: () => void;
  onOpenAiBuilder?: () => void;
}

interface ChatEntry {
  id: string;
  question: string;
  reply: WorkflowHelperReply;
}

const GUIDE_SCENES: ReadonlyArray<{
  id: HelperDemoSceneId;
  shortLabel: string;
  title: string;
  subtitle: string;
  animated: boolean;
  steps?: readonly string[];
}> = [
  {
    id: "blocks",
    shortLabel: "Blocks",
    title: "Block & Arrow Reference",
    subtitle: "Exact visual key matching every card and arrow on your canvas.",
    animated: false,
  },
  {
    id: "add_drag",
    shortLabel: "Add & Wire",
    title: "Add, Drag & Connect Stages",
    subtitle: "Direct canvas editing in Draft mode — no tool switching needed.",
    animated: true,
    steps: [
      'Click "+ Add Stage" on the bottom dock to open the stage tray.',
      'Drag "Approval Stage" directly onto the canvas (or click to auto-place).',
      "Drag from the bottom handle dot to connect — the transition pill snaps in.",
      "Click the block to set its LEDIPO Role, Target SLA, and Send-back path.",
    ],
  },
  {
    id: "connect_branch",
    shortLabel: "Amount Split",
    title: "₱ Amount Check & Rule 6 Budget Sync",
    subtitle: "Centavo-exact operators (≥, >, ≤, <) synced with Office Budget.",
    animated: true,
    steps: [
      'Task Cash Request defaults straight to Accounting Verification; add an Amount Check when you need tiered sign-offs.',
      "Pick any operator (≥, >, ≤, <) and a positive ₱ threshold (Office Petty Cash is capped by Office Budget's revolving fund).",
      'Connect BOTH paths to distinct stages: matching rule (e.g. "≥ ₱10,000.00") and "Otherwise".',
      "Rule 6: Unlocked Office Budgets sync ₱ thresholds bi-directionally; locked Office Budgets freeze ₱ rules while roles & SLAs remain editable.",
    ],
  },
  {
    id: "subroles",
    shortLabel: "Sub-Roles",
    title: "Dynamic Lead Auto-Climb & SoD",
    subtitle: "Nearest Work Lead (Parent Subtask Lead / Task Leader) prevents self-approval.",
    animated: true,
    steps: [
      "Contributor submits subtask → Nearest Work Lead assigns Parent Subtask Lead / Task Leader.",
      "Subtask Lead submits → skipped (SoD) and auto-climbs to Task Lead.",
      "Task Lead submits → skipped (SoD) and auto-climbs to Project Lead.",
      "Project Lead submits → climbs straight to Office Head (zero deadlock).",
    ],
  },
  {
    id: "simulate_publish",
    shortLabel: "AI & Publish",
    title: "AI Builder (13 Gates), Simulate & Locks",
    subtitle: "Verify every path safely before making a new version live.",
    animated: true,
    steps: [
      'Use "AI Builder" to draft or modify flows — 13-gate verification includes Rule 6 Office Budget Monetary Lock.',
      'Click "Simulate Route" with a test peso amount (e.g. ₱15,000.00) to trace green approval paths.',
      'Use "Flow Actions" anytime to Restore System Default (Task Cash → Accounting; Office Petty Cash → Head) or Restore Archived versions.',
      "Drafts save freely anytime; Publish unlocks once active LEDIPO projects finish (and syncs unlocked budget thresholds).",
    ],
  },
];

interface MiniFlowBlockProps {
  kind: WorkflowNodeType;
  title: string;
  rolePill?: string;
  secondaryPill?: string;
  secondaryIcon?: "sparkles" | "users";
  slaLabel?: string;
  thresholdLabel?: string;
  hookLabel?: string;
  subtitle?: string;
  selected?: boolean;
  simHit?: boolean;
  simOrder?: number;
  skipped?: boolean;
  dim?: boolean;
  dragging?: boolean;
  showTopHandle?: boolean;
  showBottomHandle?: boolean;
  compact?: boolean;
  statusTag?: string;
}

/**
 * Authentic miniature replica of the real `WorkflowStepNode` canvas block
 * so every Helper guide matches the live Approval Flow canvas 1:1.
 */
function MiniFlowBlock({
  kind,
  title,
  rolePill,
  secondaryPill,
  secondaryIcon,
  slaLabel,
  thresholdLabel,
  hookLabel,
  subtitle,
  selected = false,
  simHit = false,
  simOrder,
  skipped = false,
  dim = false,
  dragging = false,
  showTopHandle = false,
  showBottomHandle = false,
  compact = false,
  statusTag,
}: MiniFlowBlockProps) {
  const meta =
    kind === "start"
      ? { label: "SUBMISSION", Icon: Play, tone: "eflow-wf-mnode--start" }
      : kind === "condition_gateway"
        ? { label: "AMOUNT CHECK", Icon: GitBranch, tone: "eflow-wf-mnode--condition" }
        : kind === "terminal_approved"
          ? { label: "FINAL APPROVAL", Icon: CheckCircle2, tone: "eflow-wf-mnode--approved" }
          : kind === "terminal_rejected"
            ? { label: "REJECTION", Icon: XCircle, tone: "eflow-wf-mnode--rejected" }
            : { label: "APPROVAL", Icon: UserCheck, tone: "eflow-wf-mnode--role" };

  const Icon = meta.Icon;

  const cls = [
    "eflow-wf-mnode",
    meta.tone,
    compact ? "eflow-wf-mnode--compact" : "",
    selected ? "is-selected" : "",
    simHit ? "is-sim-hit" : "",
    skipped ? "is-skipped" : "",
    dim ? "is-dim" : "",
    dragging ? "is-dragging" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={cls}>
      {showTopHandle && <span className="eflow-wf-mnode__handle eflow-wf-mnode__handle--top" />}
      <div className="eflow-wf-mnode__head">
        <span className="eflow-wf-mnode__kind">
          {typeof simOrder === "number" && (
            <span className="eflow-wf-mnode__simnum tabular-nums">{simOrder}</span>
          )}
          <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{meta.label}</span>
        </span>
        {slaLabel && (
          <span className="eflow-wf-mpill eflow-wf-mpill--info tabular-nums">
            <Clock3 className="h-2.5 w-2.5" aria-hidden="true" />
            {slaLabel}
          </span>
        )}
        {statusTag && (
          <span
            className={`eflow-wf-mpill ${
              simHit
                ? "eflow-wf-mpill--positive"
                : skipped
                  ? "eflow-wf-mpill--neutral"
                  : "eflow-wf-mpill--info"
            }`}
          >
            {statusTag}
          </span>
        )}
      </div>

      <div className="eflow-wf-mnode__title">{title}</div>

      <div className="eflow-wf-mnode__meta">
        {kind === "start" && (
          <span className="text-[10px] text-[var(--eflow-text-muted)]">
            {subtitle || "Request Submitted"}
          </span>
        )}
        {kind === "role_step" && (
          <>
            {rolePill && (
              <span className="eflow-wf-mpill eflow-wf-mpill--info">{rolePill}</span>
            )}
            {secondaryPill && (
              <span className="eflow-wf-mpill eflow-wf-mpill--neutral">
                {secondaryIcon === "sparkles" && (
                  <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                )}
                {secondaryIcon === "users" && (
                  <Users className="h-2.5 w-2.5" aria-hidden="true" />
                )}
                {secondaryPill}
              </span>
            )}
          </>
        )}
        {kind === "condition_gateway" && thresholdLabel && (
          <span className="eflow-wf-mpill eflow-wf-mpill--warning tabular-nums">
            {thresholdLabel}
          </span>
        )}
        {kind === "terminal_approved" && hookLabel && (
          <span className="eflow-wf-mpill eflow-wf-mpill--positive">{hookLabel}</span>
        )}
        {kind === "terminal_rejected" && (
          <span className="eflow-wf-mpill eflow-wf-mpill--negative">
            {subtitle || "Denies request"}
          </span>
        )}
      </div>

      {showBottomHandle && (
        <span className="eflow-wf-mnode__handle eflow-wf-mnode__handle--bottom" />
      )}
    </div>
  );
}

function MiniEdgePill({
  label,
  tone = "primary",
  showPlus = false,
  pulse = false,
}: {
  label: string;
  tone?: "primary" | "positive" | "warning" | "negative" | "neutral";
  showPlus?: boolean;
  pulse?: boolean;
}) {
  return (
    <span
      className={`eflow-wf-medge-pill eflow-wf-medge-pill--${tone} ${pulse ? "is-pulse" : ""}`}
    >
      <span className="eflow-wf-medge-pill__dot" />
      <span>{label}</span>
      {showPlus && (
        <span className="eflow-wf-medge-pill__plus" aria-hidden="true">
          <Plus className="h-2.5 w-2.5" />
        </span>
      )}
    </span>
  );
}

function VerticalWire({
  label,
  tone = "primary",
  showPlus = false,
  pulse = false,
  dashed = false,
}: {
  label?: string;
  tone?: "primary" | "positive" | "warning" | "negative" | "neutral";
  showPlus?: boolean;
  pulse?: boolean;
  dashed?: boolean;
}) {
  return (
    <div className="eflow-wf-mwire" aria-hidden="true">
      <span className={`eflow-wf-mwire__line ${dashed ? "is-dashed" : ""}`} />
      {label && <MiniEdgePill label={label} tone={tone} showPlus={showPlus} pulse={pulse} />}
      <ArrowDown className="h-3 w-3 eflow-wf-mwire__arrow" />
    </div>
  );
}

function InteractiveGuideStage({
  scene,
  phase,
  entityType,
}: {
  scene: HelperDemoSceneId;
  phase: number;
  entityType: string;
}) {
  const caps = getWorkflowEntityCapabilities(entityType);

  // ── GUIDE 1: AUTHENTIC BLOCK & ARROW REFERENCE ──
  if (scene === "blocks") {
    return (
      <div className="eflow-wf-ref-stack">
        <div className="eflow-wf-ref-item">
          <MiniFlowBlock kind="start" title="Request Submitted" subtitle="Entry point (always 1)" />
          <p className="eflow-wf-ref-note">
            Every flow starts here when a staff member submits a request or work output.
          </p>
        </div>

        <div className="eflow-wf-ref-item">
          <MiniFlowBlock
            kind="role_step"
            title="Accounting Verification"
            rolePill="Accounting Staff"
            secondaryPill="2 eligible"
            secondaryIcon="users"
            slaLabel="24h"
          />
          <p className="eflow-wf-ref-note">
            Assigns a LEDIPO office role or dynamic lead, showing live active staff count & Target SLA.
          </p>
        </div>

        <div className={`eflow-wf-ref-item ${!caps.allowAmountCheck ? "is-muted" : ""}`}>
          <MiniFlowBlock
            kind="condition_gateway"
            title="Threshold Check"
            thresholdLabel="Amount ≥ ₱10,000.00"
            dim={!caps.allowAmountCheck}
          />
          <p className="eflow-wf-ref-note">
            {caps.allowAmountCheck
              ? "Enabled on this flow — supports ≥, >, ≤, < rules. Frozen when Office Budget is locked; synced bi-directionally when unlocked (Rule 6)."
              : "Hidden on this flow (no ₱ request amount). Available on Task Cash Request, Office Petty Cash & Project Funding."}
          </p>
        </div>

        <div className="eflow-wf-ref-item">
          <MiniFlowBlock
            kind="terminal_approved"
            title="Final Approval"
            hookLabel={
              caps.recommendedActionHook === "release_cash_and_post_ledger"
                ? "Prepare cash release"
                : caps.recommendedActionHook === "certify_project_funding"
                  ? "Certify & commit funding"
                  : caps.recommendedActionHook === "complete_work_item"
                    ? "Mark task completed"
                    : caps.recommendedActionHook === "approve_subtask_output"
                      ? "Mark subtask verified"
                      : caps.recommendedActionHook === "approve_project_opening"
                        ? "Open & activate project"
                        : caps.recommendedActionHook === "archive_and_seal_project"
                          ? "Ready for archive & seal"
                          : "Completes request"
            }
          />
          <p className="eflow-wf-ref-note">
            Strictly 1 per flow. Triggers the connected automatic system action when approved.
          </p>
        </div>

        <div className={`eflow-wf-ref-item ${!caps.allowRejection ? "is-muted" : ""}`}>
          <MiniFlowBlock
            kind="terminal_rejected"
            title="Request Rejected"
            subtitle={caps.rejectionSummary || "Not used on work reviews"}
            dim={!caps.allowRejection}
          />
          <p className="eflow-wf-ref-note">
            {caps.allowRejection
              ? "Optional permanent denial endpoint (max 1)."
              : 'Disabled on work reviews — use dashed "Send back" so staff can revise & resubmit.'}
          </p>
        </div>

        {/* Real Transition Wire Legend */}
        <div className="eflow-wf-ref-wires">
          <span className="eflow-wf-section-eyebrow">Transition arrows & pills</span>
          <div className="eflow-wf-ref-wire-row">
            <span className="eflow-wf-ref-swatch eflow-wf-ref-swatch--solid" />
            <MiniEdgePill label="Approve" tone="primary" />
            <span className="eflow-wf-ref-wire-desc">Moves forward to next stage</span>
          </div>
          <div className="eflow-wf-ref-wire-row">
            <span className="eflow-wf-ref-swatch eflow-wf-ref-swatch--dashed" />
            <MiniEdgePill label="Send back" tone="warning" />
            <span className="eflow-wf-ref-wire-desc">Outer-margin revision loop</span>
          </div>
          {caps.allowAmountCheck && (
            <div className="eflow-wf-ref-wire-row">
              <span className="eflow-wf-ref-swatch eflow-wf-ref-swatch--warn" />
              <MiniEdgePill label="≥ ₱10,000" tone="warning" />
              <span className="eflow-wf-ref-wire-desc">Matches peso threshold (≥, &gt;, ≤, &lt;)</span>
            </div>
          )}
          {caps.allowRejection && (
            <div className="eflow-wf-ref-wire-row">
              <span className="eflow-wf-ref-swatch eflow-wf-ref-swatch--danger" />
              <MiniEdgePill label="Reject" tone="negative" />
              <span className="eflow-wf-ref-wire-desc">Permanently denies request</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── GUIDE 2: ADD, DRAG & CONNECT (AUTHENTIC DOTTED CANVAS) ──
  if (scene === "add_drag") {
    return (
      <div className="eflow-wf-guide-canvas" aria-hidden="true">
        <div className="eflow-wf-guide-flow">
          <MiniFlowBlock
            kind="start"
            title="Task Submitted"
            subtitle="Request Submitted"
            showBottomHandle={phase >= 2}
          />

          <div className={`eflow-wf-guide-appear ${phase >= 2 ? "is-shown" : ""}`}>
            <VerticalWire
              label={phase >= 2 ? "Submit output" : undefined}
              tone="primary"
              pulse={phase === 2}
            />
          </div>

          <div
            className={`eflow-wf-guide-drop ${
              phase === 0 ? "is-hidden" : phase === 1 ? "is-floating" : "is-landed"
            }`}
          >
            <MiniFlowBlock
              kind="role_step"
              title="Project Lead Review"
              rolePill="Project Lead"
              secondaryPill="Per project"
              secondaryIcon="sparkles"
              slaLabel={phase >= 3 ? "24h" : undefined}
              dragging={phase === 1}
              selected={phase === 3}
              showTopHandle={phase >= 2}
              showBottomHandle={phase === 3}
            />
          </div>

          {phase === 3 && (
            <div className="eflow-wf-guide-inspector-chip">
              <CornerUpLeft className="h-3 w-3 text-[var(--eflow-warning-text)]" />
              <span>Inspector: Role = Project Lead · SLA = 24h · Send back → Submission</span>
            </div>
          )}
        </div>

        {/* Authentic mini Add-Stage tray + floating dock */}
        <div className="eflow-wf-guide-dock-wrap">
          {phase === 0 && (
            <div className="eflow-wf-guide-tray">
              <span className="eflow-wf-guide-tray__item is-focus">
                <UserCheck className="h-3 w-3 text-[var(--eflow-primary)]" />
                Approval Stage
              </span>
              <span className="eflow-wf-guide-tray__item">
                <GitBranch className="h-3 w-3 text-[var(--eflow-warning-text)]" />
                Amount Check
              </span>
            </div>
          )}
          <div className="eflow-wf-guide-dock">
            <span className={`eflow-wf-guide-dock__primary ${phase === 0 ? "is-pulse" : ""}`}>
              <Plus className="h-3 w-3" /> Add Stage
            </span>
            <span className="text-[10px] text-[var(--eflow-text-muted)]">
              {phase === 0
                ? "Click or drag a stage"
                : phase === 1
                  ? "Drop anywhere on canvas"
                  : phase === 2
                    ? "Drag dot → dot to connect"
                    : "Click card to edit in Inspector"}
            </span>
          </div>
        </div>
      </div>
    );
  }

  // ── GUIDE 3: AMOUNT CHECK BRANCHING (ZERO CLIPPING FLEX GRID) ──
  if (scene === "connect_branch") {
    return (
      <div className="eflow-wf-guide-canvas" aria-hidden="true">
        <div className="eflow-wf-guide-flow">
          <MiniFlowBlock kind="start" title="Task Cash Request" subtitle="Request Submitted" compact />

          {phase === 0 ? (
            <>
              <VerticalWire label="Submit" tone="primary" showPlus pulse />
              <MiniFlowBlock
                kind="role_step"
                title="Accounting Verification"
                rolePill="Accounting Staff"
                secondaryPill="Default 1-stage"
                secondaryIcon="users"
                slaLabel="24h"
                compact
              />
            </>
          ) : (
            <>
              <VerticalWire label="Submit" tone="primary" />
              <MiniFlowBlock
                kind="condition_gateway"
                title="Amount Check"
                thresholdLabel="Amount ≥ ₱10,000.00"
                selected={phase === 1}
                compact
              />

              {/* Clean responsive 2-branch fork */}
              <div className={`eflow-wf-guide-fork ${phase >= 2 ? "is-shown" : ""}`}>
                <div className="eflow-wf-guide-branch">
                  <MiniEdgePill label="≥ ₱10,000" tone="warning" pulse={phase === 2} />
                  <MiniFlowBlock
                    kind="role_step"
                    title="Accounting → Head"
                    rolePill="Office Head"
                    slaLabel="24h"
                    simHit={phase === 3}
                    compact
                  />
                </div>
                <div className="eflow-wf-guide-branch">
                  <MiniEdgePill label="Otherwise" tone="neutral" />
                  <MiniFlowBlock
                    kind="role_step"
                    title="Accounting Verification"
                    rolePill="Accounting Staff"
                    slaLabel="12h"
                    compact
                  />
                </div>
              </div>

              {phase === 3 && (
                <>
                  <VerticalWire label="Approve" tone="positive" />
                  <MiniFlowBlock
                    kind="terminal_approved"
                    title="Ready for Cash Release"
                    hookLabel="Synced w/ unlocked budget"
                    simHit
                    compact
                  />
                </>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  // ── GUIDE 4: SUB-ROLES AUTO-CLIMB (AUTHENTIC ROLE CARDS) ──
  if (scene === "subroles") {
    const rungs = [
      { title: "Subtask Lead Review", role: "Subtask Lead", sub: "Nested item lead" },
      { title: "Task Lead Review", role: "Task Lead", sub: "Parent task lead" },
      { title: "Project Lead Review", role: "Project Lead", sub: "Project lead" },
      { title: "Office Head Review", role: "Office Head", sub: "LEDIPO Head" },
    ];
    const bannerCopy =
      phase === 0
        ? "Contributor submits → routes to Subtask Lead"
        : phase === 1
          ? "Subtask Lead submits → auto-climbs to Task Lead"
          : phase === 2
            ? "Task Lead submits → auto-climbs to Project Lead"
            : "Project Lead submits → climbs to Office Head";

    return (
      <div className="eflow-wf-guide-canvas" aria-hidden="true">
        <div className="eflow-wf-guide-banner">
          <Sparkles className="h-3 w-3 shrink-0" />
          <span>{bannerCopy}</span>
        </div>

        <div className="eflow-wf-guide-ladder">
          {rungs.map((rung, idx) => {
            const isSkipped = idx < phase;
            const isActive = idx === phase;
            return (
              <MiniFlowBlock
                key={rung.role}
                kind="role_step"
                title={rung.title}
                rolePill={rung.role}
                secondaryPill={rung.sub}
                compact
                simHit={isActive}
                simOrder={isActive ? 1 : undefined}
                skipped={isSkipped}
                dim={!isActive && !isSkipped}
                statusTag={isActive ? "Approver" : isSkipped ? "Skipped (SoD)" : undefined}
              />
            );
          })}
        </div>
      </div>
    );
  }

  // ── GUIDE 5: AI BUILDER, SIMULATE, RESTORE & PUBLISH LOCK ──
  return (
    <div className="eflow-wf-guide-canvas" aria-hidden="true">
      {phase === 0 && (
        <div className="eflow-wf-guide-flow">
          <div className="eflow-wf-guide-banner">
            <Sparkles className="h-3 w-3 shrink-0" />
            <span>AI Builder · 13-Gate Grounded Verification</span>
          </div>
          <div className="eflow-wf-guide-prompt-mock">
            "Route Task Cash Requests directly to Accounting Staff (24h)…"
          </div>
          <div className="flex flex-wrap gap-1.5">
            <span className="eflow-wf-mpill eflow-wf-mpill--positive">
              <CheckCircle2 className="h-2.5 w-2.5" /> Verified · 0 errors
            </span>
            <span className="eflow-wf-mpill eflow-wf-mpill--info">Rule 6 Lock Guard</span>
            <span className="eflow-wf-mpill eflow-wf-mpill--neutral">Ctrl+Z undoable</span>
          </div>
          <MiniFlowBlock
            kind="role_step"
            title="Accounting Verification"
            rolePill="Accounting Staff"
            secondaryPill="2 eligible"
            secondaryIcon="users"
            slaLabel="24h"
            selected
            compact
          />
        </div>
      )}

      {phase === 1 && (
        <div className="eflow-wf-guide-flow">
          <div className="eflow-wf-guide-simbar">
            <span>
              Simulate: <strong>₱15,000.00</strong>
            </span>
            <span className="eflow-wf-mpill eflow-wf-mpill--positive">Approved · 48h SLA</span>
          </div>
          <MiniFlowBlock
            kind="role_step"
            title="Accounting Verification"
            rolePill="Accounting Staff"
            slaLabel="24h"
            simHit
            simOrder={1}
            compact
          />
          <VerticalWire label="Forward" tone="positive" />
          <MiniFlowBlock
            kind="role_step"
            title="Office Head Approval"
            rolePill="Office Head"
            slaLabel="24h"
            simHit
            simOrder={2}
            compact
          />
          <VerticalWire label="Approve" tone="positive" />
          <MiniFlowBlock
            kind="terminal_approved"
            title="Ready for Cash Release"
            hookLabel="Prepare cash release"
            simHit
            simOrder={3}
            compact
          />
        </div>
      )}

      {phase === 2 && (
        <div className="eflow-wf-guide-flow">
          <div className="eflow-wf-guide-banner">
            <RotateCcw className="h-3 w-3 shrink-0" />
            <span>Flow Actions · Safe Version Recovery</span>
          </div>
          <div className="eflow-wf-guide-menu-mock">
            <div className="eflow-wf-guide-menu-row is-focus">
              <RotateCcw className="h-3 w-3 text-[var(--eflow-primary)]" />
              <span>Restore Default Flow</span>
            </div>
            <div className="eflow-wf-guide-menu-row">
              <Clock3 className="h-3 w-3 text-[var(--eflow-text-muted)]" />
              <span>Restore Archived v1 to Draft</span>
            </div>
          </div>
          <p className="m-0 text-[11px] leading-snug text-[var(--eflow-text-secondary)]">
            Both actions load safely into an editable Draft so you can inspect and simulate before publishing.
          </p>
        </div>
      )}

      {phase === 3 && (
        <div className="eflow-wf-guide-flow">
          <MiniFlowBlock
            kind="terminal_approved"
            title="Draft v2 Saved"
            hookLabel="Ready once projects close"
            compact
          />
          <div className="eflow-wf-guide-lockbox">
            <Lock className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <strong className="block text-[11px]">Publish Lock Protection</strong>
              <span className="text-[10.5px] leading-snug opacity-90">
                Publish stays locked while active LEDIPO projects are running so in-flight records never break mid-approval. Drafts still save freely anytime.
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function categoryMeta(category: WorkflowAdvisorFinding["category"]) {
  if (category === "useless") {
    return {
      label: "Useless Block",
      pillCls: "eflow-wf-pill--negative",
      accentCls: "eflow-wf-finding--negative",
    };
  }
  if (category === "weird") {
    return {
      label: "Weird Flow",
      pillCls: "eflow-wf-pill--warning",
      accentCls: "eflow-wf-finding--warning",
    };
  }
  return {
    label: "Optimization",
    pillCls: "eflow-wf-pill--info",
    accentCls: "eflow-wf-finding--info",
  };
}

export function WorkflowStudioHelper({
  open,
  initialTab = "audit",
  context,
  onClose,
  onFocusNode,
  onApplyQuickFix,
  onOpenSimulator,
  onCreateOrOpenDraft,
  onOpenAiBuilder,
}: WorkflowStudioHelperProps) {
  const [activeTab, setActiveTab] = useState<HelperTabId>(initialTab);
  const [scene, setScene] = useState<HelperDemoSceneId>("blocks");
  const [phase, setPhase] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [questionInput, setQuestionInput] = useState("");
  const [chatHistory, setChatHistory] = useState<ChatEntry[]>([]);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const nodeLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of context.nodes) map.set(n.id, n.label);
    return map;
  }, [context.nodes]);

  const activeSceneMeta = useMemo(
    () => GUIDE_SCENES.find((s) => s.id === scene) || GUIDE_SCENES[0],
    [scene],
  );

  useEffect(() => {
    if (open) setActiveTab(initialTab);
  }, [open, initialTab]);

  // Timed phase progression ONLY for animated walkthrough scenes
  useEffect(() => {
    if (!open || activeTab !== "watch" || !playing || !activeSceneMeta.animated) return;
    const stepCount = activeSceneMeta.steps?.length || 4;
    const timer = window.setInterval(() => {
      setPhase((prev) => (prev + 1) % stepCount);
    }, 2600);
    return () => window.clearInterval(timer);
  }, [open, activeTab, playing, scene, activeSceneMeta]);

  useEffect(() => {
    if (chatHistory.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [chatHistory.length]);

  if (!open) return null;

  const { health, validation, isDraft } = context;

  const handleAsk = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const reply = answerWorkflowQuestion(trimmed, context);
    setChatHistory((prev) => [
      ...prev.slice(-11),
      { id: crypto.randomUUID(), question: trimmed, reply },
    ]);
    setQuestionInput("");
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    handleAsk(questionInput);
  };

  const handleReplyAction = (action: HelperReplyAction) => {
    if (action.kind === "watch_demo") {
      setScene(action.scene);
      setPhase(0);
      setPlaying(true);
      setActiveTab("watch");
    } else if (action.kind === "open_audit") {
      setActiveTab("audit");
    } else if (action.kind === "focus_node") {
      onFocusNode(action.nodeId);
    } else if (action.kind === "open_simulator") {
      onOpenSimulator();
    } else if (action.kind === "create_draft") {
      onCreateOrOpenDraft();
    } else if (action.kind === "open_ai_builder") {
      onOpenAiBuilder?.();
    }
  };

  const healthToneClass =
    health.verdict === "clean"
      ? "eflow-wf-pill--positive"
      : health.verdict === "needs_cleanup"
        ? "eflow-wf-pill--warning"
        : "eflow-wf-pill--negative";

  const totalAlerts = validation.errors.length + health.findings.length;

  return (
    <aside className="eflow-wf-helper" aria-label="Approval Flow Helper">
      {/* Studio-Matched Header */}
      <div className="eflow-wf-helper__head">
        <div className="flex items-center gap-2 min-w-0">
          <span className="eflow-wf-helper__badge" aria-hidden="true">
            <BookOpen className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h4 className="truncate">Flow Helper</h4>
              <span className={`eflow-wf-pill tabular-nums ${healthToneClass}`}>
                {health.score}/100
              </span>
            </div>
            <p className="m-0 text-[11px] text-[var(--eflow-text-muted)] truncate">
              {context.blueprintName} · {isDraft ? "Draft" : "Read-only"}
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Close helper"
          className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)] shrink-0"
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* 3-Tab Switcher */}
      <div className="eflow-wf-seg eflow-wf-seg--full" role="tablist" aria-label="Helper sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "audit"}
          aria-pressed={activeTab === "audit"}
          onClick={() => setActiveTab("audit")}
        >
          <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
          Audit
          {totalAlerts > 0 && (
            <span className="eflow-wf-helper__tab-count tabular-nums">{totalAlerts}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "watch"}
          aria-pressed={activeTab === "watch"}
          onClick={() => setActiveTab("watch")}
        >
          <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
          Guides
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "ask"}
          aria-pressed={activeTab === "ask"}
          onClick={() => setActiveTab("ask")}
        >
          <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
          Ask
        </button>
      </div>

      {/* ── TAB 1: AUDIT & OPTIMIZE (LIVE FLOW CRITIC) ── */}
      {activeTab === "audit" && (
        <div className="eflow-wf-helper__body">
          <div
            className={`eflow-wf-helper-summary ${
              health.verdict === "clean"
                ? "is-clean"
                : health.verdict === "needs_cleanup"
                  ? "is-warn"
                  : "is-bad"
            }`}
          >
            <div className="flex items-start gap-2">
              {health.verdict === "clean" ? (
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-[12.5px]">{health.headline}</strong>
                  <span className="text-[11px] font-bold tabular-nums">{health.score}%</span>
                </div>
                <div className="eflow-wf-health-bar" aria-hidden="true">
                  <span
                    className="eflow-wf-health-bar__fill"
                    style={{ width: `${Math.max(4, Math.min(100, health.score))}%` }}
                  />
                </div>
                <div className="eflow-wf-health-stats">
                  <span className="tabular-nums">{validation.errors.length} blocking</span>
                  <span>·</span>
                  <span className="tabular-nums">{health.uselessCount} useless</span>
                  <span>·</span>
                  <span className="tabular-nums">{health.weirdCount} weird</span>
                  <span>·</span>
                  <span className="tabular-nums">{health.optimizationCount} tips</span>
                </div>
              </div>
            </div>
          </div>

          {/* Blocking Structural Errors */}
          {validation.errors.map((err, idx) => {
            const stageName = err.nodeId ? nodeLabelById.get(err.nodeId) : undefined;
            const canQuickFixReturn =
              Boolean(err.nodeId) &&
              (err.code === "missing_return_path" || err.code === "invalid_return");
            return (
              <div
                key={`err-${idx}`}
                className="eflow-wf-advisor-card eflow-wf-finding--negative is-error"
              >
                <div className="eflow-wf-advisor-card__top">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="eflow-wf-pill eflow-wf-pill--negative">Blocking Error</span>
                    {stageName && (
                      <span className="text-[11px] font-medium text-[var(--eflow-text-muted)] truncate">
                        {stageName}
                      </span>
                    )}
                  </div>
                  {err.nodeId && (
                    <button
                      type="button"
                      className="eflow-wf-link-btn shrink-0"
                      onClick={() => onFocusNode(err.nodeId!)}
                    >
                      Focus stage
                    </button>
                  )}
                </div>
                <p className="m-0 text-[12px] leading-snug text-[var(--eflow-text)]">
                  {err.message}
                </p>
                {canQuickFixReturn && err.nodeId && (
                  <div className="pt-1 flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!isDraft}
                      title={
                        isDraft
                          ? "Wire Return for Revision directly back to Submission"
                          : "Create or open a Draft version to apply quick fixes"
                      }
                      onClick={() =>
                        onApplyQuickFix({
                          type: "add_return_loop",
                          nodeId: err.nodeId!,
                          label:
                            err.code === "invalid_return"
                              ? "Fix Return → Submission"
                              : 'Add "Request changes" path',
                        })
                      }
                    >
                      <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                      {err.code === "invalid_return"
                        ? "Fix Return → Submission"
                        : 'Add "Request changes" path'}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}

          {/* Advisor Findings */}
          {health.findings.length === 0 && validation.errors.length === 0 ? (
            <div className="eflow-wf-advisor-empty">
              <CheckCircle2
                className="h-5 w-5 shrink-0 text-[var(--eflow-positive-text)]"
                aria-hidden="true"
              />
              <div>
                <strong className="block text-[12.5px]">This flow is sharp.</strong>
                <p>
                  Every stage has a clear LEDIPO role, valid transitions, revision handling, and SLA
                  tracking.
                </p>
                <div className="flex flex-wrap gap-1.5 pt-2">
                  <button
                    type="button"
                    className="eflow-wf-helper-action-btn"
                    onClick={onOpenSimulator}
                  >
                    <Play className="h-3 w-3" aria-hidden="true" />
                    Simulate Route
                  </button>
                  {onOpenAiBuilder && (
                    <button
                      type="button"
                      className="eflow-wf-helper-action-btn"
                      onClick={onOpenAiBuilder}
                    >
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      Edit with AI
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            health.findings.map((finding) => {
              const meta = categoryMeta(finding.category);
              const stageName = finding.nodeId ? nodeLabelById.get(finding.nodeId) : undefined;
              return (
                <div
                  key={finding.id}
                  className={`eflow-wf-advisor-card ${meta.accentCls}`}
                >
                  <div className="eflow-wf-advisor-card__top">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`eflow-wf-pill ${meta.pillCls}`}>{meta.label}</span>
                      {stageName && (
                        <span className="text-[11px] font-medium text-[var(--eflow-text-muted)] truncate">
                          {stageName}
                        </span>
                      )}
                    </div>
                    {finding.nodeId && (
                      <button
                        type="button"
                        className="eflow-wf-link-btn shrink-0"
                        onClick={() => onFocusNode(finding.nodeId!)}
                      >
                        Focus
                      </button>
                    )}
                  </div>
                  <strong className="text-[12px] text-[var(--eflow-text)]">
                    {finding.title}
                  </strong>
                  <p className="m-0 text-[11.5px] leading-relaxed text-[var(--eflow-text-secondary)]">
                    {finding.detail}
                  </p>
                  {finding.quickFix && (
                    <div className="pt-1 flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!isDraft}
                        title={
                          isDraft
                            ? "Apply this optimization to the current draft"
                            : "Create or open a Draft version to apply quick fixes"
                        }
                        onClick={() => onApplyQuickFix(finding.quickFix!)}
                      >
                        <Wrench className="h-3 w-3" aria-hidden="true" />
                        {finding.quickFix.label}
                      </Button>
                      {!isDraft && (
                        <button
                          type="button"
                          className="eflow-wf-link-btn"
                          onClick={onCreateOrOpenDraft}
                        >
                          Open Draft
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ── TAB 2: VISUAL GUIDES & AUTHENTIC BLOCK REFERENCE ── */}
      {activeTab === "watch" && (
        <div className="eflow-wf-helper__body">
          <div className="eflow-wf-guide-pills" role="group" aria-label="Approval Flow guides">
            {GUIDE_SCENES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`eflow-wf-guide-pill ${scene === item.id ? "is-active" : ""}`}
                aria-pressed={scene === item.id}
                onClick={() => {
                  setScene(item.id);
                  setPhase(0);
                  setPlaying(true);
                }}
              >
                {item.shortLabel}
              </button>
            ))}
          </div>

          <div className="eflow-wf-demo-card">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <strong className="block text-[12.5px] text-[var(--eflow-text)]">
                  {activeSceneMeta.title}
                </strong>
                <p className="m-0 text-[11px] text-[var(--eflow-text-muted)] leading-snug">
                  {activeSceneMeta.subtitle}
                </p>
              </div>
              {activeSceneMeta.animated && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    className="eflow-wf-dock__btn"
                    title={playing ? "Pause walkthrough" : "Play walkthrough"}
                    aria-label={playing ? "Pause walkthrough" : "Play walkthrough"}
                    onClick={() => setPlaying((p) => !p)}
                  >
                    {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                  </button>
                  <button
                    type="button"
                    className="eflow-wf-dock__btn"
                    title="Replay from step 1"
                    aria-label="Replay walkthrough"
                    onClick={() => {
                      setPhase(0);
                      setPlaying(true);
                    }}
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>

            <InteractiveGuideStage
              scene={scene}
              phase={phase}
              entityType={context.entityType}
            />

            {/* Interactive step selector for animated walkthrough scenes */}
            {activeSceneMeta.animated && activeSceneMeta.steps && (
              <div className="eflow-wf-demo-steps">
                {activeSceneMeta.steps.map((caption, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`eflow-wf-demo-step-item ${phase === idx ? "is-active" : ""}`}
                    onClick={() => {
                      setPhase(idx);
                      setPlaying(false);
                    }}
                  >
                    <span className="eflow-wf-demo-step-num tabular-nums">{idx + 1}</span>
                    <span>{caption}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── TAB 3: ASK HELPER (CONTEXT-AWARE Q&A) ── */}
      {activeTab === "ask" && (
        <div className="eflow-wf-helper__body">
          <div className="eflow-wf-helper-chips">
            {HELPER_QUICK_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                className="eflow-wf-helper-chip"
                onClick={() => handleAsk(q)}
              >
                <Lightbulb
                  className="h-3 w-3 shrink-0 text-[var(--eflow-primary)]"
                  aria-hidden="true"
                />
                <span>{q}</span>
              </button>
            ))}
          </div>

          <div className="eflow-wf-helper-chat" aria-live="polite">
            {chatHistory.length === 0 ? (
              <div className="eflow-wf-advisor-card eflow-wf-finding--info">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--eflow-text)]">
                  <HelpCircle className="h-3.5 w-3.5 text-[var(--eflow-primary)]" />
                  Live LEDIPO Flow Assistant
                </div>
                <p className="m-0 text-[11.5px] leading-relaxed text-[var(--eflow-text-secondary)]">
                  Ask anything about <strong>{context.blueprintName}</strong> — what each block
                  means, why Publish is locked, how Project/Task/Subtask Leads work, or how to
                  restore Default or Archived versions.
                </p>
                {onOpenAiBuilder && (
                  <button
                    type="button"
                    className="eflow-wf-helper-action-btn self-start mt-1"
                    onClick={onOpenAiBuilder}
                  >
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    Want AI to build or edit stages? Open AI Builder
                  </button>
                )}
              </div>
            ) : (
              chatHistory.map((entry) => (
                <div key={entry.id} className="flex flex-col gap-1.5">
                  <div className="eflow-wf-chat-q">{entry.question}</div>
                  <div className="eflow-wf-chat-a">
                    <strong>{entry.reply.title}</strong>
                    <p>{entry.reply.body}</p>
                    {entry.reply.bullets && entry.reply.bullets.length > 0 && (
                      <ul>
                        {entry.reply.bullets.map((line, i) => (
                          <li key={i}>{line}</li>
                        ))}
                      </ul>
                    )}
                    {entry.reply.actions && entry.reply.actions.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {entry.reply.actions.map((act, i) => (
                          <button
                            key={i}
                            type="button"
                            className="eflow-wf-helper-action-btn"
                            onClick={() => handleReplyAction(act)}
                          >
                            {act.kind === "watch_demo" && <BookOpen className="h-3 w-3" />}
                            {act.kind === "open_ai_builder" && <Sparkles className="h-3 w-3" />}
                            {act.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
            <div ref={chatEndRef} />
          </div>

          <form className="eflow-wf-helper-form" onSubmit={handleFormSubmit}>
            <div className="flex-1 min-w-0">
              <BoundedTextInput
                id="wf-helper-question"
                aria-label="Ask a question about Approval Flows"
                value={questionInput}
                maxLength={300}
                placeholder="Ask e.g. What does each block mean?"
                onChange={(e) => setQuestionInput(e.target.value)}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              disabled={!questionInput.trim()}
              aria-label="Send question"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </form>
        </div>
      )}

      {/* Keycap Shortcuts Footer */}
      <div className="eflow-wf-helper__foot">
        <span className="eflow-wf-kbd-item">
          <kbd>Ctrl+Z</kbd> Undo
        </span>
        <span className="eflow-wf-kbd-item">
          <kbd>Ctrl+S</kbd> Save
        </span>
        <span className="eflow-wf-kbd-item">
          <kbd>0</kbd> Fit
        </span>
        <span className="eflow-wf-kbd-item">
          <kbd>Del</kbd> Remove
        </span>
      </div>
    </aside>
  );
}
