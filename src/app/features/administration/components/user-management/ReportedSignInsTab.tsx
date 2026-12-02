import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, LogOut, RefreshCw, ShieldAlert, UserCog } from "lucide-react";
import { useAuth } from "../../../../contexts/AuthContext";
import { isAdminRole } from "../../../../shared/roles";
import { formatManilaDateTime } from "../../../../shared/calendarDisplay";
import { readableUiError } from "../../../../shared/userFacingError";
import { useConfirmation } from "../../../../components/ui/useConfirmation";
import { Button } from "../../../../components/ui/button";
import { DataTable, type Column } from "../../../../components/ui/DataTable";
import { FeedbackState } from "../../../../components/ui/FeedbackState";
import { useToast } from "../../../../components/ui/Toast";
import {
  ackAdminSecurityIncident,
  forceSignOutUserAccount,
  listAdminSecurityIncidents,
  type AdminSecurityIncident,
} from "../../../session-security/services/sessionRegistry";

function incidentKindLabel(kind: AdminSecurityIncident["kind"]): string {
  switch (kind) {
    case "contested_session":
      return "Contested session";
    case "admin_force_signout":
      return "Admin sign-out";
    default:
      return "Unrecognized sign-in";
  }
}

function statusPillClasses(status: AdminSecurityIncident["status"], kind: AdminSecurityIncident["kind"]): {
  label: string;
  className: string;
} {
  if (status === "acknowledged") {
    return {
      label: "Acknowledged",
      className: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-300",
    };
  }
  if (status === "reported") {
    return {
      label: "Reported",
      className: "border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300",
    };
  }
  if (kind === "contested_session") {
    return {
      label: "Needs review",
      className: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300",
    };
  }
  return {
    label: status.replace(/_/g, " "),
    className: "border-[var(--eflow-border)] bg-[var(--eflow-subtle)] text-[var(--eflow-text-secondary)]",
  };
}

export function ReportedSignInsTab({
  onCountChange,
  onOpenAccount,
}: {
  onCountChange?: (openCount: number) => void;
  onOpenAccount?: (userId: string) => void;
}) {
  const { userProfile } = useAuth();
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const admin = isAdminRole(userProfile?.role);
  const [incidents, setIncidents] = useState<AdminSecurityIncident[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyAction, setBusyAction] = useState<{ type: "ack" | "signout"; id: string } | null>(null);
  const requestVersion = useRef(0);

  const refresh = useCallback(async () => {
    if (!admin) return;
    const req = ++requestVersion.current;
    setLoading(true);
    try {
      const rows = await listAdminSecurityIncidents(100);
      if (requestVersion.current !== req) return;
      setIncidents(rows);
      setError("");
      const openCount = rows.filter((row) => row.status !== "acknowledged").length;
      onCountChange?.(openCount);
    } catch (reason) {
      if (requestVersion.current === req) {
        setError(readableUiError(reason, "Could not load reported sign-ins.", "read"));
      }
    } finally {
      if (requestVersion.current === req) setLoading(false);
    }
  }, [admin, onCountChange]);

  useEffect(() => {
    void refresh();
    return () => {
      requestVersion.current += 1;
    };
  }, [refresh]);

  const handleAcknowledge = async (incident: AdminSecurityIncident) => {
    if (busyAction || !admin) return;
    setBusyAction({ type: "ack", id: incident.id });
    setError("");
    setNotice("");
    try {
      await ackAdminSecurityIncident(incident.id);
      const msg = "Incident marked as acknowledged.";
      setNotice(msg);
      toast(msg, "success");
      await refresh();
    } catch (reason) {
      const msg = readableUiError(reason, "Could not acknowledge this incident.", "write");
      setError(msg);
      toast(msg, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleForceSignOut = async (incident: AdminSecurityIncident) => {
    if (busyAction || !admin) return;
    const confirmed = await confirmation.confirm({
      title: "Sign out all devices?",
      description: `End every active web and mobile session for ${incident.full_name || incident.email} right now? They will have to sign in again.`,
      actionLabel: "Sign out all devices",
      danger: true,
    });
    if (!confirmed) return;

    setBusyAction({ type: "signout", id: incident.id });
    setError("");
    setNotice("");
    try {
      await forceSignOutUserAccount(incident.user_id);
      const msg = `Signed ${incident.full_name || incident.email} out of all devices.`;
      setNotice(msg);
      toast(msg, "success");
      await refresh();
    } catch (reason) {
      const msg = readableUiError(reason, "Could not sign out all devices.", "write");
      setError(msg);
      toast(msg, "error");
    } finally {
      setBusyAction(null);
    }
  };

  if (!admin) {
    return (
      <p className="text-sm text-[var(--eflow-text-muted)]">
        Only Admin can review reported sign-ins.
      </p>
    );
  }

  const openCount = incidents.filter((item) => item.status !== "acknowledged").length;

  const columns: Column<AdminSecurityIncident>[] = [
    {
      key: "full_name",
      header: "Account",
      render: (row) => (
        <div>
          <strong className="text-[var(--eflow-text)]">{row.full_name || "Unknown user"}</strong>
          <p className="text-xs text-[var(--eflow-text-muted)]">{row.email}</p>
        </div>
      ),
    },
    {
      key: "kind",
      header: "Event & Device",
      render: (row) => (
        <div className="space-y-0.5 text-xs">
          <div className="font-semibold text-[var(--eflow-text)]">{incidentKindLabel(row.kind)}</div>
          <div className="text-[var(--eflow-text-secondary)]">
            New: <strong>{row.new_device || "Unknown device"}</strong>
            {row.new_ip ? ` · ${row.new_ip}` : ""}
          </div>
          {row.displaced_device && (
            <div className="text-[var(--eflow-text-muted)]">
              Previous: {row.displaced_device}
            </div>
          )}
          {row.reported_note && (
            <p className="mt-1 rounded border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] px-2 py-1 text-[11.5px] text-[var(--eflow-text-secondary)]">
              “{row.reported_note}”
            </p>
          )}
        </div>
      ),
    },
    {
      key: "created_at",
      header: "Time (PHT)",
      render: (row) => (
        <div className="text-xs tabular-nums text-[var(--eflow-text-secondary)]">
          <div>{formatManilaDateTime(row.reported_at || row.created_at, "—")}</div>
          {row.acknowledged_at && (
            <div className="text-[11px] text-[var(--eflow-text-muted)]">
              Ack: {formatManilaDateTime(row.acknowledged_at, "—")}
            </div>
          )}
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (row) => {
        const pill = statusPillClasses(row.status, row.kind);
        return (
          <span
            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${pill.className}`}
          >
            {pill.label}
          </span>
        );
      },
    },
    {
      key: "actions",
      header: "Actions",
      render: (row) => {
        const ackBusy = busyAction?.type === "ack" && busyAction.id === row.id;
        const signOutBusy = busyAction?.type === "signout" && busyAction.id === row.id;
        const anyBusy = busyAction !== null;
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            {row.status !== "acknowledged" && (
              <Button
                variant="outline"
                size="sm"
                pending={ackBusy}
                disabled={anyBusy}
                onClick={() => void handleAcknowledge(row)}
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                {ackBusy ? "Saving…" : "Acknowledge"}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              pending={signOutBusy}
              disabled={anyBusy}
              onClick={() => void handleForceSignOut(row)}
            >
              <LogOut size={13} aria-hidden="true" />
              {signOutBusy ? "Signing out…" : "Sign out all"}
            </Button>
            {onOpenAccount && (
              <Button
                variant="ghost"
                size="sm"
                disabled={anyBusy}
                onClick={() => onOpenAccount(row.user_id)}
              >
                <UserCog size={13} aria-hidden="true" />
                Open account
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <section aria-label="Reported sign-ins" className="space-y-5">
      <div className="eflow-admin-card space-y-2">
        <div className="eflow-admin-card__title-row">
          <span className="eflow-admin-icon-chip" aria-hidden="true">
            <ShieldAlert size={16} />
          </span>
          <div>
            <h2>Unrecognized sign-ins &amp; contested sessions</h2>
            <p className="eflow-admin-copy">
              Review reports from staff who clicked “This wasn’t me” after being signed out, or
              accounts with rapid back-and-forth logins across different devices. Every report
              immediately ends all active sessions and logs to Account Audit.
            </p>
          </div>
        </div>
      </div>

      {notice && (
        <FeedbackState tone="success" title="Updated">
          {notice}
        </FeedbackState>
      )}
      {error && (
        <FeedbackState tone="error" title="Could not update security report">
          {error}
        </FeedbackState>
      )}

      <div className="eflow-admin-subsection-header items-center">
        <div>
          <h2 className="text-base font-semibold text-[var(--eflow-text)]">
            Security reports (<span className="eflow-tabular">{openCount}</span> open ·{" "}
            <span className="eflow-tabular">{incidents.length}</span> total)
          </h2>
          <p className="eflow-admin-copy">
            Acknowledge incidents after confirming with the staff member, or force-sign-out all
            devices and open their account to deactivate or reset access.
          </p>
        </div>
        <Button variant="outline" disabled={loading || busyAction !== null} onClick={() => void refresh()}>
          <RefreshCw size={13} aria-hidden="true" className={loading ? "animate-spin" : ""} />
          Refresh reports
        </Button>
      </div>

      <DataTable
        columns={columns}
        data={incidents}
        loading={loading}
        error={!incidents.length && error ? error : undefined}
        onRetry={() => void refresh()}
        ariaLabel="Reported sign-ins table"
        keyExtractor={(row) => row.id}
        emptyIllustration="complete"
        emptyMessage="No unrecognized sign-ins or contested sessions reported."
      />
      {confirmation.dialog}
    </section>
  );
}
