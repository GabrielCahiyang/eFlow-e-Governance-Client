import { useCallback, useEffect, useId, useState } from "react";
import { Archive, HardDrive, Play, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { DecisionModal } from "../../../components/ui/DecisionModal";
import { FeedbackState } from "../../../components/ui/FeedbackState";
import { useToast } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { WorkspaceHeader } from "../../../components/ui/workspace";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { DispositionHistoryPanel } from "./DispositionHistoryPanel";
import { RetentionPolicyCard } from "./RetentionPolicyCard";
import { RetentionPurgeDialog } from "./RetentionPurgeDialog";
import { RetentionQueueTable } from "./RetentionQueueTable";
import {
  DEFAULT_RETENTION_POLICY,
  fetchRetentionOverview,
  formatStorageBytes,
  runRetentionMaintenanceNow,
  saveRetentionPolicy,
  updateProjectLegalHold,
} from "./retentionService";
import type {
  PublicArchiveMode,
  RetentionArchivedProject,
  RetentionOverview,
  RetentionPolicy,
} from "./types";
import "./retentionMaintenance.css";

export function ArchiveRetentionMaintenance({ embedded = false }: { embedded?: boolean }) {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const publicModeId = useId();
  const [overview, setOverview] = useState<RetentionOverview | null>(null);
  const [draft, setDraft] = useState<RetentionPolicy>(DEFAULT_RETENTION_POLICY);
  const [syncToken, setSyncToken] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [runningMaintenance, setRunningMaintenance] = useState(false);

  const [holdTarget, setHoldTarget] = useState<RetentionArchivedProject | null>(null);
  const [holdReason, setHoldReason] = useState("");
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdError, setHoldError] = useState("");

  const [purgeTarget, setPurgeTarget] = useState<RetentionArchivedProject | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await fetchRetentionOverview();
      setOverview(data);
      setDraft(data.policy ?? DEFAULT_RETENTION_POLICY);
      setSyncToken((n) => n + 1);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Could not load archive retention maintenance data.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const policyDirty =
    Boolean(overview) &&
    JSON.stringify(draft) !== JSON.stringify(overview!.policy ?? DEFAULT_RETENTION_POLICY);

  const handleSavePolicy = async () => {
    setSavingPolicy(true);
    setError("");
    setNotice("");
    try {
      const saved = await saveRetentionPolicy(draft);
      setDraft(saved);
      setSyncToken((n) => n + 1);
      toast("Archive retention policy saved.", "success");
      setNotice("Retention policy updated and logged.");
      await load();
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : "Could not save retention policy.";
      setError(message);
      toast(message, "error");
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleRunMaintenance = async () => {
    if (runningMaintenance) return;
    const confirmed = await confirmation.confirm({
      title: "Run retention & storage cleanup now?",
      description:
        "Evaluates expired archived projects against the active policy and deletes queued storage files. Audit, accounting, and blockchain trails stay preserved.",
      actionLabel: "Run cleanup",
      danger: true,
    });
    if (!confirmed) return;

    setRunningMaintenance(true);
    setError("");
    setNotice("");
    try {
      const res = await runRetentionMaintenanceNow();
      const summary = `Cleanup complete: ${res.evaluation.purged} auto-purged, ${res.evaluation.notified} alerts, ${res.storageDrain.deleted} files deleted${res.storageDrain.failed ? `, ${res.storageDrain.failed} failed` : ""}.`;
      toast("Retention cleanup finished.", "success");
      setNotice(summary);
      await load();
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : "Could not run retention maintenance.";
      setError(message);
      toast(message, "error");
    } finally {
      setRunningMaintenance(false);
    }
  };

  const handleConfirmHold = async () => {
    if (!holdTarget || holdReason.trim().length < 5) return;
    setHoldBusy(true);
    setHoldError("");
    const nextHold = !holdTarget.legalHold.active;
    try {
      await updateProjectLegalHold(holdTarget.id, nextHold, holdReason.trim());
      toast(nextHold ? "Legal hold placed." : "Legal hold released.", "success");
      setHoldTarget(null);
      setHoldReason("");
      await load();
    } catch (caught) {
      setHoldError(caught instanceof Error ? caught.message : "Could not update legal hold.");
    } finally {
      setHoldBusy(false);
    }
  };

  const readyCount = (overview?.archivedProjects ?? []).filter(
    (p) => p.status === "ready_for_purge",
  ).length;
  const holdCount = (overview?.archivedProjects ?? []).filter((p) => p.legalHold.active).length;

  return (
    <div className="eflow-ret" aria-label="Archive and Retention Maintenance">
      {confirmation.dialog}
      {!embedded && (
        <WorkspaceHeader
          title="Archive & Retention"
          description="Retention timelines, legal holds, and storage cleanup."
        />
      )}

      {error && (
        <FeedbackState tone="error" title="Archive retention notice">
          {error}
        </FeedbackState>
      )}
      {notice && (
        <FeedbackState tone="success" title="Maintenance updated">
          {notice}
        </FeedbackState>
      )}

      {loading && !overview ? (
        <div className="eflow-ret-bento" role="status" aria-label="Loading archive retention status">
          {[0, 1, 2].map((slot) => (
            <div key={slot} aria-hidden="true" className="eflow-ret-card eflow-ret-span-4">
              <div className="h-4 w-28 animate-pulse rounded bg-[var(--eflow-subtle)]" />
              <div className="h-20 w-full animate-pulse rounded-lg bg-[var(--eflow-subtle)]" />
            </div>
          ))}
        </div>
      ) : (
        overview && (
          <div className="eflow-ret-bento">
            {/* Row 1, Card 1 (4 cols): Retention Queue Summary */}
            <article className="eflow-ret-card eflow-ret-span-4" aria-label="Retention summary metrics">
              <div className="eflow-ret-card__head">
                <h3 className="eflow-ret-card__title">
                  <Archive size={15} aria-hidden="true" />
                  Retention Queue
                </h3>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loading || runningMaintenance}
                    onClick={() => void load()}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    Refresh
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={loading || runningMaintenance}
                    onClick={() => void handleRunMaintenance()}
                  >
                    <Play size={13} aria-hidden="true" />
                    {runningMaintenance ? "Running…" : "Run cleanup"}
                  </Button>
                </div>
              </div>

              <div className="eflow-ret-tiles">
                <div className="eflow-ret-tile">
                  <span>Archived</span>
                  <strong>{overview.archivedProjects.length}</strong>
                </div>
                <div className="eflow-ret-tile">
                  <span>Ready to Purge</span>
                  <strong className={readyCount > 0 ? "is-info" : ""}>{readyCount}</strong>
                </div>
                <div className="eflow-ret-tile">
                  <span>Legal Hold</span>
                  <strong className={holdCount > 0 ? "is-warning" : ""}>{holdCount}</strong>
                </div>
                <div className="eflow-ret-tile">
                  <span>Purged</span>
                  <strong>{overview.dispositions.length}</strong>
                </div>
              </div>
            </article>

            {/* Row 1, Card 2 (4 cols): Storage & Scheduler */}
            <article className="eflow-ret-card eflow-ret-span-4">
              <div className="eflow-ret-card__head">
                <h3 className="eflow-ret-card__title">
                  <HardDrive size={15} aria-hidden="true" />
                  Storage &amp; Jobs
                </h3>
                <span className="eflow-ret-pill">Daily · 3:00 AM PHT</span>
              </div>

              <div className="eflow-ret-hero">
                <span className="eflow-ret-hero__num">
                  {formatStorageBytes(overview.storageQueue.bytesReclaimed)}
                </span>
                <span className="eflow-ret-hero__sub">Reclaimed</span>
              </div>

              <div className="eflow-ret-tiles mt-auto">
                <div className="eflow-ret-tile">
                  <span>Pending Files</span>
                  <strong className={overview.storageQueue.pending > 0 ? "is-warning" : ""}>
                    {overview.storageQueue.pending}
                  </strong>
                </div>
                <div className="eflow-ret-tile">
                  <span>Failed Retries</span>
                  <strong className={overview.storageQueue.failed > 0 ? "is-negative" : ""}>
                    {overview.storageQueue.failed}
                  </strong>
                </div>
              </div>
            </article>

            {/* Row 1, Card 3 (4 cols): Safeguards & Public Mode */}
            <article className="eflow-ret-card eflow-ret-span-4">
              <div className="eflow-ret-card__head">
                <h3 className="eflow-ret-card__title">
                  <ShieldCheck size={15} aria-hidden="true" />
                  Safeguards &amp; Mode
                </h3>
              </div>

              <div className="eflow-ret-toggle-row">
                <span>Require Amoy Seal</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draft.archive_retention_require_seal}
                  aria-label="Require confirmed Polygon Amoy blockchain seal before purge"
                  disabled={savingPolicy}
                  className="eflow-ret-switch"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      archive_retention_require_seal: !prev.archive_retention_require_seal,
                    }))
                  }
                >
                  <span className="eflow-ret-switch__thumb" />
                </button>
              </div>

              <div className="eflow-ret-toggle-row">
                <span>Auto-Purge on Expiry</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draft.archive_retention_auto_purge}
                  aria-label="Enable automatic scheduled purge when retention expires"
                  disabled={savingPolicy}
                  className="eflow-ret-switch"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      archive_retention_auto_purge: !prev.archive_retention_auto_purge,
                    }))
                  }
                >
                  <span className="eflow-ret-switch__thumb" />
                </button>
              </div>

              <div className="eflow-ret-select-field">
                <label htmlFor={publicModeId}>Public Portal Handling</label>
                <select
                  id={publicModeId}
                  disabled={savingPolicy}
                  value={draft.archive_retention_public_mode}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      archive_retention_public_mode: e.target.value as PublicArchiveMode,
                    }))
                  }
                >
                  <option value="keep_manifest_purge_files">
                    Keep manifest · purge files (Recommended)
                  </option>
                  <option value="purge_all_public">
                    Purge all public files · keep on-chain hash
                  </option>
                  <option value="keep_full_public">
                    Purge internal only · keep full public archive
                  </option>
                </select>
              </div>
            </article>

            {/* Row 2 (12 cols): Retention Timelines & Custom Days */}
            <RetentionPolicyCard
              draft={draft}
              dirty={policyDirty}
              saving={savingPolicy}
              syncToken={syncToken}
              onChange={setDraft}
              onSave={() => void handleSavePolicy()}
              onReset={() => {
                setDraft(overview.policy ?? DEFAULT_RETENTION_POLICY);
                setSyncToken((n) => n + 1);
              }}
            />

            {/* Row 3 (12 cols): Archived Projects Queue */}
            <RetentionQueueTable
              projects={overview.archivedProjects}
              busy={savingPolicy || runningMaintenance || holdBusy}
              onToggleHold={(project) => {
                setHoldTarget(project);
                setHoldReason("");
                setHoldError("");
              }}
              onPreviewPurge={(project) => setPurgeTarget(project)}
            />

            {/* Row 4 (12 cols): Disposition Ledger */}
            <DispositionHistoryPanel
              dispositions={overview.dispositions}
              onError={(msg) => setError(msg)}
            />
          </div>
        )
      )}

      {holdTarget && (
        <DecisionModal
          title={holdTarget.legalHold.active ? "Release legal hold?" : "Place legal hold?"}
          description={
            holdTarget.legalHold.active ? (
              <>
                Releasing the hold on <strong>{holdTarget.title}</strong> restores its retention
                schedule.
              </>
            ) : (
              <>
                Placing a legal hold on <strong>{holdTarget.title}</strong> freezes automatic and
                manual purging until released.
              </>
            )
          }
          decision={holdTarget.legalHold.active ? "changes" : "approve"}
          reason={holdReason}
          onReasonChange={setHoldReason}
          reasonLabel={
            holdTarget.legalHold.active
              ? "Release justification (minimum 5 characters)"
              : "Legal hold reason (minimum 5 characters)"
          }
          requireReason
          minReasonLength={5}
          maxReasonLength={INPUT_LIMITS.REASON}
          busy={holdBusy}
          warningTooltip={
            holdTarget.legalHold.active
              ? "Restores scheduled and manual purging for this archived project."
              : "Freezes automatic and manual purging until explicitly released."
          }
          error={holdError}
          confirmLabel={holdTarget.legalHold.active ? "Release Legal Hold" : "Place Legal Hold"}
          onCancel={() => setHoldTarget(null)}
          onConfirm={() => void handleConfirmHold()}
        />
      )}

      {purgeTarget && (
        <RetentionPurgeDialog
          projectId={purgeTarget.id}
          projectTitle={purgeTarget.title}
          defaultMode={draft.archive_retention_public_mode}
          onClose={() => setPurgeTarget(null)}
          onPurged={async (message) => {
            toast("Archived project purged. Permanent trails preserved.", "success");
            setNotice(message);
            await load();
          }}
        />
      )}
    </div>
  );
}
