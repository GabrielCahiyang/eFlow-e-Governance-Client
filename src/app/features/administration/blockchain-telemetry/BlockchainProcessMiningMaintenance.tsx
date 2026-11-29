import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  Building2,
  Check,
  Copy,
  Database,
  ExternalLink,
  Layers,
  Link2,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Wallet,
  Workflow,
} from "lucide-react";
import { Button } from "../../../components/ui/button";
import { useToast } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { WorkspaceHeader } from "../../../components/ui/workspace";
import { readableUiError } from "../../../shared/userFacingError";
import {
  clearProcessMiningSnapshots,
  DEFAULT_PM_MAINTENANCE_CONFIG,
  fetchAdminSealOverview,
  fetchProcessMiningMaintenanceData,
  pruneProcessMiningRuns,
  saveProcessMiningMaintenanceConfig,
  triggerAdminSealStep,
  validateProcessMiningMaintenanceConfig,
} from "./telemetryService";
import type {
  AdminSealOverview,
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

function truncateHex(value?: string | null, head = 6, tail = 4): string {
  if (!value) return "—";
  const trimmed = value.trim();
  if (trimmed.length <= head + tail + 1) return trimmed;
  return `${trimmed.slice(0, head)}…${trimmed.slice(-tail)}`;
}

function polygonScanAddressUrl(address: string): string {
  return `https://amoy.polygonscan.com/address/${encodeURIComponent(address)}`;
}

function polygonScanTxUrl(txHash: string): string {
  return `https://amoy.polygonscan.com/tx/${encodeURIComponent(txHash)}`;
}

function sealStatePillClass(state: string): string {
  const s = state.toLowerCase();
  if (s === "confirmed") return "eflow-bt-pill eflow-bt-pill--positive";
  if (s === "failed") return "eflow-bt-pill eflow-bt-pill--negative";
  if (
    s === "review_ready" ||
    s === "queued" ||
    s === "preparing" ||
    s === "uploading" ||
    s === "broadcast" ||
    s === "confirming"
  ) {
    return "eflow-bt-pill eflow-bt-pill--warning";
  }
  return "eflow-bt-pill eflow-bt-pill--neutral";
}

function formatSealStateLabel(state: string): string {
  return state
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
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

export function BlockchainProcessMiningMaintenance({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const medianInputId = useId();
  const p90InputId = useId();
  const retentionInputId = useId();

  // Blockchain state
  const [sealOverview, setSealOverview] = useState<AdminSealOverview | null>(null);
  const [sealLoading, setSealLoading] = useState(true);
  const [sealRefreshing, setSealRefreshing] = useState(false);
  const [sealError, setSealError] = useState("");
  const [steppingQueue, setSteppingQueue] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);

  // Process mining state
  const [pmData, setPmData] = useState<ProcessMiningMaintenanceData | null>(null);
  const [pmLoading, setPmLoading] = useState(true);
  const [pmRefreshing, setPmRefreshing] = useState(false);
  const [pmError, setPmError] = useState("");

  // Config draft state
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

  // Run log filters
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "completed" | "failed">("all");

  const loadSealOverview = useCallback(async (isRefresh = false) => {
    if (isRefresh) setSealRefreshing(true);
    else setSealLoading(true);
    setSealError("");
    try {
      const data = await fetchAdminSealOverview();
      setSealOverview(data);
    } catch (caught) {
      setSealError(
        readableUiError(caught, "Could not load Polygon Amoy sealing overview.", "read"),
      );
    } finally {
      setSealLoading(false);
      setSealRefreshing(false);
    }
  }, []);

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
    void Promise.allSettled([loadSealOverview(false), loadPmData(false)]);
  }, [loadSealOverview, loadPmData]);

  // Wallet readiness derived strictly from pre-computed booleans (no float wei math)
  const wallet = sealOverview?.configuration.wallet;
  const walletBlocked = Boolean(
    wallet && (wallet.insufficient_balance || wallet.fee_exceeds_cap || !wallet.can_seal),
  );
  const walletLow = Boolean(wallet && !walletBlocked && wallet.low_balance);
  const walletBlockMessage = useMemo(() => {
    if (!wallet || !walletBlocked) return null;
    if (wallet.block_reason) return wallet.block_reason;
    if (wallet.insufficient_balance) return "Cannot seal — insufficient Amoy POL";
    if (wallet.fee_exceeds_cap) {
      return `Cannot seal — estimated fee exceeds ${wallet.max_fee_pol} POL cap`;
    }
    return "Cannot seal — wallet or RPC not ready";
  }, [wallet, walletBlocked]);

  const sealsRemaining = wallet?.estimated_seals_remaining ?? null;
  const sealsBarPct =
    sealsRemaining !== null
      ? Math.max(0, Math.min(100, Math.round((sealsRemaining / 20) * 100)))
      : 0;
  const sealsBarTone = walletBlocked
    ? "eflow-bt-bar-fill--danger"
    : walletLow
      ? "eflow-bt-bar-fill--warn"
      : "eflow-bt-bar-fill--ok";

  const handleCopyPublisher = async () => {
    const addr = wallet?.publisher_address;
    if (!addr) return;
    try {
      await navigator.clipboard.writeText(addr);
      setCopiedAddr(true);
      toast("Publisher address copied.", "success");
      window.setTimeout(() => setCopiedAddr(false), 1800);
    } catch {
      toast("Could not copy address.", "error");
    }
  };

  const handleStepQueue = async () => {
    if (steppingQueue) return;
    setSteppingQueue(true);
    try {
      await triggerAdminSealStep();
      toast("Seal queue worker step triggered.", "success");
      await loadSealOverview(true);
    } catch (caught) {
      const msg = readableUiError(caught, "Could not process the seal queue.", "write");
      toast(msg, "error");
    } finally {
      setSteppingQueue(false);
    }
  };

  // Config draft validation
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

  // Analytics computed from runs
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

  // Filtered audit log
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

  const counts = sealOverview?.counts ?? {
    confirmed: 0,
    pending: 0,
    review_ready: 0,
    failed: 0,
    total: 0,
  };
  const snapshots = sealOverview?.snapshots ?? [];
  const summary = pmData?.summary ?? {
    snapshot_count: 0,
    stale_snapshot_count: 0,
    oldest_snapshot_at: null,
    newest_snapshot_at: null,
    run_count: 0,
    retention_days: savedConfig.snapshotRetentionDays,
  };

  return (
    <div className="eflow-bt" aria-label="Blockchain Sealing and Process Mining Maintenance">
      {confirmation.dialog}
      {!embedded && (
        <WorkspaceHeader
          title="Blockchain & Process Mining"
          description="Polygon Amoy wallet readiness, seal ledger, Process Mining thresholds, cache maintenance, and run telemetry."
        />
      )}

      {/* ── ROW 1: Polygon Amoy Sealing (5 + 4 + 3) ── */}
      <section className="eflow-bt-bento" aria-label="Polygon Amoy Sealing">
        {/* Card 1: Wallet & POL Readiness (5 cols) */}
        <article className="eflow-bt-card eflow-bt-span-5">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Wallet size={15} aria-hidden="true" />
              Wallet &amp; POL Readiness
            </h3>
            {wallet ? (
              walletBlocked ? (
                <span className="eflow-bt-pill eflow-bt-pill--negative">Blocked</span>
              ) : walletLow ? (
                <span className="eflow-bt-pill eflow-bt-pill--warning">Low POL</span>
              ) : (
                <span className="eflow-bt-pill eflow-bt-pill--positive">Ready</span>
              )
            ) : (
              <span className="eflow-bt-pill eflow-bt-pill--neutral">
                {sealLoading ? "Checking…" : "Unavailable"}
              </span>
            )}
          </div>

          {sealError && (
            <div role="alert" className="eflow-bt-alert eflow-bt-alert--danger">
              <ShieldAlert size={15} aria-hidden="true" />
              <span>{sealError}</span>
            </div>
          )}

          {walletBlockMessage && (
            <div role="alert" className="eflow-bt-alert eflow-bt-alert--danger">
              <ShieldAlert size={15} aria-hidden="true" />
              <span>{walletBlockMessage}</span>
            </div>
          )}

          {walletLow && (
            <div role="status" className="eflow-bt-alert eflow-bt-alert--warning">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{wallet?.block_reason || "Low POL — < 5 seals left"}</span>
            </div>
          )}

          {sealLoading && !sealOverview ? (
            <div className="eflow-bt-skeleton" role="status" aria-label="Loading wallet status" />
          ) : (
            <>
              <div className="eflow-bt-hero-row">
                <span className="eflow-bt-hero-mono">
                  {wallet?.balance_pol ?? "—"} POL
                </span>
              </div>

              <div className="eflow-bt-bar-group">
                <div className="eflow-bt-bar-meta">
                  <span>Seal runway</span>
                  <strong>
                    {sealsRemaining !== null ? `${sealsRemaining} est. seals left` : "—"}
                  </strong>
                </div>
                <div className="eflow-bt-bar-track" aria-hidden="true">
                  <div
                    className={`eflow-bt-bar-fill ${sealsBarTone}`}
                    style={{ width: `${sealsBarPct}%` }}
                  />
                </div>
              </div>

              <dl className="eflow-bt-kv">
                <dt>Est. gas / seal</dt>
                <dd>
                  {wallet?.estimated_fee_pol
                    ? `~${wallet.estimated_fee_pol} POL${
                        wallet.gas_price_gwei ? ` · ${wallet.gas_price_gwei} Gwei` : ""
                      }`
                    : "—"}
                </dd>

                <dt>Fee cap</dt>
                <dd>{wallet?.max_fee_pol ?? "0.03"} POL</dd>

                <dt>Publisher</dt>
                <dd>
                  {wallet?.publisher_address ? (
                    <>
                      <a
                        className="eflow-bt-link eflow-bt-mono"
                        href={polygonScanAddressUrl(wallet.publisher_address)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={wallet.publisher_address}
                      >
                        {truncateHex(wallet.publisher_address)}
                        <ExternalLink size={11} aria-hidden="true" />
                      </a>
                      <button
                        type="button"
                        className="eflow-bt-icon-btn"
                        aria-label="Copy publisher address"
                        title="Copy publisher address"
                        onClick={() => void handleCopyPublisher()}
                      >
                        {copiedAddr ? <Check size={12} /> : <Copy size={12} />}
                      </button>
                    </>
                  ) : (
                    "—"
                  )}
                </dd>
              </dl>
            </>
          )}
        </article>

        {/* Card 2: Network & Contract (4 cols) */}
        <article className="eflow-bt-card eflow-bt-span-4">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Link2 size={15} aria-hidden="true" />
              Network &amp; Contract
            </h3>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={sealLoading || sealRefreshing}
              onClick={() => void loadSealOverview(true)}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={sealLoading || sealRefreshing ? "eflow-bt-spin" : ""}
              />
              Refresh
            </Button>
          </div>

          <dl className="eflow-bt-kv" style={{ borderTop: 0, paddingTop: 0 }}>
            <dt>Mode</dt>
            <dd>
              {sealOverview ? (
                <span
                  className={
                    sealOverview.configuration.mode === "live"
                      ? "eflow-bt-pill eflow-bt-pill--positive"
                      : "eflow-bt-pill eflow-bt-pill--warning"
                  }
                >
                  {sealOverview.configuration.mode === "live" ? "Live" : "Simulation"}
                </span>
              ) : (
                "—"
              )}
            </dd>

            <dt>Chain</dt>
            <dd>Polygon Amoy · {sealOverview?.configuration.chain_id ?? 80002}</dd>

            <dt>RPC</dt>
            <dd>
              {wallet ? (
                <>
                  <span
                    className={
                      wallet.rpc_connected
                        ? "eflow-bt-pill eflow-bt-pill--positive"
                        : "eflow-bt-pill eflow-bt-pill--negative"
                    }
                    title={wallet.rpc_host || undefined}
                  >
                    {wallet.rpc_connected ? "Connected" : "Offline"}
                  </span>
                  {wallet.block_number != null && (
                    <span className="eflow-bt-mono text-[11px] text-[var(--eflow-text-muted)]">
                      #{wallet.block_number.toLocaleString("en-US")}
                    </span>
                  )}
                </>
              ) : (
                "—"
              )}
            </dd>

            <dt>Contract</dt>
            <dd>
              {wallet?.contract_address ? (
                <>
                  <a
                    className="eflow-bt-link eflow-bt-mono"
                    href={polygonScanAddressUrl(wallet.contract_address)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={wallet.contract_address}
                  >
                    {truncateHex(wallet.contract_address)}
                  </a>
                  <span
                    className={
                      wallet.contract_verified
                        ? "eflow-bt-pill eflow-bt-pill--positive"
                        : "eflow-bt-pill eflow-bt-pill--warning"
                    }
                  >
                    {wallet.contract_verified ? "Verified" : "Unverified"}
                  </span>
                </>
              ) : (
                "—"
              )}
            </dd>

            <dt>Checked</dt>
            <dd>{formatPhDateTime(wallet?.checked_at)}</dd>
          </dl>
        </article>

        {/* Card 3: Seal Queue & Totals (3 cols) */}
        <article className="eflow-bt-card eflow-bt-span-3">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Layers size={15} aria-hidden="true" />
              Seal Queue
            </h3>
            <span className="eflow-bt-pill eflow-bt-pill--neutral">{counts.total} total</span>
          </div>

          <div className="eflow-bt-tiles">
            <div className="eflow-bt-tile">
              <span>Confirmed</span>
              <strong className="is-positive">{counts.confirmed}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Pending</span>
              <strong className={counts.pending > 0 ? "is-warning" : ""}>{counts.pending}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Failed</span>
              <strong className={counts.failed > 0 ? "is-negative" : ""}>{counts.failed}</strong>
            </div>
            <div className="eflow-bt-tile">
              <span>Last Sealed</span>
              <strong className="is-compact">
                {formatPhDateTime(sealOverview?.last_sealed_at)}
              </strong>
            </div>
          </div>

          {counts.pending > 0 && (
            <div className="eflow-bt-actions">
              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={steppingQueue || sealLoading}
                onClick={() => void handleStepQueue()}
              >
                <Play size={13} aria-hidden="true" />
                {steppingQueue ? "Processing…" : "Process queue"}
              </Button>
            </div>
          )}
        </article>
      </section>

      {/* ── ROW 2: Seal Ledger History (12 cols) ── */}
      <section className="eflow-bt-bento" aria-label="Seal Ledger History">
        <article className="eflow-bt-card eflow-bt-span-12">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">Seal Ledger</h3>
            <span className="eflow-bt-pill eflow-bt-pill--neutral">
              {snapshots.length} record{snapshots.length === 1 ? "" : "s"}
            </span>
          </div>

          {snapshots.length === 0 ? (
            <div className="eflow-bt-empty">No blockchain seal records yet.</div>
          ) : (
            <div className="eflow-bt-table-wrap">
              <table className="eflow-bt-table">
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Ver</th>
                    <th>State</th>
                    <th>Tx Hash</th>
                    <th>Block</th>
                    <th>Updated (PH)</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshots.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <span className="eflow-bt-cell-primary">
                          {row.project_title || truncateHex(row.project_id, 8, 4)}
                        </span>
                        {row.error && (
                          <span className="eflow-bt-cell-err" title={row.error}>
                            {row.error}
                          </span>
                        )}
                      </td>
                      <td className="eflow-bt-mono">v{row.version}</td>
                      <td>
                        <span className={sealStatePillClass(row.state)}>
                          {formatSealStateLabel(row.state)}
                        </span>
                      </td>
                      <td className="eflow-bt-mono">
                        {row.tx_hash ? (
                          <a
                            className="eflow-bt-link"
                            href={polygonScanTxUrl(row.tx_hash)}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={row.tx_hash}
                          >
                            {truncateHex(row.tx_hash, 8, 6)}
                            <ExternalLink size={11} aria-hidden="true" />
                          </a>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="eflow-bt-mono">
                        {row.block_number != null
                          ? `#${row.block_number.toLocaleString("en-US")}`
                          : "—"}
                      </td>
                      <td className="eflow-bt-tabular">
                        {formatPhDateTime(row.confirmed_at || row.approved_at || row.created_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>
      </section>

      {/* ── ROW 3: Process Mining Maintenance (6 + 6) ── */}
      <section className="eflow-bt-bento" aria-label="Process Mining Maintenance">
        {/* Engine & Thresholds (6 cols) */}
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
                value={draft.snapshotRetentionDays}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, snapshotRetentionDays: e.target.value }))
                }
              />
              <span className="eflow-bt-field-hint">7–365</span>
            </div>
          </div>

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

        {/* Cache & Log Maintenance (6 cols) */}
        <article className="eflow-bt-card eflow-bt-span-6">
          <div className="eflow-bt-card-head">
            <h3 className="eflow-bt-card-title">
              <Database size={15} aria-hidden="true" />
              Cache &amp; Log Maintenance
            </h3>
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

      {/* ── ROW 4: Process Mining Analytics (4 + 4 + 4) ── */}
      <section className="eflow-bt-bento" aria-label="Process Mining Analytics">
        {/* Usage Pulse (4 cols) */}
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
              <strong className={analytics.successRate != null && analytics.successRate >= 90 ? "is-positive" : ""}>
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

        {/* Top Offices & Scopes (4 cols) */}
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
                const pct = Math.max(
                  6,
                  Math.round((item.count / analytics.maxOfficeCount) * 100),
                );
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

        {/* Workflow Signals (4 cols) */}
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

      {/* ── ROW 5: Process Mining Audit Log (12 cols) ── */}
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
