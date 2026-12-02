import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  Building2,
  Database,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  Trash2,
  Workflow,
} from "lucide-react";
import { Button } from "../../../components/ui/button";
import { useToast } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { readableUiError } from "../../../shared/userFacingError";
import {
  clearProcessMiningSnapshots,
  DEFAULT_PM_MAINTENANCE_CONFIG,
  fetchProcessMiningMaintenanceData,
  pruneProcessMiningRuns,
  saveProcessMiningMaintenanceConfig,
  validateProcessMiningMaintenanceConfig,
} from "./telemetryService";
import type {
  ProcessMiningMaintenanceConfig,
  ProcessMiningMaintenanceData,
  ProcessMiningRunRow,
} from "./types";
import "./blockchainTelemetry.css";

const PH_DATE_TIME_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  month: "2-digit",
  day: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

const PH_DATE_ONLY_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  month: "2-digit",
  day: "2-digit",
  year: "numeric",
});

const PH_CALENDAR_DAY_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Manila",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const PH_SHORT_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  month: "2-digit",
  day: "2-digit",
});

function formatPhDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.valueOf())) return "—";
  return PH_DATE_TIME_FMT.format(d);
}

function formatPhCalendarDate(ymd?: string | null): string {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd.trim())) return "";
  const d = new Date(`${ymd.trim()}T00:00:00+08:00`);
  if (!Number.isFinite(d.valueOf())) return "";
  return PH_DATE_ONLY_FMT.format(d);
}

interface ConfigDraft {
  enabled: boolean;
  bottleneckMedianHours: string;
  bottleneckP90Hours: string;
  snapshotRetentionDays: string;
}

function toConfigDraft(cfg: ProcessMiningMaintenanceConfig): ConfigDraft {
  return {
    enabled: cfg.enabled,
    bottleneckMedianHours: String(cfg.bottleneckMedianHours),
    bottleneckP90Hours: String(cfg.bottleneckP90Hours),
    snapshotRetentionDays: String(cfg.snapshotRetentionDays),
  };
}

function parseDraft(draft: ConfigDraft): {
  parsed: ProcessMiningMaintenanceConfig | null;
  error: string | null;
  invalidFields: { median?: boolean; p90?: boolean; retention?: boolean };
} {
  const invalidFields: { median?: boolean; p90?: boolean; retention?: boolean } = {};
  const medianRaw = draft.bottleneckMedianHours.trim();
  const p90Raw = draft.bottleneckP90Hours.trim();
  const retentionRaw = draft.snapshotRetentionDays.trim();

  if (!/^\d+$/.test(medianRaw)) {
    invalidFields.median = true;
    return {
      parsed: null,
      error: "Bottleneck Median must be a whole number (1–720 h).",
      invalidFields,
    };
  }
  if (!/^\d+$/.test(p90Raw)) {
    invalidFields.p90 = true;
    return {
      parsed: null,
      error: "Bottleneck P90/Max must be a whole number (4–2160 h).",
      invalidFields,
    };
  }
  if (!/^\d+$/.test(retentionRaw)) {
    invalidFields.retention = true;
    return {
      parsed: null,
      error: "Snapshot Retention must be a whole number (7–365 d).",
      invalidFields,
    };
  }

  const parsed: ProcessMiningMaintenanceConfig = {
    enabled: draft.enabled,
    bottleneckMedianHours: Number(medianRaw),
    bottleneckP90Hours: Number(p90Raw),
    snapshotRetentionDays: Number(retentionRaw),
  };

  const err = validateProcessMiningMaintenanceConfig(parsed);
  if (err) {
    if (parsed.bottleneckMedianHours < 1 || parsed.bottleneckMedianHours > 720) {
      invalidFields.median = true;
    }
    if (
      parsed.bottleneckP90Hours < 4 ||
      parsed.bottleneckP90Hours > 2160 ||
      parsed.bottleneckP90Hours < parsed.bottleneckMedianHours
    ) {
      invalidFields.p90 = true;
    }
    if (parsed.snapshotRetentionDays < 7 || parsed.snapshotRetentionDays > 365) {
      invalidFields.retention = true;
    }
    return { parsed: null, error: err, invalidFields };
  }

  return { parsed, error: null, invalidFields };
}

function buildLast7ManilaDays(runs: ProcessMiningRunRow[]): Array<{
  key: string;
  label: string;
  count: number;
}> {
  const counts = new Map<string, number>();
  for (const run of runs) {
    if (!run.created_at) continue;
    const d = new Date(run.created_at);
    if (!Number.isFinite(d.valueOf())) continue;
    const key = PH_CALENDAR_DAY_FMT.format(d);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const now = Date.now();
  const buckets: Array<{ key: string; label: string; count: number }> = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const dayDate = new Date(now - offset * 86_400_000);
    const key = PH_CALENDAR_DAY_FMT.format(dayDate);
    buckets.push({
      key,
      label: PH_SHORT_DATE_FMT.format(dayDate),
      count: counts.get(key) ?? 0,
    });
  }
  return buckets;
}

export function ProcessMiningMaintenanceSection() {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const medianInputId = useId();
  const p90InputId = useId();
  const retentionInputId = useId();

  const [pmData, setPmData] = useState<ProcessMiningMaintenanceData | null>(null);
  const [pmLoading, setPmLoading] = useState(true);
  const [pmRefreshing, setPmRefreshing] = useState(false);
  const [pmError, setPmError] = useState("");

  const [savedConfig, setSavedConfig] = useState<ProcessMiningMaintenanceConfig>(
    DEFAULT_PM_MAINTENANCE_CONFIG,
  );
  const [draft, setDraft] = useState<ConfigDraft>(() =>
    toConfigDraft(DEFAULT_PM_MAINTENANCE_CONFIG),
  );
  const [savingConfig, setSavingConfig] = useState(false);
  const [maintAction, setMaintAction] = useState<
    "clear_stale" | "purge_all" | "prune_runs" | null
  >(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "completed" | "failed">("all");

  const loadPmData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setPmRefreshing(true);
    else setPmLoading(true);
    setPmError("");
    try {
      const data = await fetchProcessMiningMaintenanceData();
      setPmData(data);
      setSavedConfig(data.config);
      setDraft(toConfigDraft(data.config));
    } catch (caught) {
      setPmError(
        readableUiError(caught, "Could not load Process Mining telemetry and settings.", "read"),
      );
    } finally {
      setPmLoading(false);
      setPmRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadPmData(false);
  }, [loadPmData]);

  const draftCheck = useMemo(() => parseDraft(draft), [draft]);
  const savedDraft = useMemo(() => toConfigDraft(savedConfig), [savedConfig]);
  const configDirty =
    draft.enabled !== savedDraft.enabled ||
    draft.bottleneckMedianHours.trim() !== savedDraft.bottleneckMedianHours ||
    draft.bottleneckP90Hours.trim() !== savedDraft.bottleneckP90Hours ||
    draft.snapshotRetentionDays.trim() !== savedDraft.snapshotRetentionDays;
  const differsFromDefaults =
    savedConfig.enabled !== DEFAULT_PM_MAINTENANCE_CONFIG.enabled ||
    savedConfig.bottleneckMedianHours !== DEFAULT_PM_MAINTENANCE_CONFIG.bottleneckMedianHours ||
    savedConfig.bottleneckP90Hours !== DEFAULT_PM_MAINTENANCE_CONFIG.bottleneckP90Hours ||
    savedConfig.snapshotRetentionDays !== DEFAULT_PM_MAINTENANCE_CONFIG.snapshotRetentionDays;

  const handleSaveConfig = async (event: FormEvent) => {
    event.preventDefault();
    if (savingConfig || !draftCheck.parsed) return;
    setSavingConfig(true);
    try {
      const saved = await saveProcessMiningMaintenanceConfig(draftCheck.parsed);
      setSavedConfig(saved);
      setDraft(toConfigDraft(saved));
      toast(
        saved.enabled
          ? "Process Mining settings saved."
          : "Process Mining paused and settings saved.",
        "success",
      );
      await loadPmData(true);
    } catch (caught) {
      toast(
        readableUiError(caught, "Could not save Process Mining settings.", "write"),
        "error",
      );
    } finally {
      setSavingConfig(false);
    }
  };

  const handleResetDraft = () => {
    if (configDirty) {
      setDraft(savedDraft);
      toast("Reverted unsaved threshold edits.", "info");
    } else if (differsFromDefaults) {
      setDraft(toConfigDraft(DEFAULT_PM_MAINTENANCE_CONFIG));
      toast("Loaded default values. Click Save to apply.", "info");
    }
  };

  const handleClearStaleSnapshots = async () => {
    if (maintAction || !pmData) return;
    const days = pmData.summary.retention_days;
    const confirmed = await confirmation.confirm({
      title: `Clear stale snapshots (> ${days}d)?`,
      description: `Deletes ${pmData.summary.stale_snapshot_count} cached Process Mining report(s) older than ${days} days. Offices can regenerate live reports anytime.`,
      actionLabel: "Clear stale",
      danger: true,
    });
    if (!confirmed) return;

    setMaintAction("clear_stale");
    try {
      const { deletedCount } = await clearProcessMiningSnapshots(days);
      toast(`Cleared ${deletedCount} stale snapshot${deletedCount === 1 ? "" : "s"}.`, "success");
      await loadPmData(true);
    } catch (caught) {
      toast(readableUiError(caught, "Could not clear stale snapshots.", "write"), "error");
    } finally {
      setMaintAction(null);
    }
  };

  const handlePurgeAllSnapshots = async () => {
    if (maintAction || !pmData) return;
    const confirmed = await confirmation.confirm({
      title: "Purge all cached snapshots?",
      description: `Permanently deletes all ${pmData.summary.snapshot_count} cached Process Mining snapshot(s) across all offices. Run audit logs are kept.`,
      actionLabel: "Purge all snapshots",
      danger: true,
    });
    if (!confirmed) return;

    setMaintAction("purge_all");
    try {
      const { deletedCount } = await clearProcessMiningSnapshots(null);
      toast(`Purged ${deletedCount} cached snapshot${deletedCount === 1 ? "" : "s"}.`, "success");
      await loadPmData(true);
    } catch (caught) {
      toast(readableUiError(caught, "Could not purge snapshots.", "write"), "error");
    } finally {
      setMaintAction(null);
    }
  };

  const handlePruneOldRuns = async () => {
    if (maintAction || !pmData) return;
    const confirmed = await confirmation.confirm({
      title: "Prune run logs older than 90 days?",
      description:
        "Permanently deletes Process Mining telemetry rows older than 90 days. Recent 90-day analytics and audit trail remain intact.",
      actionLabel: "Prune logs > 90d",
      danger: true,
    });
    if (!confirmed) return;

    setMaintAction("prune_runs");
    try {
      const { deletedCount } = await pruneProcessMiningRuns(90);
      toast(`Pruned ${deletedCount} run log${deletedCount === 1 ? "" : "s"} (> 90d).`, "success");
      await loadPmData(true);
    } catch (caught) {
      toast(readableUiError(caught, "Could not prune old run logs.", "write"), "error");
    } finally {
      setMaintAction(null);
    }
  };

  const runs = pmData?.runs ?? [];
  const analytics = useMemo(() => {
    const now = Date.now();
    const cutoff7d = now - 7 * 86_400_000;
    const cutoff30d = now - 30 * 86_400_000;

    let runs7d = 0;
    let runs30d = 0;
    let completedCount = 0;
    let durationSum = 0;
    let durationCount = 0;
    const offices = new Set<string>();
    const officeCounts = new Map<string, number>();

    let allOfficeCount = 0;
    let singleProjectCount = 0;
    let dateFilteredCount = 0;

    let conformanceSum = 0;
    let conformanceCount = 0;
    let eventsSum = 0;
    let bottlenecksTotal = 0;
    let reworkTotal = 0;

    for (const run of runs) {
      const ts = new Date(run.created_at).getTime();
      if (Number.isFinite(ts)) {
        if (ts >= cutoff7d) runs7d += 1;
        if (ts >= cutoff30d) runs30d += 1;
      }

      if (run.org_id || run.org_name) {
        offices.add(run.org_id || run.org_name || "");
      }
      const officeLabel = run.org_name?.trim() || "Unassigned";
      officeCounts.set(officeLabel, (officeCounts.get(officeLabel) ?? 0) + 1);

      if (run.project_id) singleProjectCount += 1;
      else allOfficeCount += 1;
      if (run.from_date || run.to_date) dateFilteredCount += 1;

      if (typeof run.duration_ms === "number" && Number.isFinite(run.duration_ms)) {
        durationSum += run.duration_ms;
        durationCount += 1;
      }

      if (run.status === "completed") {
        completedCount += 1;
        eventsSum += run.total_events;
        bottlenecksTotal += run.bottleneck_count;
        reworkTotal += run.rework_loops;
        if (typeof run.conformance_rate === "number" && Number.isFinite(run.conformance_rate)) {
          conformanceSum += run.conformance_rate;
          conformanceCount += 1;
        }
      }
    }

    const topOffices = Array.from(officeCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 5);
    const maxOfficeCount = topOffices[0]?.count ?? 1;

    return {
      runs7d,
      runs30d,
      officeCount: offices.size,
      avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
      successRate: runs.length > 0 ? Math.round((completedCount / runs.length) * 100) : null,
      sparkline: buildLast7ManilaDays(runs),
      topOffices,
      maxOfficeCount,
      allOfficeCount,
      singleProjectCount,
      dateFilteredCount,
      avgConformance:
        conformanceCount > 0 ? (conformanceSum / conformanceCount).toFixed(1) : null,
      avgEvents: completedCount > 0 ? Math.round(eventsSum / completedCount) : null,
      bottlenecksTotal,
      reworkTotal,
    };
  }, [runs]);

  const sparkMax = useMemo(
    () => Math.max(1, ...analytics.sparkline.map((b) => b.count)),
    [analytics.sparkline],
  );

  const filteredRuns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return runs.filter((run) => {
      if (statusFilter !== "all" && run.status !== statusFilter) return false;
      if (!q) return true;
      return (
        run.actor_name.toLowerCase().includes(q) ||
        (run.org_name || "").toLowerCase().includes(q) ||
        (run.project_title || "").toLowerCase().includes(q) ||
        (run.error_message || "").toLowerCase().includes(q)
      );
    });
  }, [runs, searchQuery, statusFilter]);

  const summary = pmData?.summary ?? {
    snapshot_count: 0,
    stale_snapshot_count: 0,
    oldest_snapshot_at: null,
    newest_snapshot_at: null,
    run_count: 0,
    retention_days: savedConfig.snapshotRetentionDays,
  };

  return (
    <div className="eflow-bt" aria-label="Process Mining Maintenance">
      {confirmation.dialog}

      {/* Row 1: Engine & Thresholds + Cache & Log Maintenance (6 + 6) */}
      <section className="eflow-bt-bento" aria-label="Process Mining Controls">
        <form
          className="eflow-bt-card eflow-bt-span-6"
          onSubmit={(e) => void handleSaveConfig(e)}
        >
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <SlidersHorizontal size={15} aria-hidden="true" />
              Engine &amp; Thresholds
            </h3>
            <span
              className={
                draft.enabled
                  ? "eflow-bt-pill eflow-bt-pill--positive"
                  : "eflow-bt-pill eflow-bt-pill--warning"
              }
            >
              {draft.enabled ? "Active" : "Paused"}
            </span>
          </div>

          {pmError && (
            <div role="alert" className="eflow-bt-alert eflow-bt-alert--danger">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{pmError}</span>
            </div>
          )}

          <div className="eflow-bt-toggle-row">
            <span className="eflow-bt-toggle-label">Live Process Mining</span>
            <button
              type="button"
              role="switch"
              aria-checked={draft.enabled}
              aria-label="Live Process Mining"
              disabled={pmLoading || savingConfig}
              className="eflow-bt-switch"
              onClick={() => setDraft((prev) => ({ ...prev, enabled: !prev.enabled }))}
            >
              <span className="eflow-bt-switch-thumb" />
            </button>
          </div>

          <div className="eflow-bt-inputs-row">
            <div className="eflow-bt-field">
              <label htmlFor={medianInputId}>Bottleneck Median (h)</label>
              <input
                id={medianInputId}
                type="text"
                inputMode="numeric"
                maxLength={4}
                disabled={pmLoading || savingConfig}
                aria-invalid={draftCheck.invalidFields.median || undefined}
                value={draft.bottleneckMedianHours}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, bottleneckMedianHours: e.target.value }))
                }
              />
              <span className="eflow-bt-field-hint">1–720</span>
            </div>

            <div className="eflow-bt-field">
              <label htmlFor={p90InputId}>Bottleneck P90/Max (h)</label>
              <input
                id={p90InputId}
                type="text"
                inputMode="numeric"
                maxLength={4}
                disabled={pmLoading || savingConfig}
                aria-invalid={draftCheck.invalidFields.p90 || undefined}
                value={draft.bottleneckP90Hours}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, bottleneckP90Hours: e.target.value }))
                }
              />
              <span className="eflow-bt-field-hint">4–2160</span>
            </div>

            <div className="eflow-bt-field">
              <label htmlFor={retentionInputId}>Snapshot Retention (d)</label>
              <input
                id={retentionInputId}
                type="text"
                inputMode="numeric"
                maxLength={3}
                disabled={pmLoading || savingConfig}
                aria-invalid={draftCheck.invalidFields.retention || undefined}
                aria-describedby={`${retentionInputId}-hint ${retentionInputId}-policy`}
                value={draft.snapshotRetentionDays}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, snapshotRetentionDays: e.target.value }))
                }
              />
              <span id={`${retentionInputId}-hint`} className="eflow-bt-field-hint">
                7–365 · Auto-archived daily
              </span>
            </div>
          </div>

          <p
            id={`${retentionInputId}-policy`}
            className="m-0 text-xs leading-relaxed text-[var(--eflow-text-muted)]"
          >
            Expired snapshots are automatically archived daily via <code>pg_cron</code> and
            ignored on load so offices always generate fresh reports.
          </p>

          {draftCheck.error && (
            <div role="alert" className="eflow-bt-alert eflow-bt-alert--danger">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{draftCheck.error}</span>
            </div>
          )}

          <div className="eflow-bt-actions">
            <Button
              type="submit"
              size="sm"
              disabled={pmLoading || savingConfig || !configDirty || Boolean(draftCheck.error)}
            >
              <Save size={13} aria-hidden="true" />
              {savingConfig ? "Saving…" : "Save"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pmLoading || savingConfig || (!configDirty && !differsFromDefaults)}
              onClick={handleResetDraft}
            >
              <RotateCcw size={13} aria-hidden="true" />
              Reset
            </Button>
          </div>
        </form>

        <article className="eflow-bt-card eflow-bt-span-6">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Database size={15} aria-hidden="true" />
              Cache &amp; Log Maintenance
            </h3>
            <div className="flex items-center gap-2">
              <span className="eflow-bt-pill eflow-bt-pill--info">Daily expiry · pg_cron</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pmLoading || pmRefreshing || Boolean(maintAction)}
                onClick={() => void loadPmData(true)}
              >
                <RefreshCw
                  size={13}
                  aria-hidden="true"
                  className={pmLoading || pmRefreshing ? "eflow-bt-spin" : ""}
                />
                Refresh
              </Button>
            </div>
          </div>

          <div className="eflow-bt-metric-strip">
            <div className="eflow-bt-tile">
              <span>Cached Snapshots</span>
              <strong>{summary.snapshot_count}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Stale (&gt; {summary.retention_days}d)</span>
              <strong className={summary.stale_snapshot_count > 0 ? "is-warning" : ""}>
                {summary.stale_snapshot_count}
              </strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Run Logs</span>
              <strong>{summary.run_count}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Latest Snapshot (PH)</span>
              <strong className="is-compact">{formatPhDateTime(summary.newest_snapshot_at)}</strong>
            </div>
          </div>

          <div className="eflow-bt-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pmLoading || Boolean(maintAction) || summary.stale_snapshot_count === 0}
              onClick={() => void handleClearStaleSnapshots()}
            >
              <Trash2 size={13} aria-hidden="true" />
              {maintAction === "clear_stale" ? "Clearing…" : "Clear stale"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pmLoading || Boolean(maintAction) || summary.snapshot_count === 0}
              onClick={() => void handlePurgeAllSnapshots()}
            >
              <Trash2 size={13} aria-hidden="true" />
              {maintAction === "purge_all" ? "Purging…" : "Purge all snapshots"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pmLoading || Boolean(maintAction) || summary.run_count === 0}
              onClick={() => void handlePruneOldRuns()}
            >
              <Trash2 size={13} aria-hidden="true" />
              {maintAction === "prune_runs" ? "Pruning…" : "Prune logs > 90d"}
            </Button>
          </div>
        </article>
      </section>

      {/* Row 2: Analytics (4 + 4 + 4) */}
      <section className="eflow-bt-bento" aria-label="Process Mining Analytics">
        <article className="eflow-bt-card eflow-bt-span-4">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Activity size={15} aria-hidden="true" />
              Usage Pulse
            </h3>
            <div className="flex items-center gap-1.5">
              <span className="eflow-bt-pill eflow-bt-pill--info">7d: {analytics.runs7d}</span>
              <span className="eflow-bt-pill eflow-bt-pill--neutral">30d: {analytics.runs30d}</span>
            </div>
          </div>

          <div className="eflow-bt-hero-row">
            <div>
              <span className="eflow-bt-eyebrow block">Total Runs</span>
              <span className="eflow-bt-hero-num">{summary.run_count}</span>
            </div>
          </div>

          <div className="eflow-bt-tri-strip">
            <div className="eflow-bt-tile">
              <span>Offices</span>
              <strong>{analytics.officeCount}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Avg Speed</span>
              <strong>
                {analytics.avgDurationMs != null ? `${analytics.avgDurationMs} ms` : "—"}
              </strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Success</span>
              <strong
                className={
                  analytics.successRate != null && analytics.successRate >= 90 ? "is-positive" : ""
                }
              >
                {analytics.successRate != null ? `${analytics.successRate}%` : "—"}
              </strong>
            </div>
          </div>

          <div className="eflow-bt-sparkline">
            <svg
              className="eflow-bt-sparkline-svg"
              viewBox="0 0 210 56"
              role="img"
              aria-label="Process mining runs over the last 7 days"
            >
              {analytics.sparkline.map((bucket, idx) => {
                const slotWidth = 30;
                const barWidth = 18;
                const x = idx * slotWidth + 6;
                const height =
                  bucket.count > 0 ? Math.max(6, Math.round((bucket.count / sparkMax) * 48)) : 3;
                const y = 52 - height;
                return (
                  <g key={bucket.key}>
                    <rect
                      x={x}
                      y={y}
                      width={barWidth}
                      height={height}
                      rx={3}
                      fill={bucket.count > 0 ? "var(--eflow-primary)" : "var(--eflow-border)"}
                    >
                      <title>{`${bucket.label}: ${bucket.count} run${bucket.count === 1 ? "" : "s"}`}</title>
                    </rect>
                  </g>
                );
              })}
            </svg>
            <div className="eflow-bt-sparkline-labels" aria-hidden="true">
              {analytics.sparkline.map((bucket) => (
                <span key={bucket.key}>{bucket.label}</span>
              ))}
            </div>
          </div>
        </article>

        <article className="eflow-bt-card eflow-bt-span-4">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Building2 size={15} aria-hidden="true" />
              Top Offices &amp; Scopes
            </h3>
          </div>

          {analytics.topOffices.length === 0 ? (
            <div className="eflow-bt-empty">No run activity yet.</div>
          ) : (
            <div className="eflow-bt-office-list">
              {analytics.topOffices.map((item) => {
                const pct = Math.max(6, Math.round((item.count / analytics.maxOfficeCount) * 100));
                return (
                  <div key={item.name} className="eflow-bt-office-row">
                    <div className="eflow-bt-office-head">
                      <span className="eflow-bt-office-name" title={item.name}>
                        {item.name}
                      </span>
                      <span className="eflow-bt-office-count">{item.count}</span>
                    </div>
                    <div className="eflow-bt-bar-track" aria-hidden="true">
                      <div
                        className="eflow-bt-bar-fill eflow-bt-bar-fill--primary"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="eflow-bt-scope-pills" aria-label="Run scope breakdown">
            <span className="eflow-bt-pill eflow-bt-pill--neutral">
              All Office: {analytics.allOfficeCount}
            </span>
            <span className="eflow-bt-pill eflow-bt-pill--info">
              Single Project: {analytics.singleProjectCount}
            </span>
            <span className="eflow-bt-pill eflow-bt-pill--warning">
              Date-Filtered: {analytics.dateFilteredCount}
            </span>
          </div>
        </article>

        <article className="eflow-bt-card eflow-bt-span-4">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Workflow size={15} aria-hidden="true" />
              Workflow Signals
            </h3>
          </div>

          <div className="eflow-bt-tiles">
            <div className="eflow-bt-tile">
              <span>Avg Conformance</span>
              <strong className="is-positive">
                {analytics.avgConformance != null ? `${analytics.avgConformance}%` : "—"}
              </strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Avg Events / Run</span>
              <strong>{analytics.avgEvents != null ? analytics.avgEvents : "—"}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Bottlenecks Found</span>
              <strong className={analytics.bottlenecksTotal > 0 ? "is-warning" : ""}>
                {analytics.bottlenecksTotal}
              </strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Rework Loops</span>
              <strong className={analytics.reworkTotal > 0 ? "is-negative" : ""}>
                {analytics.reworkTotal}
              </strong>
            </div>
          </div>
        </article>
      </section>

      {/* Row 3: Audit Log (12 cols) */}
      <section className="eflow-bt-bento" aria-label="Process Mining Audit Log">
        <article className="eflow-bt-card eflow-bt-span-12">
          <div className="eflow-bt-card-head">
            <div className="flex items-center gap-2">
              <h3 className="eflow-bt-card-title">Process Mining Audit Log</h3>
              <span className="eflow-bt-pill eflow-bt-pill--neutral">{filteredRuns.length}</span>
            </div>

            <div className="eflow-bt-controls">
              <div className="eflow-bt-search">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  maxLength={120}
                  aria-label="Search process mining runs"
                  placeholder="Search user, office, or project…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <div className="eflow-bt-seg" role="group" aria-label="Filter runs by status">
                {(["all", "completed", "failed"] as const).map((status) => (
                  <button
                    key={status}
                    type="button"
                    aria-pressed={statusFilter === status}
                    onClick={() => setStatusFilter(status)}
                  >
                    {status === "all" ? "All" : status === "completed" ? "Completed" : "Failed"}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {filteredRuns.length === 0 ? (
            <div className="eflow-bt-empty">
              {runs.length === 0
                ? "No process mining runs recorded yet."
                : "No matching process mining runs."}
            </div>
          ) : (
            <div className="eflow-bt-table-wrap">
              <table className="eflow-bt-table">
                <thead>
                  <tr>
                    <th>When (PH)</th>
                    <th>User</th>
                    <th>Office</th>
                    <th>Scope</th>
                    <th>Analyzed</th>
                    <th>Speed</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRuns.map((run) => {
                    const fromFmt = formatPhCalendarDate(run.from_date);
                    const toFmt = formatPhCalendarDate(run.to_date);
                    const dateTag =
                      fromFmt || toFmt ? `${fromFmt || "…"} – ${toFmt || "…"}` : "";
                    return (
                      <tr key={run.id}>
                        <td className="eflow-bt-tabular whitespace-nowrap">
                          {formatPhDateTime(run.created_at)}
                        </td>
                        <td>
                          <span className="eflow-bt-cell-primary">
                            {run.actor_name || "Unknown"}
                          </span>
                          {run.actor_role && (
                            <span className="eflow-bt-cell-sub">{run.actor_role}</span>
                          )}
                        </td>
                        <td>{run.org_name || "—"}</td>
                        <td>
                          <span className="eflow-bt-cell-primary">
                            {run.project_id
                              ? run.project_title || "Single Project"
                              : "All Office"}
                          </span>
                          {(dateTag || !run.include_completed) && (
                            <span className="eflow-bt-cell-sub">
                              {[dateTag, !run.include_completed ? "Active only" : ""]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          )}
                        </td>
                        <td className="eflow-bt-tabular whitespace-nowrap">
                          {run.projects_analyzed} proj · {run.total_events} events
                        </td>
                        <td className="eflow-bt-tabular whitespace-nowrap">
                          {run.duration_ms != null
                            ? `${run.duration_ms.toLocaleString("en-US")} ms`
                            : "—"}
                        </td>
                        <td>
                          <span
                            className={
                              run.status === "completed"
                                ? "eflow-bt-pill eflow-bt-pill--positive"
                                : "eflow-bt-pill eflow-bt-pill--negative"
                            }
                            title={run.error_message || undefined}
                          >
                            {run.status === "completed" ? "Completed" : "Failed"}
                          </span>
                          {run.status === "failed" && run.error_message && (
                            <span className="eflow-bt-cell-err" title={run.error_message}>
                              {run.error_message}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </article>
      </section>
    </div>
  );
}
