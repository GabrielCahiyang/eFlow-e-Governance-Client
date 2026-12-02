import "../workflows.css";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, Clock3, Plus, Users, X } from "lucide-react";
import { supabase } from "../../../../lib/supabase";
import { Button } from "../../../components/ui/button";
import { BoundedTextInput } from "../../../components/ui/BoundedInput";
import { MoneyInput } from "../../../components/ui/MoneyInput";
import { useToast } from "../../../components/ui/Toast";
import { useAuth } from "../../../contexts/AuthContext";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import { formatPeso } from "../../../shared/currency";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { isAdminRole } from "../../../shared/roles";
import { readableUiError } from "../../../shared/userFacingError";
import { useRoleCatalog } from "../../permissions";
import {
  WORKFLOWS_CHANGED_EVENT,
  fetchMyPendingWorkflowApprovals,
  fetchMySubmittedWorkflowInstances,
  fetchWorkflowBlueprints,
  fetchWorkflowInstanceDetail,
  startWorkflowInstance,
} from "../services/workflowService";
import {
  WORKFLOW_ENTITY_TYPE_OPTIONS,
  WORKFLOW_PROJECT_SUBROLES,
  getWorkflowEntityCapabilities,
  type PendingWorkflowApproval,
  type WorkflowBlueprint,
  type WorkflowInstanceDetail,
  type WorkflowInstanceStatus,
} from "../types";
import { WorkflowActionBar } from "./WorkflowActionBar";
import { WorkflowProgressTracker } from "./WorkflowProgressTracker";

/**
 * Unified Pending Approvals Queue for Inbox -> Needs action.
 * Any user holding a built-in OR admin-created custom role automatically
 * receives every item routed to their role step and can inspect + decide inline.
 */
export function WorkflowPendingApprovalsPanel({
  onPendingChange,
}: {
  onPendingChange?: (count: number) => void;
}) {
  const { userProfile } = useAuth();
  const { toast } = useToast();
  const { roleCatalog } = useRoleCatalog();

  const userId = userProfile?.id || "";
  const isAdmin = isAdminRole(userProfile?.role);

  const [pending, setPending] = useState<PendingWorkflowApproval[]>([]);
  const [returnedMine, setReturnedMine] = useState<
    Array<{
      id: string;
      workflowName: string;
      entityTitle: string;
      status: WorkflowInstanceStatus;
      startedAt: string;
      contextSnapshot: Record<string, unknown>;
    }>
  >([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<Record<string, WorkflowInstanceDetail>>({});
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  // Quick launcher to route a new request through any published flow
  const [startOpen, setStartOpen] = useState(false);
  const [publishedBlueprints, setPublishedBlueprints] = useState<WorkflowBlueprint[]>([]);
  const [selectedFlowKey, setSelectedFlowKey] = useState("");
  const [requestTitle, setRequestTitle] = useState("");
  const [requestAmountRaw, setRequestAmountRaw] = useState("");
  const [submittingNew, setSubmittingNew] = useState(false);

  const roleLabels = useMemo(() => {
    const map: Record<string, string> = {};
    for (const r of WORKFLOW_PROJECT_SUBROLES) map[r.key] = r.label;
    for (const r of roleCatalog) map[r.key] = r.label;
    return map;
  }, [roleCatalog]);

  const entityLabels = useMemo(() => {
    const map: Record<string, string> = {};
    for (const opt of WORKFLOW_ENTITY_TYPE_OPTIONS) map[opt.value] = opt.label;
    return map;
  }, []);

  const refresh = useCallback(async () => {
    if (!userId || isAdmin) {
      setPending([]);
      setReturnedMine([]);
      return;
    }
    try {
      const [queue, mine, blueprints] = await Promise.all([
        fetchMyPendingWorkflowApprovals(),
        fetchMySubmittedWorkflowInstances(userId),
        fetchWorkflowBlueprints(),
      ]);
      setPending(queue);
      setReturnedMine(mine.filter((item) => item.status === "returned"));
      setPublishedBlueprints(
        blueprints.filter(
          (bp) =>
            bp.entityType === "general_request" &&
            bp.versions.some((v) => v.status === "published"),
        ),
      );
    } catch {
      // Keep UI quiet on background refresh failure
    }
  }, [userId, isAdmin]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    onPendingChange?.(pending.length + returnedMine.length);
  }, [pending.length, returnedMine.length, onPendingChange]);

  useEffect(() => {
    if (!userId || isAdmin) return;
    const onChanged = () => void refresh();
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, onChanged);

    const channel =
      typeof (supabase as any)?.channel === "function"
        ? (supabase as any)
            .channel(`wf-inbox:${userId}:${crypto.randomUUID()}`)
            .on(
              "postgres_changes",
              { event: "*", schema: "public", table: "workflow_active_tokens" },
              onChanged,
            )
            .on(
              "postgres_changes",
              { event: "*", schema: "public", table: "workflow_instances" },
              onChanged,
            )
            .subscribe()
        : null;

    return () => {
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, onChanged);
      if (channel && typeof (supabase as any)?.removeChannel === "function") {
        void (supabase as any).removeChannel(channel);
      }
    };
  }, [userId, isAdmin, refresh]);

  const toggleExpand = async (instanceId: string) => {
    if (expandedId === instanceId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(instanceId);
    setLoadingDetailId(instanceId);
    try {
      const detail = await fetchWorkflowInstanceDetail(instanceId);
      if (detail) {
        setDetailsById((prev) => ({ ...prev, [instanceId]: detail }));
      }
    } catch (error) {
      toast(readableUiError(error, "Could not load flow progress.", "read"), "error");
    } finally {
      setLoadingDetailId((cur) => (cur === instanceId ? null : cur));
    }
  };

  const openStartDialog = async () => {
    if (publishedBlueprints[0]) {
      setSelectedFlowKey(publishedBlueprints[0].workflowKey);
    }
    setStartOpen(true);
  };

  const handleStartSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedFlowKey || !requestTitle.trim() || submittingNew) return;
    const bp = publishedBlueprints.find((item) => item.workflowKey === selectedFlowKey);
    if (!bp) return;

    const amountVal = Number(requestAmountRaw);
    const context: Record<string, unknown> = {};
    if (requestAmountRaw.trim() !== "" && Number.isFinite(amountVal) && amountVal >= 0) {
      context.amount = amountVal;
    }

    setSubmittingNew(true);
    try {
      await startWorkflowInstance({
        workflowKey: bp.workflowKey,
        entityType: bp.entityType,
        entityId: crypto.randomUUID(),
        entityTitle: requestTitle.trim(),
        originOfficeId: userProfile?.org_id || null,
        context,
      });
      setStartOpen(false);
      setRequestTitle("");
      setRequestAmountRaw("");
      toast("Approval request routed.", "success");
      await refresh();
    } catch (error) {
      toast(readableUiError(error, "Could not submit request.", "write"), "error");
    } finally {
      setSubmittingNew(false);
    }
  };

  if (isAdmin || !userId) return null;

  const totalCount = pending.length + returnedMine.length;
  const hasCustomLaunchableFlows = publishedBlueprints.length > 0;
  if (totalCount === 0 && !hasCustomLaunchableFlows) return null;

  return (
    <section aria-label="Approval requests" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[15px] font-semibold text-[var(--eflow-text)]">
            Routed approvals
          </h2>
          {totalCount > 0 && (
            <span className="eflow-wf-pill eflow-wf-pill--info">{totalCount}</span>
          )}
        </div>

        {hasCustomLaunchableFlows && (
          <Button type="button" variant="outline" size="sm" onClick={() => void openStartDialog()}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New general request
          </Button>
        )}
      </div>

      {totalCount > 0 && (
        <div className="eflow-wf-queue">
          {pending.map((item) => {
            const expanded = expandedId === item.instanceId;
            const detail = detailsById[item.instanceId];
            const amount = Number(item.contextSnapshot?.amount);
            const hasAmount = Number.isFinite(amount) && amount > 0;
            const caps = getWorkflowEntityCapabilities(item.entityType);
            const flowModuleLabel = entityLabels[item.entityType] || item.workflowName;
            const dueMs = item.dueAt ? Date.parse(item.dueAt) : Number.NaN;
            const hasValidDue = Number.isFinite(dueMs);
            const isOverdue = hasValidDue && dueMs < Date.now();
            const dueDisplay = hasValidDue ? formatManilaDateTime(item.dueAt) : null;

            return (
              <article key={item.tokenId} className="eflow-wf-ticket">
                <div className="eflow-wf-ticket__top">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="eflow-wf-pill eflow-wf-pill--info">
                        {item.nodeLabel}
                      </span>
                      <span className="eflow-wf-pill eflow-wf-pill--neutral">
                        {flowModuleLabel} · v{item.versionNumber}
                      </span>
                      {item.approvalPolicy === "all_in_scope" && (
                        <span
                          className="eflow-wf-pill eflow-wf-pill--info tabular-nums"
                          title="All eligible officers in this stage must approve before advancing"
                        >
                          <Users className="h-3 w-3" aria-hidden="true" />
                          {item.approvalsRecorded ?? 0} of {item.approvalsRequired ?? 1} approved
                        </span>
                      )}
                      {hasAmount && (
                        <span className="eflow-wf-pill eflow-wf-pill--warning tabular-nums">
                          {formatPeso(amount)}
                        </span>
                      )}
                      {dueDisplay && (
                        <span
                          className={`eflow-wf-pill tabular-nums ${
                            isOverdue ? "eflow-wf-pill--negative" : "eflow-wf-pill--neutral"
                          }`}
                          title={`Target SLA due: ${dueDisplay} (PH time)`}
                        >
                          {isOverdue ? (
                            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Clock3 className="h-3 w-3" aria-hidden="true" />
                          )}
                          {isOverdue ? `Overdue · ${dueDisplay}` : `Due ${dueDisplay}`}
                        </span>
                      )}
                    </div>
                    <h3 className="text-[14px] font-semibold text-[var(--eflow-text)]">
                      {item.entityTitle}
                    </h3>
                    <div className="eflow-wf-ticket__meta">
                      {item.requesterName && <span>From {item.requesterName}</span>}
                      {item.officeName && <span>· {item.officeName}</span>}
                      <span>· {formatManilaDateTime(item.enteredAt)}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void toggleExpand(item.instanceId)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--eflow-text-secondary)] hover:bg-[var(--eflow-subtle)]"
                  >
                    {expanded ? "Hide details" : "Inspect"}
                    {expanded ? (
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>

                {expanded && (
                  <div className="space-y-3 pt-1">
                    {loadingDetailId === item.instanceId && !detail ? (
                      <div className="text-[12px] text-[var(--eflow-text-muted)]">
                        Loading progress…
                      </div>
                    ) : detail ? (
                      <WorkflowProgressTracker detail={detail} roleLabels={roleLabels} />
                    ) : null}

                    <WorkflowActionBar
                      tokenId={item.tokenId}
                      instanceId={item.instanceId}
                      mode="decide"
                      canReturn={item.canReturn}
                      canReject={item.canReject && caps.allowRejection}
                      isRequester={item.requesterId === userId}
                      isAdmin={isAdmin}
                      onCompleted={async () => {
                        setExpandedId(null);
                        await refresh();
                      }}
                    />
                  </div>
                )}
              </article>
            );
          })}

          {returnedMine.map((item) => {
            const expanded = expandedId === item.id;
            const detail = detailsById[item.id];
            return (
              <article key={item.id} className="eflow-wf-ticket">
                <div className="eflow-wf-ticket__top">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="eflow-wf-pill eflow-wf-pill--warning">
                        Returned for changes
                      </span>
                      <span className="eflow-wf-pill eflow-wf-pill--neutral">
                        {item.workflowName}
                      </span>
                    </div>
                    <h3 className="text-[14px] font-semibold text-[var(--eflow-text)]">
                      {item.entityTitle}
                    </h3>
                    <div className="eflow-wf-ticket__meta">
                      <span>Submitted {formatManilaDateTime(item.startedAt)}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void toggleExpand(item.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--eflow-text-secondary)] hover:bg-[var(--eflow-subtle)]"
                  >
                    {expanded ? "Hide" : "Review & resubmit"}
                    {expanded ? (
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>

                {expanded && (
                  <div className="space-y-3 pt-1">
                    {detail && (
                      <WorkflowProgressTracker detail={detail} roleLabels={roleLabels} />
                    )}
                    {detail?.entityType === "general_request" ? (
                      <WorkflowActionBar
                        instanceId={item.id}
                        mode="resubmit"
                        isRequester
                        isAdmin={isAdmin}
                        onCompleted={async () => {
                          setExpandedId(null);
                          await refresh();
                        }}
                      />
                    ) : (
                      <p className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] px-3 py-2 text-[12px] text-[var(--eflow-text-secondary)]">
                        Update the work or request details in its workspace and submit again to restart this approval flow.
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {startOpen && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wf-start-title"
        >
          <form
            onSubmit={(e) => void handleStartSubmit(e)}
            className="w-full max-w-md rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] p-5 shadow-xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 id="wf-start-title" className="text-[15px] font-semibold">
                New approval request
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setStartOpen(false)}
                className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-start-flow">Approval flow</label>
              <select
                id="wf-start-flow"
                value={selectedFlowKey}
                onChange={(e) => setSelectedFlowKey(e.target.value)}
              >
                {publishedBlueprints.map((bp) => (
                  <option key={bp.workflowKey} value={bp.workflowKey}>
                    {bp.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-start-subject">Title</label>
              <BoundedTextInput
                id="wf-start-subject"
                value={requestTitle}
                maxLength={INPUT_LIMITS.TITLE}
                placeholder="e.g. Field Monitoring Cash Advance"
                required
                autoFocus
                onChange={(e) => setRequestTitle(e.target.value)}
              />
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-start-amount">Amount (₱, optional)</label>
              <MoneyInput
                id="wf-start-amount"
                value={requestAmountRaw}
                onValueChange={setRequestAmountRaw}
                min={0}
                max={INPUT_LIMITS.MONEY_MAX_LINE}
                placeholder="0.00"
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setStartOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                pending={submittingNew}
                disabled={!selectedFlowKey || requestTitle.trim().length < 2 || submittingNew}
              >
                Submit
              </Button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
