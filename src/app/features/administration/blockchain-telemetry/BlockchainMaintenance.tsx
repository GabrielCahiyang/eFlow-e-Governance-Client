import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Layers,
  Link2,
  Play,
  RefreshCw,
  ShieldAlert,
  Wallet,
} from "lucide-react";
import { Button } from "../../../components/ui/button";
import { useToast } from "../../../components/ui/Toast";
import { WorkspaceHeader } from "../../../components/ui/workspace";
import { readableUiError } from "../../../shared/userFacingError";
import { fetchAdminSealOverview, triggerAdminSealStep } from "./telemetryService";
import type { AdminSealOverview } from "./types";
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

function formatPhDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.valueOf())) return "—";
  return PH_DATE_TIME_FMT.format(d);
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
  return state.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function BlockchainMaintenance({ embedded = false }: { embedded?: boolean }) {
  const { toast } = useToast();
  const [sealOverview, setSealOverview] = useState<AdminSealOverview | null>(null);
  const [sealLoading, setSealLoading] = useState(true);
  const [sealRefreshing, setSealRefreshing] = useState(false);
  const [sealError, setSealError] = useState("");
  const [steppingQueue, setSteppingQueue] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);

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

  useEffect(() => {
    void loadSealOverview(false);
  }, [loadSealOverview]);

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
      toast(readableUiError(caught, "Could not process the seal queue.", "write"), "error");
    } finally {
      setSteppingQueue(false);
    }
  };

  const counts = sealOverview?.counts ?? {
    confirmed: 0,
    pending: 0,
    review_ready: 0,
    failed: 0,
    total: 0,
  };
  const snapshots = sealOverview?.snapshots ?? [];

  return (
    <div className="eflow-bt" aria-label="Blockchain Sealing Maintenance">
      {!embedded && (
        <WorkspaceHeader
          title="Blockchain"
          description="Polygon Amoy wallet readiness, gas estimates, and on-chain project seal ledger."
        />
      )}

      {/* Row 1: Polygon Amoy Sealing (5 + 4 + 3) */}
      <section className="eflow-bt-bento" aria-label="Polygon Amoy Sealing">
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
                <span className="eflow-bt-hero-mono">{wallet?.balance_pol ?? "—"} POL</span>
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

      {/* Row 2: Seal Ledger History (12 cols) */}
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
    </div>
  );
}
