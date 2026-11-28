import { useEffect, useRef, useState } from "react";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { useToast } from "../../../components/ui/Toast";
import {
  resendInvitation,
  revokeInvitation,
} from "../services/invitationService";
import { invitationCanManage } from "../presentation";
import type { Invitation } from "../types";
import { useNavigationBlocker } from "../../../shared/navigationGuard";
import { readableUiError, userFacingError } from "../../../shared/userFacingError";
export function useInvitationManagement(
  scope: string,
  refresh: () => Promise<void>,
) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [receipt, setReceipt] = useState(""),
    [freshLink, setFreshLink] = useState("");
  const pending = useRef(false),
    currentScope = useRef(scope);
  currentScope.current = scope;
  const outcomes = useRef(new Set<string>());
  useNavigationBlocker({
    label: "Invitation action",
    dirty: false,
    pendingCheck: () => pending.current,
    onDiscard: () => {},
    identity: scope,
  });
  const confirmation = useConfirmation();
  useEffect(() => {
    currentScope.current = scope;
    setBusy("");
    setFreshLink("");
    setError("");
    setReceipt("");
    return () => {
      currentScope.current = "";
    };
  }, [scope]);
  async function manage(
    item: Invitation,
    action: "resend" | "copy" | "revoke",
    allowed: () => boolean,
  ) {
    if (pending.current || !allowed() || !invitationCanManage(item)) return;
    const key = `${scope}:${item.id}:${item.send_count}:${item.status}`;
    if (outcomes.current.has(key)) {
      setError(
        "Refresh and check this invitation before repeating the action. Its previous result is saved or needs verification.",
      );
      return;
    }
    pending.current = true;
    const origin = scope;
    let started = false;
    try {
      const accepted = await confirmation.confirm({
        title:
          action === "revoke"
            ? "Revoke invitation?"
            : action === "copy"
              ? "Create a fresh invitation link?"
              : "Resend invitation?",
        description: `${item.email} · ${item.invitation_type?.startsWith("project_office") ? "project Office participation" : item.account_role === "accounting_staff" ? "Accounting Staff" : "Member"}. ${action === "revoke" ? "This link will stop working. Existing accepted memberships are unchanged." : "The previous link will stop working. Account roles and project access stay as invited."}`,
        actionLabel:
          action === "revoke"
            ? "Revoke invitation"
            : action === "copy"
              ? "Create fresh link"
              : "Resend invitation",
        danger: action === "revoke",
      });
      if (!accepted || currentScope.current !== origin || !allowed()) return;
      setBusy(item.id);
      setError("");
      setReceipt("");
      setFreshLink("");
      started = true;
      console.info("[eFlow Invitations] Running action:", action, "for", item.email);
      const result =
        action === "revoke"
          ? await revokeInvitation(item.id)
          : await resendInvitation(item.id, action === "copy");
      outcomes.current.add(key);
      if (currentScope.current !== origin) return;
      setReceipt(
        `${item.email}: ${action === "revoke" ? "invitation revoked." : "invitation renewed; the previous link is invalid."}`,
      );
      if (result.delivery_error) {
        console.warn("[eFlow Invitations] Delivery failed for", item.email, ":", result.delivery_error);
        setError(
          `Invitation exists. Email delivery failed: ${result.delivery_error} Use Resend to retry delivery.`,
        );
      } else {
        console.info("[eFlow Invitations] Action completed for", item.email, { action, status: result.status, delivery: result.email_delivery_status });
      }
      let copied = false;
      let clipboardFailed = false;
      if (action === "copy" && result.invitation_url) {
        setFreshLink(result.invitation_url);
        try {
          await navigator.clipboard.writeText(result.invitation_url);
          copied = true;
        } catch {
          clipboardFailed = true;
          if (currentScope.current === origin)
            setError(
              "Invitation renewed. Clipboard copy failed; select and copy the fresh link below.",
            );
        }
      }
      if (currentScope.current !== origin) return;
      if (action === "revoke") {
        toast(`Invitation revoked for ${item.email}.`, "success");
      } else if (clipboardFailed) {
        toast("Invitation renewed. Copy the fresh link below.", "warning");
      } else if (result.delivery_error) {
        toast(`Invitation renewed, but email delivery failed for ${item.email}.`, "warning");
      } else if (copied) {
        toast(`Fresh invitation link copied for ${item.email}.`, "success");
      } else {
        toast(`Invitation resent to ${item.email}.`, "success");
      }
      // Delivery and clipboard failures must still refresh authoritative validity.
      try {
        await refresh();
        outcomes.current.delete(key);
      } catch {
        if (currentScope.current === origin)
          setError(
            "Invitation action saved. Refresh the list to see its current status.",
          );
      }
    } catch (reason) {
      if (started) outcomes.current.add(key);
      if (currentScope.current === origin) {
        const message = started
          ? readableUiError(
              reason,
              "Invitation result needs verification. Refresh and check the current status and dispatch count before retrying.",
              "write",
            )
          : userFacingError(reason, "Invitation action failed.");
        setError(message);
        toast(message, "error");
      }
    } finally {
      pending.current = false;
      if (currentScope.current === origin) setBusy("");
    }
  }
  return {
    busy,
    error,
    receipt,
    freshLink,
    manage,
    confirmation: confirmation.dialog,
    clearLink: () => setFreshLink(""),
  };
}
