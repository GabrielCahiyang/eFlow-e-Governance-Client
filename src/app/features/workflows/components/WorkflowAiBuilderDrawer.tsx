import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GitBranch,
  Loader2,
  Lock,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Users,
  X,
} from "lucide-react";
import { BoundedTextarea } from "../../../components/ui/BoundedInput";
import { Button } from "../../../components/ui/button";
import { formatManilaInstant } from "../../../shared/calendarDisplay";
import { formatPeso } from "../../../shared/currency";
import {
  isAiProviderConfigError,
  isAiQuotaError,
  isAiRateLimitError,
  isAiUpstreamUnavailableError,
} from "../../ai/services/geminiEdgeClient";
import { useAiRuntimeStatus } from "../../ai/hooks/useAiRuntimeStatus";
import {
  WORKFLOW_ACTION_HOOK_OPTIONS,
  getProjectSubRoleMeta,
  getWorkflowEntityCapabilities,
  isMonetaryWorkflowEntityType,
  isProjectSubRoleKey,
  type WorkflowEdgeRecord,
  type WorkflowLayoutDirection,
  type WorkflowNodeRecord,
  type WorkflowStaffMember,
} from "../types";
import { formatSlaCompact, resolveStaffForNode } from "../engine/graphValidator";
import {
  WORKFLOW_AI_PROMPT_MAX_LENGTH,
  buildAllowedWorkflowRoles,
  getEntityLabel,
  getEntityStarterPrompts,
  type AiWorkflowCompiledResult,
  type WorkflowAiBudgetMonetaryLock,
} from "../engine/workflowAiCompiler";
import {
  requestWorkflowAiBuild,
  type WorkflowAiBuildOutcome,
  type WorkflowAiChatTurn,
} from "../services/workflowAiService";

export interface WorkflowAiBuilderDrawerProps {
  open: boolean;
  blueprintId: string;
  blueprintName: string;
  entityType: string;
  versionId: string;
  isDraft: boolean;
  existingDraftVersionNumber?: number | null;
  direction: WorkflowLayoutDirection;
  assignableRoles: ReadonlyArray<{ key: string; label: string; description?: string }>;
  staff: readonly WorkflowStaffMember[];
  currentNodes: readonly WorkflowNodeRecord[];
  currentEdges: readonly WorkflowEdgeRecord[];
  budgetMonetaryLock?: WorkflowAiBudgetMonetaryLock;
  applying?: boolean;
  onClose: () => void;
  onApplyToDraft: (nodes: WorkflowNodeRecord[], edges: WorkflowEdgeRecord[]) => void;
  onCreateOrOpenDraftAndApply: (
    nodes: WorkflowNodeRecord[],
    edges: WorkflowEdgeRecord[],
  ) => Promise<boolean> | void;
}

interface DrawerEntry {
  id: string;
  prompt: string;
  timestampIso: string;
  outcome?: WorkflowAiBuildOutcome;
  error?: {
    title: string;
    message: string;
    resetHint?: string;
    tone: "error" | "warning";
  };
}

function classifyDrawerError(error: unknown): NonNullable<DrawerEntry["error"]> {
  if (isAiQuotaError(error)) {
    const resetLabel = error.detail.resetAtUtc
      ? formatManilaInstant(error.detail.resetAtUtc)
      : error.detail.resetAtManila;
    return {
      title: "Gemini daily usage limit reached",
      message: error.message,
      resetHint: resetLabel ? `Resets at ${resetLabel} (PH time).` : undefined,
      tone: "error",
    };
  }
  if (isAiRateLimitError(error)) {
    return {
      title: "Gemini rate limit reached",
      message: error.message,
      resetHint: `Wait ~${error.retryAfterSec}s before retrying, or switch to Local AI in System & Maintenance → AI Engine.`,
      tone: "warning",
    };
  }
  if (isAiProviderConfigError(error)) {
    return {
      title: "AI Engine configuration required",
      message: error.message,
      tone: "error",
    };
  }
  if (isAiUpstreamUnavailableError(error)) {
    return {
      title: "AI provider temporarily unavailable",
      message: error.message,
      tone: "warning",
    };
  }
  return {
    title: "Could not build approval flow",
    message:
      error instanceof Error && error.message.trim()
        ? error.message
        : "An unexpected error occurred while contacting the AI Engine.",
    tone: "error",
  };
}

export function WorkflowAiBuilderDrawer({
  open,
  blueprintId,
  blueprintName,
  entityType,
  versionId,
  isDraft,
  existingDraftVersionNumber,
  direction,
  assignableRoles,
  staff,
  currentNodes,
  currentEdges,
  budgetMonetaryLock,
  applying = false,
  onClose,
  onApplyToDraft,
  onCreateOrOpenDraftAndApply,
}: WorkflowAiBuilderDrawerProps) {
  const aiRuntime = useAiRuntimeStatus();
  const [entries, setEntries] = useState<DrawerEntry[]>([]);
  const [promptInput, setPromptInput] = useState("");
  const [inputError, setInputError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [rolesExpanded, setRolesExpanded] = useState(false);
  const [appliedEntryId, setAppliedEntryId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const validRoles = useMemo(
    () => buildAllowedWorkflowRoles(entityType, assignableRoles, staff),
    [entityType, assignableRoles, staff],
  );
  const roleLabelByKey = useMemo(() => {
    const map: Record<string, string> = {};
    for (const r of validRoles) map[r.key] = r.label;
    return map;
  }, [validRoles]);
  const isMonetaryFlow = isMonetaryWorkflowEntityType(entityType);
  const monetaryLocked = Boolean(isMonetaryFlow && budgetMonetaryLock?.locked);
  const starterPrompts = useMemo(
    () => getEntityStarterPrompts(entityType, { budgetMonetaryLock }),
    [entityType, budgetMonetaryLock],
  );
  const entityLabel = useMemo(() => getEntityLabel(entityType), [entityType]);
  const caps = useMemo(() => getWorkflowEntityCapabilities(entityType), [entityType]);

  // Hard isolation: switching blueprints aborts in-flight AI work and clears thread/previews
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setEntries([]);
    setPromptInput("");
    setInputError(undefined);
    setAppliedEntryId(null);
  }, [blueprintId]);

  // Abort on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [entries.length, busy, open]);

  if (!open) return null;

  const buildHistoryForNextTurn = (existing: readonly DrawerEntry[]): WorkflowAiChatTurn[] => {
    const turns: WorkflowAiChatTurn[] = [];
    for (const item of existing.slice(-6)) {
      turns.push({ role: "user", content: item.prompt });
      if (item.outcome) {
        turns.push({
          role: "assistant",
          content: item.outcome.result.assistantMessage,
        });
      }
    }
    return turns;
  };

  const handleSubmitPrompt = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      setInputError("Describe the approval roles, steps, or edits you want first.");
      return;
    }
    if (trimmed.length > WORKFLOW_AI_PROMPT_MAX_LENGTH) {
      setInputError(
        `Maximum ${WORKFLOW_AI_PROMPT_MAX_LENGTH.toLocaleString("en-US")} characters allowed.`,
      );
      return;
    }
    if (busy) return;

    setInputError(undefined);
    setPromptInput("");

    const entryId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const priorHistory = buildHistoryForNextTurn(entries);

    setEntries((prev) => [
      ...prev,
      { id: entryId, prompt: trimmed, timestampIso: nowIso },
    ]);

    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);

    try {
      const outcome = await requestWorkflowAiBuild({
        entityType,
        blueprintName,
        versionId,
        direction,
        prompt: trimmed,
        history: priorHistory,
        assignableRoles,
        staff,
        currentNodes,
        currentEdges,
        budgetMonetaryLock,
        signal: controller.signal,
      });

      setEntries((prev) =>
        prev.map((item) => (item.id === entryId ? { ...item, outcome } : item)),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        setEntries((prev) => prev.filter((item) => item.id !== entryId));
      } else {
        setEntries((prev) =>
          prev.map((item) =>
            item.id === entryId
              ? { ...item, error: classifyDrawerError(error) }
              : item,
          ),
        );
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setBusy(false);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
  };

  const handleReset = () => {
    handleCancel();
    setEntries([]);
    setPromptInput("");
    setInputError(undefined);
    setAppliedEntryId(null);
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void handleSubmitPrompt(promptInput);
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSubmitPrompt(promptInput);
    }
  };

  const handleApplyPreview = async (
    entryId: string,
    result: Extract<AiWorkflowCompiledResult, { status: "ready" }>,
  ) => {
    if (applying) return;
    if (isDraft) {
      onApplyToDraft(result.nodes, result.edges);
      setAppliedEntryId(entryId);
      return;
    }
    const ok = await onCreateOrOpenDraftAndApply(result.nodes, result.edges);
    if (ok !== false) {
      setAppliedEntryId(entryId);
    }
  };

  const providerBadgeLabel =
    aiRuntime.provider === "gemini" ? "Gemini Cloud" : "Local AI";

  return (
    <aside
      className="eflow-wf-helper eflow-wf-ai-drawer"
      aria-label="AI Approval Flow Builder"
    >
      {/* Header */}
      <div className="eflow-wf-helper__head">
        <div className="flex items-center gap-2 min-w-0">
          <span className="eflow-wf-helper__badge" aria-hidden="true">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h4 className="m-0 text-[13.5px] font-semibold text-[var(--eflow-text)] truncate">
                AI Flow Builder
              </h4>
              <span className="eflow-wf-ai-provider-pill">{providerBadgeLabel}</span>
            </div>
            <p className="m-0 text-[11px] text-[var(--eflow-text-muted)] truncate">
              {blueprintName} · {entityLabel}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)] disabled:opacity-40"
            title="Start a new conversation"
            aria-label="Reset AI builder conversation"
            disabled={entries.length === 0 && !busy}
            onClick={handleReset}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
            aria-label="Close AI Flow Builder"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Collapsible Grounded Role Catalog Strip */}
      <div className="eflow-wf-ai-context">
        <button
          type="button"
          className="eflow-wf-ai-context__toggle"
          aria-expanded={rolesExpanded}
          onClick={() => setRolesExpanded((v) => !v)}
        >
          <span className="flex items-center gap-1.5">
            <Users className="h-3 w-3 text-[var(--eflow-primary)]" aria-hidden="true" />
            <span>
              Valid roles for this flow ({validRoles.length})
            </span>
          </span>
          {rolesExpanded ? (
            <ChevronUp className="h-3.5 w-3.5 text-[var(--eflow-text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--eflow-text-muted)]" />
          )}
        </button>
        {rolesExpanded && (
          <div className="eflow-wf-ai-context__body">
            <div className="eflow-wf-ai-role-pills">
              {validRoles.map((role) => (
                <span
                  key={role.key}
                  className={`eflow-wf-ai-role-pill ${
                    role.kind !== "subrole" && role.activeCount === 0
                      ? "eflow-wf-ai-role-pill--empty"
                      : ""
                  }`}
                  title={
                    role.kind === "subrole"
                      ? role.description || "Dynamic work hierarchy lead"
                      : `${role.activeCount ?? 0} active staff assigned`
                  }
                >
                  <span>{role.label}</span>
                  <span className="eflow-wf-ai-role-pill__count tabular-nums">
                    {role.kind === "subrole" ? "auto" : role.activeCount ?? 0}
                  </span>
                </span>
              ))}
            </div>
            <div className="eflow-wf-ai-caps-line">
              <span>
                {monetaryLocked
                  ? `₱ Thresholds locked (FY ${budgetMonetaryLock?.fiscalYear ?? new Date().getFullYear()})`
                  : caps.allowAmountCheck
                    ? entityType === "office_petty_cash"
                      ? `₱ Amount Checks (max ${formatPeso(budgetMonetaryLock?.officePettyCashCap ?? 30000)})`
                      : "₱ Amount Checks allowed"
                    : "No ₱ Amount Checks"}
              </span>
              <span>·</span>
              <span>{caps.allowRejection ? "Send back & Reject" : "Send back only"}</span>
            </div>
          </div>
        )}
      </div>

      {/* Inline Rule 6 Office Budget Lock Hint */}
      {monetaryLocked && (
        <div className="eflow-wf-ai-lock-hint" role="status">
          <Lock className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0 leading-snug">
            <strong className="font-semibold">
              FY {budgetMonetaryLock?.fiscalYear ?? new Date().getFullYear()} Office Budget is locked:
            </strong>{" "}
            AI can adjust approver roles, stages, and SLAs, but cannot add, remove, or modify ₱
            thresholds.
          </div>
        </div>
      )}

      {/* Conversation & Preview Feed */}
      <div className="eflow-wf-helper__body eflow-wf-ai-body">
        <div className="eflow-wf-ai-feed" aria-live="polite">
          {entries.length === 0 ? (
            <div className="flex flex-col gap-2.5">
              <div className="eflow-wf-advisor-card">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--eflow-text)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--eflow-primary)]" />
                  Strict Verified Flow Architect
                </div>
                <p className="m-0 text-[11.5px] leading-relaxed text-[var(--eflow-text-secondary)]">
                  Tell me the approval roles, order, SLAs, or peso rules you want — or ask to edit
                  the current flow. I only use <strong>real eFlow roles</strong>, prove every route
                  before preview, and never auto-publish.
                </p>
              </div>

              <div className="eflow-wf-ai-starters">
                <span className="eflow-wf-section-eyebrow">Try an example</span>
                {starterPrompts.map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    className="eflow-wf-helper-chip"
                    disabled={busy}
                    onClick={() => void handleSubmitPrompt(sample)}
                  >
                    <Sparkles
                      className="h-3 w-3 shrink-0 text-[var(--eflow-primary)]"
                      aria-hidden="true"
                    />
                    <span>{sample}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            entries.map((entry) => {
              const res = entry.outcome?.result;
              return (
                <div key={entry.id} className="flex flex-col gap-2">
                  {/* User prompt */}
                  <div className="eflow-wf-chat-q">{entry.prompt}</div>

                  {/* Error state */}
                  {entry.error && (
                    <div
                      className={`eflow-wf-ai-card ${
                        entry.error.tone === "error"
                          ? "eflow-wf-ai-card--error"
                          : "eflow-wf-ai-card--warning"
                      }`}
                      role="alert"
                    >
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <strong className="block text-[12px]">{entry.error.title}</strong>
                          <p className="m-0 mt-0.5 text-[11.5px] leading-relaxed">
                            {entry.error.message}
                          </p>
                          {entry.error.resetHint && (
                            <p className="m-0 mt-1 text-[11px] opacity-90">
                              {entry.error.resetHint}
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Strict Refusal / Clarification Card */}
                  {res && res.status === "needs_clarification" && (
                    <div className="eflow-wf-ai-card eflow-wf-ai-card--warning" role="status">
                      <div className="flex items-start gap-2">
                        <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                        <div className="min-w-0 flex-1 flex flex-col gap-2">
                          <div>
                            <strong className="block text-[12px]">
                              Clarification required before building
                            </strong>
                            <p className="m-0 mt-0.5 text-[11.5px] leading-relaxed">
                              {res.assistantMessage}
                            </p>
                          </div>

                          {res.clarifications.length > 1 && (
                            <ul className="m-0 pl-4 flex flex-col gap-1 text-[11px] leading-snug">
                              {res.clarifications.slice(1).map((c, idx) => (
                                <li key={`${c.code}-${idx}`}>{c.message}</li>
                              ))}
                            </ul>
                          )}

                          {/* Existing-role quick-reply chips (ZERO role creation shortcuts) */}
                          {(() => {
                            const quickReplies = Array.from(
                              new Set(
                                res.clarifications.flatMap((c) => c.quickReplies || []),
                              ),
                            ).slice(0, 4);
                            if (quickReplies.length === 0) return null;
                            return (
                              <div className="flex flex-wrap gap-1.5 pt-0.5">
                                {quickReplies.map((reply) => (
                                  <button
                                    key={reply}
                                    type="button"
                                    className="eflow-wf-helper-action-btn"
                                    disabled={busy}
                                    onClick={() => void handleSubmitPrompt(reply)}
                                  >
                                    {reply}
                                  </button>
                                ))}
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Validated Preview Card */}
                  {res && res.status === "ready" && (
                    <div className="eflow-wf-ai-preview">
                      <div className="eflow-wf-ai-preview__top">
                        <span className="eflow-wf-pill eflow-wf-pill--positive">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          Verified · 0 errors
                        </span>
                        <span
                          className={`eflow-wf-pill tabular-nums ${
                            res.health.score >= 85
                              ? "eflow-wf-pill--positive"
                              : res.health.score >= 65
                                ? "eflow-wf-pill--warning"
                                : "eflow-wf-pill--negative"
                          }`}
                        >
                          Health {res.health.score}/100
                        </span>
                        {entry.outcome && (
                          <span className="ml-auto text-[10.5px] text-[var(--eflow-text-muted)]">
                            {entry.outcome.modelLabel}
                            {entry.outcome.repaired ? " · auto-repaired" : ""}
                          </span>
                        )}
                      </div>

                      <p className="m-0 text-[12px] leading-relaxed text-[var(--eflow-text)]">
                        {res.assistantMessage}
                      </p>

                      {/* Before -> After Diff */}
                      {res.diff.length > 0 && (
                        <div className="eflow-wf-ai-section">
                          <span className="eflow-wf-section-eyebrow">Changes vs current canvas</span>
                          <div className="eflow-wf-ai-diff-list">
                            {res.diff.map((d, i) => (
                              <div
                                key={i}
                                className={`eflow-wf-ai-diff eflow-wf-ai-diff--${d.kind}`}
                              >
                                <span className="eflow-wf-ai-diff__tag">
                                  {d.kind === "added" ? "+" : d.kind === "removed" ? "−" : "~"}
                                </span>
                                <span>{d.text}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Compiled Stages Summary */}
                      <div className="eflow-wf-ai-section">
                        <span className="eflow-wf-section-eyebrow">Flow stages</span>
                        <div className="eflow-wf-ai-stage-list">
                          {res.nodes
                            .filter(
                              (n) =>
                                n.nodeType === "condition_gateway" || n.nodeType === "role_step",
                            )
                            .map((node, idx) => {
                              if (node.nodeType === "condition_gateway") {
                                const amt = Number(node.configJson?.value || 0);
                                const op = String(node.configJson?.op || "gte");
                                const opSym =
                                  op === "gt" ? ">" : op === "lt" ? "<" : op === "lte" ? "≤" : "≥";
                                return (
                                  <div key={node.id} className="eflow-wf-ai-stage">
                                    <GitBranch
                                      className="h-3.5 w-3.5 shrink-0 text-[var(--eflow-primary)]"
                                      aria-hidden="true"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="text-[11.5px] font-semibold text-[var(--eflow-text)] truncate">
                                        {node.label}
                                      </div>
                                      <div className="text-[10.5px] text-[var(--eflow-text-muted)] tabular-nums">
                                        Amount {opSym} {formatPeso(amt)} vs Otherwise
                                      </div>
                                    </div>
                                  </div>
                                );
                              }

                              const isSub = isProjectSubRoleKey(node.targetRoleKey);
                              const subMeta = isSub ? getProjectSubRoleMeta(node.targetRoleKey) : null;
                              const rLabel =
                                subMeta?.label ||
                                (node.targetRoleKey
                                  ? roleLabelByKey[node.targetRoleKey] || node.targetRoleKey
                                  : "Unassigned");
                              const count = isSub
                                ? null
                                : resolveStaffForNode(node, staff, null).length;
                              const sla = formatSlaCompact(node.slaHours);

                              return (
                                <div key={node.id} className="eflow-wf-ai-stage">
                                  <span className="eflow-wf-ai-stage__num tabular-nums">
                                    {idx + 1}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[11.5px] font-semibold text-[var(--eflow-text)] truncate">
                                      {node.label}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--eflow-text-muted)]">
                                      <span className="font-medium text-[var(--eflow-text-secondary)]">
                                        {rLabel}
                                      </span>
                                      <span>·</span>
                                      <span
                                        className={
                                          count === 0
                                            ? "font-semibold text-[var(--eflow-warning-text)]"
                                            : "tabular-nums"
                                        }
                                      >
                                        {isSub ? "Dynamic lead" : `${count} active staff`}
                                      </span>
                                      {sla && (
                                        <>
                                          <span>·</span>
                                          <span className="tabular-nums">SLA {sla}</span>
                                        </>
                                      )}
                                      {node.approvalPolicy === "all_in_scope" && (
                                        <>
                                          <span>·</span>
                                          <span>All Eligible</span>
                                        </>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                        </div>

                        {/* Outcome / Hook / Revision summary */}
                        {(() => {
                          const approvedNode = res.nodes.find(
                            (n) => n.nodeType === "terminal_approved",
                          );
                          const hasReject = res.nodes.some(
                            (n) => n.nodeType === "terminal_rejected",
                          );
                          const hasSendBack = res.edges.some(
                            (e) => e.edgeType === "return_for_revision",
                          );
                          return (
                            <div className="eflow-wf-ai-meta-tags">
                              {approvedNode && (
                                <span className="eflow-wf-ai-meta-tag">
                                  Hook:{" "}
                                  {WORKFLOW_ACTION_HOOK_OPTIONS.find(
                                    (opt) => opt.value === (approvedNode.actionHook || ""),
                                  )?.label || "None"}
                                </span>
                              )}
                              {hasSendBack && (
                                <span className="eflow-wf-ai-meta-tag">Send back enabled</span>
                              )}
                              {hasReject && (
                                <span className="eflow-wf-ai-meta-tag">Rejection enabled</span>
                              )}
                            </div>
                          );
                        })()}
                      </div>

                      {/* Automated Route Simulation Proofs */}
                      {res.routeProofs.length > 0 && (
                        <div className="eflow-wf-ai-section">
                          <span className="eflow-wf-section-eyebrow">Simulated route proof</span>
                          <div className="eflow-wf-ai-proofs">
                            {res.routeProofs.map((proof, idx) => (
                              <div key={idx} className="eflow-wf-ai-proof">
                                <span className="eflow-wf-ai-proof__label tabular-nums">
                                  {proof.scenarioLabel}
                                </span>
                                <span className="eflow-wf-ai-proof__path">
                                  {proof.stepsSummary.join(" → ")}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Advisories (0-staff, SoD deadlock, Accounting SoD, etc.) */}
                      {res.advisories.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          {res.advisories.map((adv, idx) => (
                            <div
                              key={idx}
                              className={`eflow-wf-ai-advisory ${
                                adv.severity === "warning"
                                  ? "eflow-wf-ai-advisory--warning"
                                  : "eflow-wf-ai-advisory--info"
                              }`}
                            >
                              <AlertTriangle
                                className="h-3.5 w-3.5 shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                              <div className="min-w-0 flex-1">
                                <strong className="block text-[11px]">{adv.title}</strong>
                                <p className="m-0 text-[11px] leading-snug opacity-90">
                                  {adv.detail}
                                </p>
                                {adv.quickReply && (
                                  <button
                                    type="button"
                                    className="eflow-wf-helper-action-btn mt-1.5"
                                    disabled={busy}
                                    onClick={() => void handleSubmitPrompt(adv.quickReply!)}
                                  >
                                    {adv.quickReply}
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Safe Preview-First Apply Action */}
                      <div className="eflow-wf-ai-preview__foot">
                        <Button
                          type="button"
                          size="sm"
                          className="w-full"
                          disabled={busy || applying}
                          pending={applying}
                          onClick={() => void handleApplyPreview(entry.id, res)}
                        >
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          {appliedEntryId === entry.id
                            ? "Re-apply to Draft Canvas"
                            : isDraft
                              ? "Apply to Draft Canvas"
                              : existingDraftVersionNumber
                                ? `Open Draft (v${existingDraftVersionNumber}) & Apply`
                                : "Create Draft & Apply"}
                        </Button>
                        <span className="text-[10.5px] text-[var(--eflow-text-muted)] text-center">
                          {appliedEntryId === entry.id
                            ? "Applied to draft · Press Ctrl+Z anytime to undo · Click Save Draft / Publish when ready."
                            : "Preview only · Undo anytime with Ctrl+Z · Never auto-publishes."}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}

          {busy && (
            <div className="eflow-wf-ai-loading" role="status" aria-live="polite">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--eflow-primary)] shrink-0" />
              <span className="flex-1 text-[11.5px] text-[var(--eflow-text-secondary)]">
                Validating roles, rules & route proofs…
              </span>
              <button
                type="button"
                className="eflow-wf-link-btn inline-flex items-center gap-1"
                onClick={handleCancel}
              >
                <Square className="h-2.5 w-2.5" aria-hidden="true" />
                Cancel
              </button>
            </div>
          )}

          <div ref={endRef} />
        </div>

        {/* Bounded Prompt Composer */}
        <form className="eflow-wf-ai-form" onSubmit={handleFormSubmit}>
          <BoundedTextarea
            id="wf-ai-builder-prompt"
            aria-label="Describe the approval flow you want to build or modify"
            rows={3}
            value={promptInput}
            maxLength={WORKFLOW_AI_PROMPT_MAX_LENGTH}
            error={inputError}
            disabled={busy}
            placeholder={
              monetaryLocked
                ? "Describe role, stage, or SLA changes (₱ thresholds are locked while Office Budget is locked)…"
                : caps.allowAmountCheck
                  ? "Describe roles, ₱ thresholds, SLAs, or edits (Enter to send, Shift+Enter for new line)…"
                  : "Describe approver roles, review order, SLAs, or edits (Enter to send)…"
            }
            className="eflow-wf-ai-textarea"
            onChange={(e) => {
              setPromptInput(e.target.value);
              if (inputError) setInputError(undefined);
            }}
            onKeyDown={handleTextareaKeyDown}
          />
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[10.5px] text-[var(--eflow-text-muted)]">
              Enter to send · Shift+Enter newline
            </span>
            <Button
              type="submit"
              size="sm"
              disabled={busy || !promptInput.trim()}
              pending={busy}
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              Generate
            </Button>
          </div>
        </form>
      </div>
    </aside>
  );
}
