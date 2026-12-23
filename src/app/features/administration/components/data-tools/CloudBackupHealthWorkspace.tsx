import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  CloudUpload,
  Database,
  ExternalLink,
  HardDrive,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { FeedbackState } from "../../../../components/ui/FeedbackState";
import { useToast } from "../../../../components/ui/Toast";
import { useConfirmation } from "../../../../components/ui/useConfirmation";
import { WorkspaceHeader } from "../../../../components/ui/workspace";
import { Card, WButton } from "../../../../components/workflow/primitives";
import { formatManilaDateTime } from "../../../../shared/calendarDisplay";
import { formatByteSize } from "../../../../shared/imageCompression";
import { readableUiError } from "../../../../shared/userFacingError";
import {
  fetchCloudBackupHealth,
  fetchCloudBackupTriggerStatus,
  triggerCloudBackupNow,
  type CloudBackupHealth,
  type CloudBackupTriggerStatus,
} from "../../services/cloudBackupService";

function clampPercent(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(100, Math.max(0, (used / limit) * 100));
}

function formatPercent(percent: number): string {
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(1)}%`;
}

function meterToneClass(percent: number): string {
  if (percent >= 85) return "bg-rose-600";
  if (percent >= 70) return "bg-amber-500";
  return "bg-[var(--eflow-primary,#01006b)]";
}

function formatLimit(bytes: number | null): string {
  if (bytes == null || bytes <= 0) return "No cap";
  return formatByteSize(bytes);
}

export function CloudBackupHealthWorkspace({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  const { toast } = useToast();
  const confirmTrigger = useConfirmation();
  const [health, setHealth] = useState<CloudBackupHealth | null>(null);
  const [triggerStatus, setTriggerStatus] = useState<CloudBackupTriggerStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [includeStorage, setIncludeStorage] = useState(true);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchReceipt, setDispatchReceipt] = useState("");
  const [dispatchError, setDispatchError] = useState("");
  const loadingRef = useRef(false);
  const dispatchingRef = useRef(false);

  const load = useCallback(async (quiet = false) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    if (quiet) setRefreshing(true);
    else setLoading(true);
    try {
      const [nextHealth, nextTrigger] = await Promise.all([
        fetchCloudBackupHealth(),
        fetchCloudBackupTriggerStatus(),
      ]);
      setHealth(nextHealth);
      setTriggerStatus(nextTrigger);
      setError("");
    } catch (caught) {
      setError(
        readableUiError(
          caught,
          "Could not load Supabase backup and storage health.",
          "read",
        ),
      );
    } finally {
      loadingRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const handleRunNow = async () => {
    if (dispatchingRef.current || dispatching || !triggerStatus?.configured) return;
    const confirmed = await confirmTrigger.confirm({
      title: "Run encrypted cloud backup now?",
      description: includeStorage
        ? "Starts an on-demand GitHub Actions backup of your Supabase Postgres database plus new/changed Storage receipt files, encrypted with AES-256 and uploaded to LEDIPO's private Google Drive."
        : "Starts an on-demand GitHub Actions backup of your Supabase Postgres database only, encrypted with AES-256 and uploaded to LEDIPO's private Google Drive.",
      actionLabel: "Start backup",
    });
    if (!confirmed) return;

    dispatchingRef.current = true;
    setDispatching(true);
    setDispatchError("");
    setDispatchReceipt("");
    try {
      const receipt = await triggerCloudBackupNow(includeStorage);
      setDispatchReceipt(
        `Backup workflow dispatched on ${receipt.repo} (${receipt.ref}). It usually completes in 1–2 minutes and will appear in the history table below once uploaded to Google Drive.`,
      );
      toast("Cloud backup started in GitHub Actions.", "success");
    } catch (caught) {
      const message = readableUiError(
        caught,
        "Could not trigger the cloud backup workflow.",
        "write",
      );
      setDispatchError(message);
      toast(message, "error");
    } finally {
      dispatchingRef.current = false;
      setDispatching(false);
    }
  };

  const dbPercent = health
    ? clampPercent(health.database.sizeBytes, health.database.limitBytes)
    : 0;
  const storagePercent = health
    ? clampPercent(health.storage.totalBytes, health.storage.limitBytes)
    : 0;
  const latestRun = health?.recentRuns[0] ?? null;

  const content = (
    <div className="min-w-0 space-y-5">
      {confirmTrigger.dialog}

      {!embedded && (
        <WorkspaceHeader
          title="Backup & Storage Health"
          description="Live Supabase Free-tier capacity and automated encrypted weekly Google Drive backups."
          actions={
            <WButton
              icon={<RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />}
              onClick={() => void load(true)}
              disabled={refreshing || loading}
            >
              {refreshing ? "Refreshing…" : "Refresh status"}
            </WButton>
          }
        />
      )}

      {error && (
        <FeedbackState
          tone="error"
          title="Backup & storage status unavailable"
          onRetry={() => void load(true)}
          pending={refreshing}
        >
          {error}
        </FeedbackState>
      )}

      {dispatchReceipt && (
        <FeedbackState tone="success" title="Cloud backup dispatched">
          {dispatchReceipt}
        </FeedbackState>
      )}

      {dispatchError && (
        <FeedbackState tone="error" title="Could not trigger cloud backup">
          {dispatchError}
        </FeedbackState>
      )}

      {loading && !health ? (
        <div
          role="status"
          aria-label="Loading Supabase capacity and backup history…"
          className="grid grid-cols-1 gap-4 lg:grid-cols-2"
        >
          <div className="h-44 animate-pulse rounded-2xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]" />
          <div className="h-44 animate-pulse rounded-2xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]" />
        </div>
      ) : health ? (
        <>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card
              title="Database capacity"
              subtitle="Supabase Free Plan limit: 500 MB"
              right={
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-[var(--eflow-text)]">
                  <Database size={12} aria-hidden="true" />
                  {formatPercent(dbPercent)} used
                </span>
              }
            >
              <div className="space-y-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[22px] font-semibold tabular-nums text-[var(--eflow-text)]">
                    {formatByteSize(health.database.sizeBytes)}
                  </span>
                  <span className="text-xs tabular-nums text-[var(--eflow-text-muted)]">
                    of {formatByteSize(health.database.limitBytes)}
                  </span>
                </div>
                <div
                  className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--eflow-subtle)]"
                  role="progressbar"
                  aria-label="Database capacity used"
                  aria-valuenow={Math.round(dbPercent)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full transition-all ${meterToneClass(dbPercent)}`}
                    style={{ width: `${Math.max(dbPercent, 1.5)}%` }}
                  />
                </div>
                <dl className="grid grid-cols-2 gap-2 pt-1 text-xs sm:grid-cols-4">
                  <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/60 px-2.5 py-2">
                    <dt className="text-[11px] text-[var(--eflow-text-muted)]">Active users</dt>
                    <dd className="mt-0.5 font-semibold tabular-nums text-[var(--eflow-text)]">
                      {health.database.activeUsers.toLocaleString()}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/60 px-2.5 py-2">
                    <dt className="text-[11px] text-[var(--eflow-text-muted)]">Projects</dt>
                    <dd className="mt-0.5 font-semibold tabular-nums text-[var(--eflow-text)]">
                      {health.database.projects.toLocaleString()}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/60 px-2.5 py-2">
                    <dt className="text-[11px] text-[var(--eflow-text-muted)]">Tasks</dt>
                    <dd className="mt-0.5 font-semibold tabular-nums text-[var(--eflow-text)]">
                      {health.database.tasks.toLocaleString()}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/60 px-2.5 py-2">
                    <dt className="text-[11px] text-[var(--eflow-text-muted)]">Cron logs</dt>
                    <dd className="mt-0.5 font-semibold tabular-nums text-[var(--eflow-text)]">
                      {formatByteSize(health.database.cronLogBytes)}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>

            <Card
              title="File Storage capacity"
              subtitle="Supabase Free Plan limit: 1 GB"
              right={
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800">
                  <Sparkles size={11} aria-hidden="true" />
                  1600px JPEG compression active
                </span>
              }
            >
              <div className="space-y-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[22px] font-semibold tabular-nums text-[var(--eflow-text)]">
                    {formatByteSize(health.storage.totalBytes)}
                  </span>
                  <span className="text-xs tabular-nums text-[var(--eflow-text-muted)]">
                    of {formatByteSize(health.storage.limitBytes)} ·{" "}
                    {health.storage.totalFiles.toLocaleString()}{" "}
                    {health.storage.totalFiles === 1 ? "file" : "files"} (
                    {formatPercent(storagePercent)})
                  </span>
                </div>
                <div
                  className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--eflow-subtle)]"
                  role="progressbar"
                  aria-label="Storage capacity used"
                  aria-valuenow={Math.round(storagePercent)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full transition-all ${meterToneClass(storagePercent)}`}
                    style={{ width: `${Math.max(storagePercent, 1.5)}%` }}
                  />
                </div>
                <p className="text-xs leading-5 text-[var(--eflow-text-muted)]">
                  Receipt and evidence photos uploaded from Web and Mobile are automatically resized
                  to crisp 1600px JPEGs (~180–320 KB) while PDFs and documents stay untouched. All
                  evidence buckets enforce a 10 MB per-file cap.
                </p>
              </div>
            </Card>
          </div>

          <Card
            title="Automated Weekly Google Drive Backup"
            subtitle="Serverless encrypted Postgres dump + incremental receipt & evidence file sync"
            right={
              latestRun?.status === "completed" ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-800">
                  <ShieldCheck size={13} aria-hidden="true" />
                  Last verified {formatManilaDateTime(latestRun.completedAt || latestRun.createdAt)}
                </span>
              ) : latestRun?.status === "failed" ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-800">
                  <ShieldAlert size={13} aria-hidden="true" />
                  Last backup failed
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-900">
                  <CloudUpload size={13} aria-hidden="true" />
                  Awaiting first cloud run
                </span>
              )
            }
          >
            <div className="space-y-4">
              <dl className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/50 px-3 py-2.5">
                  <dt className="text-[11px] text-[var(--eflow-text-muted)]">Schedule</dt>
                  <dd className="mt-0.5 font-medium text-[var(--eflow-text)]">
                    {health.schedule.labelPht}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/50 px-3 py-2.5">
                  <dt className="text-[11px] text-[var(--eflow-text-muted)]">Destination</dt>
                  <dd className="mt-0.5 font-medium text-[var(--eflow-text)]">
                    {health.schedule.destination}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/50 px-3 py-2.5">
                  <dt className="text-[11px] text-[var(--eflow-text-muted)]">Encryption</dt>
                  <dd className="mt-0.5 inline-flex items-center gap-1 font-medium text-[var(--eflow-text)]">
                    <Lock size={11} aria-hidden="true" />
                    {health.schedule.encryption}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/50 px-3 py-2.5">
                  <dt className="text-[11px] text-[var(--eflow-text-muted)]">Retention</dt>
                  <dd className="mt-0.5 font-medium text-[var(--eflow-text)]">
                    Newest {health.schedule.retentionSnapshots} weekly snapshots
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/35 px-3.5 py-3">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--eflow-text)]">
                  <input
                    type="checkbox"
                    checked={includeStorage}
                    disabled={dispatching}
                    onChange={(event) => setIncludeStorage(event.target.checked)}
                    className="size-4 rounded border-[var(--eflow-border)] accent-[var(--eflow-primary)]"
                  />
                  <span>Include incremental Storage receipt &amp; evidence sync</span>
                </label>

                <div className="flex flex-wrap items-center gap-2">
                  {triggerStatus?.workflowUrl && (
                    <a
                      href={triggerStatus.workflowUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-3 text-xs font-medium text-[var(--eflow-text)] hover:bg-[var(--eflow-subtle)]"
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      Open GitHub Actions
                    </a>
                  )}
                  <WButton
                    variant="primary"
                    icon={<Play size={12} />}
                    disabled={dispatching || !triggerStatus?.configured}
                    onClick={() => void handleRunNow()}
                  >
                    {dispatching ? "Starting backup…" : "Run backup now"}
                  </WButton>
                </div>
              </div>

              {!triggerStatus?.configured && (
                <p className="text-xs leading-5 text-[var(--eflow-text-muted)]">
                  Scheduled Sunday 03:00AM PHT backups run automatically in GitHub Actions once the
                  4 GitHub Secrets in <code>docs/WEEKLY_BACKUP_SETUP.md</code> are configured. To
                  enable the 1-click <strong>Run backup now</strong> button here, add a
                  fine-grained <code>GITHUB_BACKUP_TOKEN</code> secret (Actions: Read/Write) to
                  Supabase Edge Function secrets.
                </p>
              )}
            </div>
          </Card>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
            <Card
              title="Recent cloud backup runs"
              subtitle="Recorded automatically by GitHub Actions after Google Drive upload (PHT)"
            >
              {health.recentRuns.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--eflow-border)] bg-[var(--eflow-subtle)]/40 px-4 py-6 text-center">
                  <CloudUpload
                    size={20}
                    aria-hidden="true"
                    className="mx-auto text-[var(--eflow-text-muted)]"
                  />
                  <p className="mt-2 text-xs font-medium text-[var(--eflow-text)]">
                    No cloud backups recorded yet
                  </p>
                  <p className="mx-auto mt-1 max-w-md text-xs text-[var(--eflow-text-muted)]">
                    Finish adding your Google Drive &amp; database secrets in GitHub Actions, then
                    trigger the workflow once to verify your first encrypted snapshot.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--eflow-border)] text-[11px] font-semibold text-[var(--eflow-text-muted)]">
                        <th className="py-2 pr-3">Snapshot</th>
                        <th className="py-2 pr-3">Completed (PHT)</th>
                        <th className="py-2 pr-3">Status</th>
                        <th className="py-2 pr-3">DB Archive</th>
                        <th className="py-2 pr-3">Storage</th>
                        <th className="py-2">Log</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--eflow-border)]">
                      {health.recentRuns.map((run) => (
                        <tr key={run.id} className="align-top">
                          <td className="py-2.5 pr-3">
                            <div className="font-mono text-[11.5px] font-medium text-[var(--eflow-text)]">
                              {run.snapshotId}
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--eflow-text-muted)]">
                              {run.triggerSource === "schedule" ? "Scheduled" : "Manual"}
                              {run.dbSha256 ? ` · SHA ${run.dbSha256.slice(0, 10)}` : ""}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3 tabular-nums text-[var(--eflow-text)]">
                            {formatManilaDateTime(run.completedAt || run.createdAt)}
                          </td>
                          <td className="py-2.5 pr-3">
                            {run.status === "completed" ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                                <CheckCircle2 size={11} aria-hidden="true" />
                                Verified
                              </span>
                            ) : (
                              <span
                                title={run.errorMessage || "Backup failed"}
                                className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-800"
                              >
                                <ShieldAlert size={11} aria-hidden="true" />
                                Failed
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 pr-3 tabular-nums text-[var(--eflow-text)]">
                            {run.dbEncryptedBytes > 0
                              ? formatByteSize(run.dbEncryptedBytes)
                              : "—"}
                          </td>
                          <td className="py-2.5 pr-3 tabular-nums text-[var(--eflow-text-muted)]">
                            {run.status === "completed"
                              ? `${run.storageTotalObjects} total (+${run.storageDeltaObjects} new)`
                              : run.errorMessage || "—"}
                          </td>
                          <td className="py-2.5">
                            {run.workflowRunUrl ? (
                              <a
                                href={run.workflowRunUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--eflow-primary)] hover:underline"
                              >
                                View
                                <ExternalLink size={11} aria-hidden="true" />
                              </a>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card
              title="Storage buckets"
              subtitle="Per-bucket usage and upload limits"
              right={
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--eflow-text-muted)]">
                  <HardDrive size={12} aria-hidden="true" />
                  {health.storage.buckets.length} buckets
                </span>
              }
            >
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--eflow-border)] text-[11px] font-semibold text-[var(--eflow-text-muted)]">
                      <th className="py-2 pr-3">Bucket</th>
                      <th className="py-2 pr-3 text-right">Files</th>
                      <th className="py-2 pr-3 text-right">Used</th>
                      <th className="py-2 text-right">Max/file</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--eflow-border)]">
                    {health.storage.buckets.map((bucket) => (
                      <tr key={bucket.id}>
                        <td className="py-2 pr-3 font-mono text-[11.5px] text-[var(--eflow-text)]">
                          {bucket.id}
                        </td>
                        <td className="py-2 pr-3 text-right tabular-nums text-[var(--eflow-text)]">
                          {bucket.fileCount.toLocaleString()}
                        </td>
                        <td className="py-2 pr-3 text-right tabular-nums text-[var(--eflow-text)]">
                          {formatByteSize(bucket.totalBytes)}
                        </td>
                        <td className="py-2 text-right tabular-nums text-[var(--eflow-text-muted)]">
                          {formatLimit(bucket.fileSizeLimitBytes)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-3 text-[11px] text-[var(--eflow-text-muted)]">
                Checked {formatManilaDateTime(health.checkedAt)} PHT
              </p>
            </Card>
          </div>
        </>
      ) : null}
    </div>
  );

  return embedded ? content : <div className="eflow-page-content">{content}</div>;
}
