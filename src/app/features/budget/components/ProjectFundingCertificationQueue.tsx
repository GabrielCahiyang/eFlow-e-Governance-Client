import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Check, Clock3, ExternalLink, RefreshCw, RotateCcw, ShieldCheck, X } from "lucide-react";
import { supabase } from "../../../../lib/supabase";
import { AuthContext } from "../../../contexts/authContextValue";
import { isAdminRole } from "../../../shared/roles";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import {
  ActionBlockerGroup,
  type ActionBlockerItem,
} from "../../../components/ui/action-blockers";
import { Button } from "../../../components/ui/button";
import { DecisionModal } from "../../../components/ui/DecisionModal";
import { useToast } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { readableUiError } from "../../../shared/userFacingError";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import type { PendingFundingCertification } from "../../project-setup";
import type { WorkflowActiveEntityState } from "../../workflows/types";
import {
  advanceWorkflowToken,
  fetchActiveEntityStates,
  WORKFLOWS_CHANGED_EVENT,
} from "../../workflows/services/workflowService";
import { ApprovalStageBadgeButton } from "../../workflows/components/ApprovalJourneyStrip";
import { writeNavigationLocation } from "../../navigation";
import { useNotificationNavigationIntent } from "../../notifications";
import { peso } from "./budgetUi";

interface ProjectFundingCertificationQueueProps {
  orgId: string;
  focusProjectId?: string;
  focusRequestId?: string;
  onChanged?: () => Promise<void> | void;
}

export function ProjectFundingCertificationQueue({
  orgId,
  focusProjectId,
  focusRequestId,
  onChanged,
}: ProjectFundingCertificationQueueProps) {
  const auth = useContext(AuthContext);
  const isAdmin = isAdminRole(auth?.userProfile?.role);
  const [items, setItems] = useState<PendingFundingCertification[]>([]);
  const [workflowStates, setWorkflowStates] = useState<
    Record<string, WorkflowActiveEntityState>
  >({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [declineTarget, setDeclineTarget] = useState<{
    item: PendingFundingCertification;
    action: "return" | "reject";
  } | null>(null);
  const [declineReason, setDeclineReason] = useState("");
  const [intentFocus, setIntentFocus] = useState<{ projectId?: string; requestId?: string } | null>(null);
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  const inFlight = useRef(false);
  const { toast } = useToast();
  const confirmation = useConfirmation();

  useNotificationNavigationIntent(
    (intent) => intent.kind === "budget" && intent.financialRecordType === "project_funding",
    (intent) => {
      if (loading) return false;
      setIntentFocus({
        projectId: intent.projectId,
        requestId: intent.financialRecordId,
      });
      return true;
    },
    [loading],
  );

  const activeFocusRequestId = focusRequestId || intentFocus?.requestId;
  const activeFocusProjectId = focusProjectId || intentFocus?.projectId;

  const load = useCallback(async () => {
    if (!orgId) {
      setItems([]);
      setWorkflowStates({});
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: rpcError } = await supabase.rpc(
        "list_pending_project_funding_certifications",
        { p_org_id: orgId },
      );
      if (rpcError) throw rpcError;
      const rows = Array.isArray(data) ? (data as PendingFundingCertification[]) : [];
      setItems(rows);
      if (rows.length > 0) {
        const states = await fetchActiveEntityStates(
          "project_funding",
          rows.map((row) => row.id),
        ).catch(() => ({} as Record<string, WorkflowActiveEntityState>));
        setWorkflowStates(states);
      } else {
        setWorkflowStates({});
      }
    } catch (caught) {
      setError(readableUiError(caught, "Could not load project funding certification requests.", "read"));
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
    const onSetupUpdate = () => void load();
    window.addEventListener("eflow:project-setup", onSetupUpdate);
    window.addEventListener(WORKFLOWS_CHANGED_EVENT, onSetupUpdate);
    return () => {
      window.removeEventListener("eflow:project-setup", onSetupUpdate);
      window.removeEventListener(WORKFLOWS_CHANGED_EVENT, onSetupUpdate);
    };
  }, [load]);

  const itemIdsKey = useMemo(() => items.map((i) => i.id).join(","), [items]);
  useEffect(() => {
    if (loading || (!activeFocusRequestId && !activeFocusProjectId)) return;
    const matched = items.find(
      (item) =>
        (activeFocusRequestId && item.id === activeFocusRequestId) ||
        (activeFocusProjectId && item.projectId === activeFocusProjectId),
    );
    if (!matched) return;
    const node = cardRefs.current[matched.id];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeFocusProjectId, activeFocusRequestId, itemIdsKey, items, loading]);

  const decide = async (
    item: PendingFundingCertification,
    action: "approve" | "return" | "reject",
    reason: string,
  ) => {
    if (inFlight.current || busyId || isAdmin) return false;
    const wf = workflowStates[item.id];
    const tokenId = item.workflowTokenId || wf?.tokenId || null;
    const stageLabel = item.workflowStageLabel || wf?.nodeLabel || null;
    const roleLabel = item.workflowRoleLabel || wf?.targetRoleLabel || null;
    const isHeadStage = item.status === "pending";
    const approve = action === "approve";
    inFlight.current = true;
    setError("");
    setNotice("");
    try {
      if (approve) {
        const ok = await confirmation.confirm({
          title: stageLabel
            ? `Approve "${stageLabel}"?`
            : isHeadStage
              ? "Endorse project funding?"
              : "Certify and reserve funds?",
          description: tokenId
            ? `Approve ${peso.format(item.totalAmount)} for "${item.projectTitle}" at ${stageLabel || "current stage"}${roleLabel ? ` (${roleLabel})` : ""}. When all workflow approval steps finish, funds are reserved from the annual accounts.`
            : isHeadStage
              ? `Endorse ${peso.format(item.totalAmount)} for "${item.projectTitle}" and forward to Accounting Staff for certification.`
              : `Certify ${peso.format(item.totalAmount)} for "${item.projectTitle}" and reserve funds from the annual accounts.`,
          actionLabel:
            !isHeadStage && item.canCertify
              ? "Certify & reserve funds"
              : isHeadStage && item.canEndorse
                ? "Endorse for Accounting"
                : "Approve funding",
          tone: "approve",
        });
        if (!ok) return false;
      }
      setBusyId(item.id);
      if (tokenId) {
        await advanceWorkflowToken(tokenId, action, reason);
      } else {
        const rpcName = isHeadStage ? "decide_project_funding" : "certify_project_funding";
        const { error: rpcError } = await supabase.rpc(rpcName, {
          p_request: item.id,
          p_approve: approve,
          p_reason: reason,
        });
        if (rpcError) throw rpcError;
      }
      const noticeText =
        action === "return"
          ? `Returned funding request for "${item.projectTitle}" for revision.`
          : action === "reject"
            ? `Declined funding request for "${item.projectTitle}".`
            : tokenId
              ? `Recorded approval for "${item.projectTitle}" (${peso.format(item.totalAmount)}).`
              : isHeadStage
                ? `Endorsed ${peso.format(item.totalAmount)} for "${item.projectTitle}" and forwarded to Accounting Staff for certification.`
                : `Certified ${peso.format(item.totalAmount)} for "${item.projectTitle}". Funds are reserved and the project is now Waiting for activation.`;
      setNotice(noticeText);
      window.dispatchEvent(new Event("eflow:project-setup"));
      await load();
      await onChanged?.();
      toast(
        action === "return"
          ? "Project funding returned for revision."
          : action === "reject"
            ? "Project funding request declined."
            : !isHeadStage && item.canCertify
              ? "Project funding certified and reserved."
              : "Project funding approval saved.",
        approve ? "success" : "warning",
      );
      return true;
    } catch (caught) {
      const msg = readableUiError(caught, "Could not process funding approval.", "write");
      setError(msg);
      toast(msg, "error");
      return false;
    } finally {
      inFlight.current = false;
      setBusyId("");
    }
  };

  if (!loading && !error && items.length === 0 && !notice) {
    return null;
  }

  return (
    <section
      className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 space-y-3"
      aria-label="Project funding certifications"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-neutral-900">
            <ShieldCheck size={16} className="text-amber-700" aria-hidden="true" />
            Project funding approvals ({items.length})
          </h2>
          <p className="text-xs text-neutral-600">
            Funded projects stay Pending approval until all required Project Funding approval steps and certification pass, then move to Waiting for activation.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading || Boolean(busyId)}
          onClick={() => void load()}
        >
          <RefreshCw size={14} aria-hidden="true" className={loading ? "animate-spin" : undefined} />
          <span className="ml-1.5">Refresh</span>
        </Button>
      </div>

      {error && !declineTarget && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
          {notice}
        </p>
      )}

      {loading && items.length === 0 ? (
        <p role="status" className="text-xs text-neutral-600">
          Checking pending project funding requests…
        </p>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const pending = busyId === item.id;
            const wf = workflowStates[item.id];
            const tokenId = item.workflowTokenId || wf?.tokenId || null;
            const stageLabel = item.workflowStageLabel || wf?.nodeLabel || null;
            const roleLabel = item.workflowRoleLabel || wf?.targetRoleLabel || null;
            const dueAt = item.workflowDueAt || wf?.dueAt || null;
            const dueLabel = dueAt ? formatManilaDateTime(dueAt, "") : "";
            const showQuorum = Boolean(
              wf && wf.approvalPolicy === "all_in_scope" && wf.approvalsRequired > 1,
            );
            const isHeadStage = item.status === "pending";
            const canActViaWorkflow = Boolean(
              !isAdmin &&
                tokenId &&
                (item.canActWorkflow || wf?.canAct || item.canEndorse || item.canCertify),
            );
            const canLegacyEndorse = !isAdmin && !tokenId && isHeadStage && Boolean(item.canEndorse);
            const canLegacyCertify = !isAdmin && !tokenId && Boolean(item.canCertify);
            const canActAny = canActViaWorkflow || canLegacyEndorse || canLegacyCertify;
            const canReturnViaWorkflow = Boolean(tokenId && wf?.canReturn);
            const canRejectViaWorkflow = tokenId ? (wf ? wf.canReject : true) : true;
            const submittedAt = item.createdAt ? formatManilaDateTime(item.createdAt, "") : "";
            const isFocused = Boolean(
              (activeFocusRequestId && item.id === activeFocusRequestId) ||
                (!activeFocusRequestId && activeFocusProjectId && item.projectId === activeFocusProjectId),
            );
            const primaryApproveLabel =
              !isHeadStage && item.canCertify
                ? pending
                  ? "Certifying…"
                  : "Certify & reserve funds"
                : isHeadStage && item.canEndorse
                  ? pending
                    ? "Endorsing…"
                    : "Endorse for Accounting"
                  : pending
                    ? "Approving…"
                    : "Approve funding";
            const defaultApproveRemark =
              !isHeadStage && item.canCertify
                ? "Certified fund availability"
                : isHeadStage && item.canEndorse
                  ? "Endorsed for Accounting certification"
                  : `Approved at ${stageLabel || "Project Funding"}`;

            return (
              <article
                key={item.id}
                ref={(node) => {
                  cardRefs.current[item.id] = node;
                }}
                data-focused={isFocused ? "true" : undefined}
                className={`rounded-lg border bg-white p-4 shadow-xs space-y-2.5 transition-shadow ${
                  isFocused
                    ? "border-[var(--eflow-primary)] ring-2 ring-[var(--eflow-primary)]/25"
                    : "border-amber-200/90"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-neutral-900">{item.projectTitle}</h3>
                      {wf?.instanceId && typeof ApprovalStageBadgeButton === "function" ? (
                        <ApprovalStageBadgeButton
                          entityType="project_funding"
                          entityId={item.id}
                          entityTitle={`${item.projectTitle} · ${peso.format(item.totalAmount)}`}
                          workflowState={wf}
                        />
                      ) : (
                        <span className="inline-flex items-center rounded-[5px] border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                          {stageLabel
                            ? stageLabel
                            : isHeadStage
                              ? "Pending Head approval"
                              : "Pending Accounting certification"}
                        </span>
                      )}
                      {roleLabel && (
                        <span className="inline-flex items-center rounded-[5px] border border-neutral-200 bg-neutral-100 px-2 py-0.5 text-[11px] font-medium text-neutral-700">
                          {roleLabel}
                        </span>
                      )}
                      {showQuorum && wf && (
                        <span className="inline-flex items-center rounded-[5px] border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-blue-800">
                          {wf.approvalsRecorded} of {wf.approvalsRequired} approved
                        </span>
                      )}
                      {dueLabel && (
                        <span className="inline-flex items-center gap-1 rounded-[5px] border border-neutral-200 bg-white px-2 py-0.5 text-[11px] font-medium text-neutral-600">
                          <Clock3 size={11} aria-hidden="true" />
                          Due {dueLabel}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-neutral-600">
                      Requested by <strong>{item.requestedByName}</strong>
                      {item.headApprovedByName ? (
                        <>
                          {" · "}Endorsed by <strong>{item.headApprovedByName}</strong>
                        </>
                      ) : null}
                      {submittedAt ? ` · ${submittedAt}` : ""}
                      {item.publicationState === "draft" ? " · Pending project" : ""}
                    </p>
                  </div>
                  <strong className="text-sm font-semibold text-neutral-900 tabular-nums">
                    {peso.format(item.totalAmount)}
                  </strong>
                </div>

                {item.reason && (
                  <p className="text-xs text-neutral-700">
                    <span className="font-medium text-neutral-900">Justification:</span> {item.reason}
                  </p>
                )}

                {item.lines.length > 0 && (
                  <ul className="space-y-1 rounded-md bg-neutral-50 px-3 py-2 text-xs text-neutral-700">
                    {item.lines.map((line, index) => (
                      <li key={`${item.id}-${line.partitionId}-${index}`} className="flex flex-wrap justify-between gap-2">
                        <span>
                          {line.fiscalYear ? `FY ${line.fiscalYear} · ` : ""}
                          {line.sourceName}
                          <span className="text-neutral-500"> ({peso.format(line.available)} available)</span>
                        </span>
                        <strong className="text-neutral-900 tabular-nums">{peso.format(line.amount)}</strong>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  {item.projectId && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={Boolean(busyId)}
                      onClick={() =>
                        writeNavigationLocation("projects", item.projectTitle, "push", {
                          parameters: { project: item.projectId, view: "budget" },
                        })
                      }
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      <span className="ml-1.5">Open project</span>
                    </Button>
                  )}
                  {canActAny ? (
                    <>
                      {canReturnViaWorkflow && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={Boolean(busyId)}
                          onClick={() => {
                            setDeclineTarget({ item, action: "return" });
                            setDeclineReason("");
                            setError("");
                          }}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          <span className="ml-1">Return</span>
                        </Button>
                      )}
                      {canRejectViaWorkflow && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={Boolean(busyId)}
                          onClick={() => {
                            setDeclineTarget({ item, action: "reject" });
                            setDeclineReason("");
                            setError("");
                          }}
                        >
                          <X size={14} aria-hidden="true" />
                          <span className="ml-1">Decline</span>
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        disabled={Boolean(busyId)}
                        onClick={() =>
                          void decide(item, "approve", defaultApproveRemark)
                        }
                      >
                        <Check size={14} aria-hidden="true" />
                        <span className="ml-1">{primaryApproveLabel}</span>
                      </Button>
                    </>
                  ) : (
                    (() => {
                      const blockedLabel = stageLabel
                        ? `Waiting on ${stageLabel}`
                        : "Certify & reserve funds";
                      const fundingBlockers: ActionBlockerItem[] = stageLabel
                        ? [
                            {
                              id: `${item.id}-wf`,
                              category: isHeadStage ? "head_approval" : "accounting_approval",
                              title: `Waiting on ${stageLabel}`,
                              detail: `Current active workflow step: ${stageLabel}${roleLabel ? ` (${roleLabel})` : ""}. Independent approver and separation-of-duties rules apply.`,
                              waitingOn: roleLabel || "Assigned approver",
                              statusLabel: stageLabel,
                              amount: item.totalAmount,
                            },
                          ]
                        : isHeadStage
                          ? [
                              {
                                id: `${item.id}-head`,
                                category: "head_approval",
                                title: "Waiting for Office Head endorsement",
                                detail:
                                  "Step 1 of 2: The Office Head must endorse this project funding request before Financial Officer (Accounting) certification can proceed.",
                                waitingOn: "Office Head",
                                statusLabel: "Step 1/2 · Pending Head",
                                amount: item.totalAmount,
                              },
                              {
                                id: `${item.id}-accounting`,
                                category: "accounting_approval",
                                title: "Waiting for Financial Officer (Accounting) certification",
                                detail:
                                  "Step 2 of 2: Independent Financial Officer (Accounting) certification unlocks immediately after Office Head endorsement.",
                                waitingOn: "Financial Officer (Accounting)",
                                statusLabel: "Step 2/2 · Queued",
                                amount: item.totalAmount,
                              },
                            ]
                          : [
                              {
                                id: `${item.id}-sod`,
                                category: "separation_of_duties",
                                title: "Independent Financial Officer (Accounting) required",
                                detail:
                                  "Maker-checker safeguard: you cannot certify a funding request you submitted or endorsed. Another eligible Financial Officer (Accounting) must certify and reserve funds.",
                                waitingOn: "Another Financial Officer (Accounting)",
                                statusLabel: "Separation of duties",
                                amount: item.totalAmount,
                              },
                            ];
                      return (
                        <ActionBlockerGroup
                          actionLabel={blockedLabel}
                          blockers={fundingBlockers}
                          size="sm"
                        >
                          <Button type="button" size="sm" disabled>
                            <Check size={14} aria-hidden="true" />
                            <span className="ml-1">{blockedLabel}</span>
                          </Button>
                        </ActionBlockerGroup>
                      );
                    })()
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {declineTarget && (
        <DecisionModal
          title={
            declineTarget.action === "return"
              ? "Return project funding request"
              : declineTarget.item.status === "pending"
                ? "Decline project funding request"
                : "Decline project funding certification"
          }
          description={`Explain why ${peso.format(declineTarget.item.totalAmount)} for "${declineTarget.item.projectTitle}" ${declineTarget.action === "return" ? "needs changes before approval" : "cannot be approved right now"}.`}
          decision={declineTarget.action === "return" ? "changes" : "reject"}
          confirmLabel={
            declineTarget.action === "return"
              ? "Return for revision"
              : declineTarget.item.status === "pending"
                ? "Decline request"
                : "Decline certification"
          }
          requireReason
          minReasonLength={5}
          maxReasonLength={INPUT_LIMITS.REASON}
          reason={declineReason}
          onReasonChange={setDeclineReason}
          busy={Boolean(busyId)}
          error={error}
          onCancel={() => {
            if (busyId || inFlight.current) return;
            setDeclineTarget(null);
            setDeclineReason("");
            setError("");
          }}
          onConfirm={() => {
            const target = declineTarget;
            void decide(target.item, target.action, declineReason.trim()).then((ok) => {
              if (ok) {
                setDeclineTarget(null);
                setDeclineReason("");
              }
            });
          }}
        />
      )}
      {confirmation.dialog}
    </section>
  );
}
