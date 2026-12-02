import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  HelpCircle,
  Lightbulb,
  Lock,
  MessageSquare,
  MousePointer2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Wand2,
  Wrench,
  X,
} from "lucide-react";
import { BoundedTextInput } from "../../../components/ui/BoundedInput";
import { Button } from "../../../components/ui/button";
import type {
  WorkflowAdvisorFinding,
  WorkflowAdvisorQuickFix,
  WorkflowHealthReport,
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

const DEMO_SCENES: ReadonlyArray<{
  id: HelperDemoSceneId;
  shortLabel: string;
  title: string;
  steps: readonly string[];
}> = [
  {
    id: "add_drag",
    shortLabel: "1. Add & Drag",
    title: "Add a stage & drag blocks freely",
    steps: [
      'Click "+ Add Stage" at the bottom dock (or drag directly from the tray).',
      'Grab "Approval Stage" and drag it right onto the canvas.',
      "Drop it in place — drag any block anytime to move, or drag empty space to pan.",
      "Click the block to set its LEDIPO Role or Project Sub-Role in the Inspector.",
    ],
  },
  {
    id: "connect_branch",
    shortLabel: "2. Connect & Branch",
    title: "Connect stages & insert Amount Check",
    steps: [
      "Hover the bottom dot of a stage and drag down to connect to the next block.",
      "The transition arrow snaps into place cleanly with a clickable label pill.",
      'Click the inline "+" button on an arrow to splice an Amount Check (≥ ₱50,000).',
      "Both paths (≥ ₱50,000 → Office Head & Otherwise → Accounting) route cleanly.",
    ],
  },
  {
    id: "subroles",
    shortLabel: "3. Sub-Roles",
    title: "Project, Task & Subtask Lead auto-climb",
    steps: [
      "A contributor submits a Subtask output in LEDIPO.",
      "Nearest Work Lead routes to the independent Subtask / Task Lead first.",
      "If the Task Lead submitted it, Nearest Work Lead auto-climbs to Project Lead.",
      "If Project Lead submitted it, it climbs to Office Head — zero self-approval.",
    ],
  },
  {
    id: "simulate_publish",
    shortLabel: "4. Test & Publish",
    title: "Simulate Route & Active-Project Lock",
    steps: [
      'Click "Simulate Route" to dry-run your flow before publishing.',
      "Enter a test peso amount (₱65,000) and submitting role to trace every step.",
      "Green cards show the exact approval chain & flag any SoD self-approval clash.",
      "Save Draft anytime; Publish unlocks once all active projects finish or archive.",
    ],
  },
];

function AnimatedWorkflowDemoStage({
  scene,
  phase,
}: {
  scene: HelperDemoSceneId;
  phase: number;
}) {
  if (scene === "add_drag") {
    // Cursor coordinates & click pulse across 4 phases
    const cursorPos =
      phase === 0
        ? { x: 86, y: 174, clicking: true }
        : phase === 1
          ? { x: 162, y: 102, clicking: true }
          : phase === 2
            ? { x: 204, y: 106, clicking: false }
            : { x: 196, y: 108, clicking: true };

    return (
      <div className="eflow-wf-demo-canvas" aria-hidden="true">
        {/* Static Submission block */}
        <div
          className="eflow-wf-demo-node eflow-wf-demo-node--start"
          style={{ left: 96, top: 14 }}
        >
          <span className="eflow-wf-demo-node__tag">SUBMISSION</span>
          <strong>Work Submitted</strong>
        </div>

        {/* Connector line appears on drop */}
        <svg className="eflow-wf-demo-svg" viewBox="0 0 320 204">
          <path
            d={
              phase >= 2
                ? "M 156 54 L 156 72 L 196 72 L 196 86"
                : "M 156 54 L 156 84"
            }
            className={`eflow-wf-demo-wire ${phase >= 2 ? "is-visible" : ""}`}
          />
        </svg>

        {/* New draggable block moving across phases */}
        <div
          className={`eflow-wf-demo-node eflow-wf-demo-node--role ${
            phase === 0
              ? "is-hidden"
              : phase === 1
                ? "is-dragging"
                : phase === 3
                  ? "is-selected"
                  : ""
          }`}
          style={{
            left: phase <= 1 ? 104 : 136,
            top: phase === 0 ? 150 : phase === 1 ? 78 : 88,
          }}
        >
          <span className="eflow-wf-demo-node__tag">APPROVAL</span>
          <strong>Project Lead Review</strong>
          <span className="eflow-wf-demo-chip">Project Lead · Per project</span>
        </div>

        {/* Mini Add Stage tray */}
        <div className={`eflow-wf-demo-tray ${phase === 0 ? "is-open" : ""}`}>
          <span className="eflow-wf-demo-tray__item is-focus">
            <UserCheck className="h-3 w-3" /> Approval Stage
          </span>
          <span className="eflow-wf-demo-tray__item">
            <GitBranch className="h-3 w-3" /> Amount Check
          </span>
        </div>

        {/* Mini bottom dock */}
        <div className="eflow-wf-demo-dock">
          <span className={`eflow-wf-demo-dock__btn ${phase === 0 ? "is-pulse" : ""}`}>
            <Plus className="h-2.5 w-2.5" /> Add Stage
          </span>
          <span className="eflow-wf-demo-dock__hint">Drag blocks or empty canvas</span>
        </div>

        {/* Animated Cursor */}
        <div
          className={`eflow-wf-demo-cursor ${cursorPos.clicking ? "is-click" : ""}`}
          style={{ transform: `translate(${cursorPos.x}px, ${cursorPos.y}px)` }}
        >
          <MousePointer2 className="h-4 w-4" />
          <span className="eflow-wf-demo-cursor__ring" />
        </div>
      </div>
    );
  }

  if (scene === "connect_branch") {
    const cursorPos =
      phase === 0
        ? { x: 158, y: 66, clicking: true }
        : phase === 1
          ? { x: 158, y: 122, clicking: false }
          : phase === 2
            ? { x: 174, y: 82, clicking: true }
            : { x: 242, y: 146, clicking: false };

    return (
      <div className="eflow-wf-demo-canvas" aria-hidden="true">
        <div
          className="eflow-wf-demo-node eflow-wf-demo-node--start"
          style={{ left: 96, top: 10 }}
        >
          <span className="eflow-wf-demo-node__tag">SUBMISSION</span>
          <strong>Cash Request</strong>
        </div>

        <svg className="eflow-wf-demo-svg" viewBox="0 0 320 204">
          {phase < 3 ? (
            <path
              d={phase === 0 ? "M 156 50 L 156 90" : "M 156 50 L 156 126"}
              className={`eflow-wf-demo-wire is-visible ${phase === 0 ? "is-dashed" : ""}`}
            />
          ) : (
            <>
              <path d="M 156 50 L 156 68" className="eflow-wf-demo-wire is-visible" />
              <path
                d="M 156 108 L 156 120 L 76 120 L 76 138"
                className="eflow-wf-demo-wire is-visible is-warn"
              />
              <path
                d="M 156 108 L 156 120 L 236 120 L 236 138"
                className="eflow-wf-demo-wire is-visible is-ok"
              />
            </>
          )}
        </svg>

        {/* Inline + pill on edge (phase 1 & 2) */}
        {phase >= 1 && phase <= 2 && (
          <div
            className={`eflow-wf-demo-edgepill ${phase === 2 ? "is-pulse" : ""}`}
            style={{ left: 156, top: 88 }}
          >
            Submit <Plus className="h-2.5 w-2.5" />
          </div>
        )}

        {/* Spliced Amount Check (phase 3) */}
        {phase === 3 && (
          <>
            <div
              className="eflow-wf-demo-node eflow-wf-demo-node--cond"
              style={{ left: 96, top: 68 }}
            >
              <span className="eflow-wf-demo-node__tag">AMOUNT CHECK</span>
              <strong>≥ ₱50,000.00?</strong>
            </div>
            <div className="eflow-wf-demo-edgepill is-warn" style={{ left: 76, top: 120 }}>
              ≥ ₱50k
            </div>
            <div className="eflow-wf-demo-edgepill" style={{ left: 236, top: 120 }}>
              Otherwise
            </div>
            <div
              className="eflow-wf-demo-node eflow-wf-demo-node--role eflow-wf-demo-node--sm"
              style={{ left: 14, top: 138 }}
            >
              <strong>Office Head</strong>
            </div>
            <div
              className="eflow-wf-demo-node eflow-wf-demo-node--role eflow-wf-demo-node--sm"
              style={{ left: 174, top: 138 }}
            >
              <strong>Accounting</strong>
            </div>
          </>
        )}

        {phase < 3 && (
          <div
            className={`eflow-wf-demo-node eflow-wf-demo-node--role ${
              phase === 1 ? "is-selected" : ""
            }`}
            style={{ left: 96, top: 128 }}
          >
            <span className="eflow-wf-demo-node__tag">APPROVAL</span>
            <strong>Accounting Check</strong>
          </div>
        )}

        <div
          className={`eflow-wf-demo-cursor ${cursorPos.clicking ? "is-click" : ""}`}
          style={{ transform: `translate(${cursorPos.x}px, ${cursorPos.y}px)` }}
        >
          <MousePointer2 className="h-4 w-4" />
          <span className="eflow-wf-demo-cursor__ring" />
        </div>
      </div>
    );
  }

  if (scene === "subroles") {
    const chain = [
      { label: "Subtask Lead", sub: "Nested item lead" },
      { label: "Task Lead", sub: "Parent task lead" },
      { label: "Project Lead", sub: "Project lead" },
      { label: "Office Head", sub: "LEDIPO Head" },
    ];
    return (
      <div className="eflow-wf-demo-canvas eflow-wf-demo-canvas--chain" aria-hidden="true">
        <div className="eflow-wf-demo-chain-banner">
          <Sparkles className="h-3 w-3" />
          <span>
            {phase === 0
              ? "Contributor submits subtask"
              : phase === 1
                ? "Nearest Lead picks independent Task Lead"
                : phase === 2
                  ? "Task Lead submits → auto-climbs to Project Lead"
                  : "Project Lead submits → climbs to Office Head"}
          </span>
        </div>
        <div className="eflow-wf-demo-ladder">
          {chain.map((item, idx) => {
            const isSkipped = phase > idx && idx < phase;
            const isActive = idx === phase;
            return (
              <div
                key={item.label}
                className={`eflow-wf-demo-rung ${isActive ? "is-active" : ""} ${
                  isSkipped ? "is-skipped" : ""
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong>{item.label}</strong>
                  <span className="eflow-wf-demo-rung__tag">
                    {isActive ? "Approver" : isSkipped ? "Submitter (SoD skip)" : item.sub}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // scene === "simulate_publish"
  const cursorPos =
    phase === 0
      ? { x: 248, y: 18, clicking: true }
      : phase === 1
        ? { x: 84, y: 50, clicking: true }
        : phase === 2
          ? { x: 162, y: 112, clicking: false }
          : { x: 266, y: 170, clicking: true };

  return (
    <div className="eflow-wf-demo-canvas" aria-hidden="true">
      <div className="eflow-wf-demo-topbar">
        <span className="eflow-wf-demo-pill">v2 · Draft</span>
        <span className={`eflow-wf-demo-btn ${phase >= 1 ? "is-on" : ""}`}>
          <Play className="h-2.5 w-2.5" /> Simulate Route
        </span>
      </div>

      <div className={`eflow-wf-demo-simbar ${phase >= 1 ? "is-visible" : ""}`}>
        <span>Amount: <strong>₱65,000</strong></span>
        <span className="eflow-wf-demo-pill is-ok">Approved · 2 stages</span>
      </div>

      <div className="eflow-wf-demo-simrow">
        <div className={`eflow-wf-demo-step ${phase >= 2 ? "is-hit" : ""}`}>1. Submit</div>
        <ArrowRight className="h-3 w-3 opacity-50" />
        <div className={`eflow-wf-demo-step ${phase >= 2 ? "is-hit" : ""}`}>2. Head</div>
        <ArrowRight className="h-3 w-3 opacity-50" />
        <div className={`eflow-wf-demo-step ${phase >= 2 ? "is-hit" : ""}`}>3. Accounting</div>
      </div>

      <div className={`eflow-wf-demo-lock ${phase === 3 ? "is-visible" : ""}`}>
        <Lock className="h-3 w-3 shrink-0" />
        <span>Publish locks while active LEDIPO projects are open — drafts still save freely.</span>
      </div>

      <div
        className={`eflow-wf-demo-cursor ${cursorPos.clicking ? "is-click" : ""}`}
        style={{ transform: `translate(${cursorPos.x}px, ${cursorPos.y}px)` }}
      >
        <MousePointer2 className="h-4 w-4" />
        <span className="eflow-wf-demo-cursor__ring" />
      </div>
    </div>
  );
}

function categoryBadge(category: WorkflowAdvisorFinding["category"]) {
  if (category === "useless") {
    return { label: "Useless Block", cls: "eflow-wf-pill--negative" };
  }
  if (category === "weird") {
    return { label: "Weird Flow", cls: "eflow-wf-pill--warning" };
  }
  return { label: "Optimization", cls: "eflow-wf-pill--info" };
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
  const [scene, setScene] = useState<HelperDemoSceneId>("add_drag");
  const [phase, setPhase] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [questionInput, setQuestionInput] = useState("");
  const [chatHistory, setChatHistory] = useState<ChatEntry[]>([]);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) setActiveTab(initialTab);
  }, [open, initialTab]);

  // Smooth timed phase progression for Watch How It Works demos
  useEffect(() => {
    if (!open || activeTab !== "watch" || !playing) return;
    const timer = window.setInterval(() => {
      setPhase((prev) => (prev + 1) % 4);
    }, 2200);
    return () => window.clearInterval(timer);
  }, [open, activeTab, playing, scene]);

  useEffect(() => {
    if (chatHistory.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [chatHistory.length]);

  if (!open) return null;

  const { health, validation, isDraft } = context;
  const activeSceneMeta = DEMO_SCENES.find((s) => s.id === scene) || DEMO_SCENES[0];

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
    }
  };

  const healthToneClass =
    health.verdict === "clean"
      ? "eflow-wf-pill--positive"
      : health.verdict === "needs_cleanup"
        ? "eflow-wf-pill--warning"
        : "eflow-wf-pill--negative";

  return (
    <aside className="eflow-wf-helper" aria-label="Approval Flow Helper">
      <div className="eflow-wf-helper__head">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--eflow-primary)]" aria-hidden="true" />
          <h4 className="truncate">Flow Helper</h4>
          <span className={`eflow-wf-pill tabular-nums ${healthToneClass}`}>
            {health.score}/100
          </span>
        </div>
        <button
          type="button"
          aria-label="Close helper"
          className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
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
          {(health.findings.length > 0 || validation.errors.length > 0) && (
            <span className="eflow-wf-helper__tab-count tabular-nums">
              {validation.errors.length + health.findings.length}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "watch"}
          aria-pressed={activeTab === "watch"}
          onClick={() => setActiveTab("watch")}
        >
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          Watch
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
              <div className="min-w-0">
                <strong className="block text-[12.5px]">{health.headline}</strong>
                <span className="text-[11.5px] opacity-85">
                  {health.verdict === "clean"
                    ? "No useless blocks, weird role order, or missing controls detected."
                    : `${health.uselessCount} useless · ${health.weirdCount} weird · ${health.optimizationCount} optimizations`}
                </span>
              </div>
            </div>
          </div>

          {/* Blocking Structural Errors */}
          {validation.errors.map((err, idx) => (
            <div key={`err-${idx}`} className="eflow-wf-advisor-card is-error">
              <div className="eflow-wf-advisor-card__top">
                <span className="eflow-wf-pill eflow-wf-pill--negative">Blocking Error</span>
                {err.nodeId && (
                  <button
                    type="button"
                    className="eflow-wf-link-btn"
                    onClick={() => onFocusNode(err.nodeId!)}
                  >
                    Focus
                  </button>
                )}
              </div>
              <p className="text-[12px] text-[var(--eflow-text)]">{err.message}</p>
            </div>
          ))}

          {/* Advisor Findings */}
          {health.findings.length === 0 && validation.errors.length === 0 ? (
            <div className="eflow-wf-advisor-empty">
              <CheckCircle2 className="h-5 w-5 text-[var(--eflow-positive-text)]" aria-hidden="true" />
              <div>
                <strong>This flow is sharp.</strong>
                <p>
                  Every stage has a clear LEDIPO role, valid transitions, revision handling, and SLA
                  tracking.
                </p>
              </div>
            </div>
          ) : (
            health.findings.map((finding) => {
              const badge = categoryBadge(finding.category);
              return (
                <div key={finding.id} className="eflow-wf-advisor-card">
                  <div className="eflow-wf-advisor-card__top">
                    <span className={`eflow-wf-pill ${badge.cls}`}>{badge.label}</span>
                    {finding.nodeId && (
                      <button
                        type="button"
                        className="eflow-wf-link-btn"
                        onClick={() => onFocusNode(finding.nodeId!)}
                      >
                        Focus
                      </button>
                    )}
                  </div>
                  <strong className="text-[12.5px] text-[var(--eflow-text)]">
                    {finding.title}
                  </strong>
                  <p className="text-[12px] leading-relaxed text-[var(--eflow-text-secondary)]">
                    {finding.detail}
                  </p>
                  {finding.quickFix && (
                    <div className="pt-1">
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
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ── TAB 2: WATCH HOW IT WORKS (LIVE ANIMATED MOUSE WALKTHROUGH) ── */}
      {activeTab === "watch" && (
        <div className="eflow-wf-helper__body">
          <div className="eflow-wf-demo-scenes" role="group" aria-label="Walkthrough scenes">
            {DEMO_SCENES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`eflow-wf-demo-scene-btn ${scene === item.id ? "is-active" : ""}`}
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
            <div className="flex items-center justify-between gap-2">
              <strong className="text-[12.5px] text-[var(--eflow-text)]">
                {activeSceneMeta.title}
              </strong>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="eflow-wf-dock__btn"
                  title={playing ? "Pause animation" : "Play animation"}
                  aria-label={playing ? "Pause animation" : "Play animation"}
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
            </div>

            <AnimatedWorkflowDemoStage scene={scene} phase={phase} />

            {/* Step scrubber dots */}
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
                <Lightbulb className="h-3 w-3 shrink-0 text-[var(--eflow-primary)]" aria-hidden="true" />
                <span>{q}</span>
              </button>
            ))}
          </div>

          <div className="eflow-wf-helper-chat" aria-live="polite">
            {chatHistory.length === 0 ? (
              <div className="eflow-wf-advisor-card">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--eflow-text)]">
                  <HelpCircle className="h-3.5 w-3.5 text-[var(--eflow-primary)]" />
                  Live LEDIPO Flow Assistant
                </div>
                <p className="text-[12px] leading-relaxed text-[var(--eflow-text-secondary)]">
                  Ask me anything about <strong>{context.blueprintName}</strong> — why Publish is
                  locked, whether any block is useless, how Project/Task/Subtask Leads work, or how
                  to connect stages.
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
                            {act.kind === "watch_demo" && <Play className="h-3 w-3" />}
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
                placeholder="Ask e.g. Is my flow weird?"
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

      {/* Compact Shortcuts Footer */}
      <div className="eflow-wf-helper__foot">
        <span>Ctrl+Z Undo</span>
        <span>·</span>
        <span>Ctrl+S Save</span>
        <span>·</span>
        <span>0 Fit</span>
        <span>·</span>
        <span>Del Remove</span>
      </div>
    </aside>
  );
}
