import "../workflows.css";
import { useState } from "react";
import { Check, RotateCcw, Send, X } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { BoundedTextarea } from "../../../components/ui/BoundedInput";
import { useToast } from "../../../components/ui/Toast";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { readableUiError } from "../../../shared/userFacingError";
import {
  advanceWorkflowToken,
  resubmitWorkflowInstance,
} from "../services/workflowService";

export interface WorkflowActionBarProps {
  tokenId?: string | null;
  instanceId: string;
  mode: "decide" | "resubmit";
  canReturn?: boolean;
  canReject?: boolean;
  isRequester?: boolean;
  isAdmin?: boolean;
  onCompleted?: () => Promise<void> | void;
}

/**
 * Graph-driven runtime approval bar.
 * Works automatically for built-in and admin-created custom roles while enforcing
 * separation of duties (requester & Admin never see approval controls).
 */
export function WorkflowActionBar({
  tokenId,
  instanceId,
  mode,
  canReturn = true,
  canReject = false,
  isRequester = false,
  isAdmin = false,
  onCompleted,
}: WorkflowActionBarProps) {
  const { toast } = useToast();
  const [remarks, setRemarks] = useState("");
  const [remarksError, setRemarksError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<
    "approve" | "return" | "reject" | "resubmit" | null
  >(null);

  if (isAdmin) return null;
  if (mode === "decide" && (!tokenId || isRequester)) return null;
  if (mode === "resubmit" && !isRequester) return null;

  const broadcastDomainRefresh = () => {
    if (typeof window === "undefined") return;
    for (const evt of [
      "eflow:work-updated",
      "eflow:project-setup",
      "eflow:finance-updated",
      "eflow:expenses-updated",
    ]) {
      window.dispatchEvent(new Event(evt));
    }
  };

  const handleDecision = async (action: "approve" | "return" | "reject") => {
    if (!tokenId || pendingAction) return;
    if ((action === "return" || action === "reject") && !remarks.trim()) {
      setRemarksError("Add a short note before sending back or rejecting.");
      return;
    }
    setRemarksError(null);
    setPendingAction(action);
    try {
      const result = await advanceWorkflowToken(tokenId, action, remarks.trim());
      setRemarks("");
      broadcastDomainRefresh();
      toast(
        action === "approve"
          ? result.status === "completed"
            ? "Approved and completed."
            : "Stage approved — forwarded to next approver."
          : action === "return"
            ? "Sent back for changes."
            : "Request rejected.",
        "success",
      );
      await onCompleted?.();
    } catch (error) {
      toast(readableUiError(error, "Could not record decision.", "write"), "error");
    } finally {
      setPendingAction(null);
    }
  };

  const handleResubmit = async () => {
    if (pendingAction) return;
    setRemarksError(null);
    setPendingAction("resubmit");
    try {
      await resubmitWorkflowInstance(instanceId, remarks.trim());
      setRemarks("");
      broadcastDomainRefresh();
      toast("Request resubmitted.", "success");
      await onCompleted?.();
    } catch (error) {
      toast(readableUiError(error, "Could not resubmit request.", "write"), "error");
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <div className="eflow-wf-actionbar">
      <BoundedTextarea
        value={remarks}
        maxLength={INPUT_LIMITS.REASON}
        rows={2}
        disabled={Boolean(pendingAction)}
        error={remarksError || undefined}
        placeholder={
          mode === "resubmit"
            ? "Optional note on what you updated…"
            : "Optional note (required when sending back or rejecting)…"
        }
        onChange={(e) => {
          setRemarks(e.target.value);
          if (remarksError) setRemarksError(null);
        }}
        className="w-full rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-3 py-2 text-[13px] text-[var(--eflow-text)] focus:border-[var(--eflow-primary)] focus:outline-none"
      />

      <div className="eflow-wf-actionbar__buttons">
        {mode === "decide" ? (
          <>
            <Button
              type="button"
              size="sm"
              pending={pendingAction === "approve"}
              disabled={Boolean(pendingAction)}
              onClick={() => void handleDecision("approve")}
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              Approve
            </Button>

            {canReturn && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                pending={pendingAction === "return"}
                disabled={Boolean(pendingAction)}
                onClick={() => void handleDecision("return")}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Send back
              </Button>
            )}

            {canReject && (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                pending={pendingAction === "reject"}
                disabled={Boolean(pendingAction)}
                onClick={() => void handleDecision("reject")}
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                Reject
              </Button>
            )}
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            pending={pendingAction === "resubmit"}
            disabled={Boolean(pendingAction)}
            onClick={() => void handleResubmit()}
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            Resubmit request
          </Button>
        )}
      </div>
    </div>
  );
}
