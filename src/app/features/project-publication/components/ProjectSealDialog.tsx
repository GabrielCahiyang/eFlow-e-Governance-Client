import { readableUiError } from '../../../shared/userFacingError';
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  LoaderCircle,
  LockKeyhole,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { BoundedTextarea } from "../../../components/ui/BoundedInput";
import { Modal } from "../../../components/ui/Modal";
import { Button } from "../../../components/ui/button";
import { useToast, type ToastType } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { INPUT_LIMITS, textLengthError } from "../../../shared/inputLimits";
import {
  advanceSealQueue,
  approveSeal,
  discardSeal,
  loadSealConfiguration,
  loadSealStatus,
  prepareSeal,
  retrySeal,
} from "../services/publicationService";
import { isSealPending, publicRecordUrl, sealLabels } from "../presentation";
import type {
  ProjectSeal,
  SealConfiguration,
  SealWalletHealth,
} from "../types";
import { ArchivePreview } from "./ArchivePreview";
import "../publication.css";

function formatWeiToPol(wei: bigint, decimals = 6): string {
  const negative = wei < 0n;
  const abs = negative ? -wei : wei;
  const scale = 10n ** BigInt(18 - decimals);
  const scaled = abs / scale;
  const divisor = 10n ** BigInt(decimals);
  const whole = scaled / divisor;
  const frac = scaled % divisor;
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fracFormatted = frac.toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${wholeFormatted}.${fracFormatted}`;
}

function estimateBalanceAfterSeal(
  wallet: SealWalletHealth | null | undefined,
): string | null {
  if (!wallet?.balance_wei || !wallet?.estimated_fee_wei) return null;
  try {
    const remaining = BigInt(wallet.balance_wei) - BigInt(wallet.estimated_fee_wei);
    return `${formatWeiToPol(remaining, 6)} POL`;
  } catch {
    return null;
  }
}

function formatManifestFingerprint(hash: string | null | undefined): string {
  if (!hash) return "—";
  if (hash.length <= 26) return hash;
  return `${hash.slice(0, 14)}…${hash.slice(-10)}`;
}

function formatPhDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    month: "2-digit",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(parsed);
}

export function ProjectSealDialog({
  projectId,
  title,
  onClose,
}: {
  projectId: string;
  title: string;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const [seal, setSeal] = useState<ProjectSeal | null>(null),
    [config, setConfig] = useState<SealConfiguration | null>(null);
  const [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [busyAction, setBusyAction] = useState<string | null>(null),
    [error, setError] = useState(""),
    [reviewed, setReviewed] = useState(false),
    [correction, setCorrection] = useState(""),
    [correctionTouched, setCorrectionTouched] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false),
    [quoteConfig, setQuoteConfig] = useState<SealConfiguration | null>(null),
    [quoteLoading, setQuoteLoading] = useState(false),
    [quoteError, setQuoteError] = useState("");
  const quoteRequestRef = useRef(0);
  const correctionId = useId();
  const refresh = useCallback(async () => {
    const status = await loadSealStatus(projectId);
    setSeal(status.snapshot);
  }, [projectId]);
  // Configuration determines whether Prepare/Publish are enabled and carries
  // live Polygon Amoy wallet/gas readiness so the Head can re-check in place.
  const reloadConfig = useCallback(async () => {
    setBusy(true);
    setBusyAction("config");
    try {
      setConfig(await loadSealConfiguration());
      setError("");
    } catch (e) {
      const message =
        e instanceof Error && e.message
          ? e.message
          : "The blockchain sealing service is unavailable. Try again shortly.";
      setError(message);
      toast(message, "error");
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }, [toast]);
  const refreshConfirmQuote = useCallback(async () => {
    const reqId = ++quoteRequestRef.current;
    setQuoteLoading(true);
    setQuoteError("");
    try {
      const fresh = await loadSealConfiguration();
      if (quoteRequestRef.current !== reqId) return;
      setQuoteConfig(fresh);
      setConfig(fresh);
    } catch (e) {
      if (quoteRequestRef.current !== reqId) return;
      setQuoteConfig(null);
      setQuoteError(
        readableUiError(
          e,
          "Could not verify live POL balance and gas quote.",
          "read",
        ),
      );
    } finally {
      if (quoteRequestRef.current === reqId) {
        setQuoteLoading(false);
      }
    }
  }, []);
  useEffect(() => {
    let active = true;
    Promise.allSettled([loadSealStatus(projectId), loadSealConfiguration()])
      .then(([status, c]) => {
        if (active) {
          if (status.status === "fulfilled") setSeal(status.value.snapshot);
          else
            setError(
              status.reason instanceof Error
                ? status.reason.message
                : "Could not load the saved publication.",
            );
          if (c.status === "fulfilled") setConfig(c.value);
          else if (status.status === "fulfilled")
            setError(
              c.reason instanceof Error && c.reason.message
                ? `${c.reason.message} You can still review the saved record.`
                : "The blockchain sealing service is unavailable. You can still review the saved record.",
            );
        }
      })
      .catch((e) => {
        if (active) setError(readableUiError(e, "We couldn’t load the publication record.", 'read'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId]);
  useEffect(() => {
    if (!isSealPending(seal?.state) || !seal?.id) return;
    let active = true;
    let inFlight = false;
    const snapshotId = seal.id;
    const prevState = seal.state;
    const poll = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try {
        await advanceSealQueue(snapshotId).catch(() => undefined);
        if (!active) return;
        const status = await loadSealStatus(projectId);
        if (active) {
          setSeal(status.snapshot);
          setError("");
          if (
            status.snapshot?.state !== prevState &&
            !isSealPending(status.snapshot?.state)
          ) {
            void loadSealConfiguration()
              .then((fresh) => {
                if (active) setConfig(fresh);
              })
              .catch(() => undefined);
          }
        }
      } catch (e) {
        if (active) {
          setError(
            readableUiError(
              e,
              "We couldn’t check the latest publication status.",
              "read",
            ),
          );
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [projectId, seal?.id, seal?.state]);
  const act = async (
    action: () => Promise<unknown>,
    successMessage: string,
    options?: { actionKey?: string; toastType?: ToastType },
  ) => {
    if (busy) return;
    setBusy(true);
    setBusyAction(options?.actionKey ?? "action");
    setError("");
    try {
      await action();
      await refresh();
      setReviewed(false);
      toast(successMessage, options?.toastType ?? "success");
    } catch (e) {
      const message = readableUiError(e, "Could not save publication.", "write");
      setError(message);
      toast(message, "error");
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };
  const handleDiscard = async (sealId: string) => {
    if (busy) return;
    const accepted = await confirmation.confirm({
      title: "Discard publication preview?",
      description:
        "Discard this prepared preview and any uploaded publication copies? The archived project stays private.",
      actionLabel: "Discard preview",
      danger: true,
    });
    if (!accepted) return;
    await act(() => discardSeal(sealId), "Publication preview discarded.", {
      actionKey: "discard",
      toastType: "info",
    });
  };
  const ready = seal?.state === "review_ready",
    sealed = seal?.state === "confirmed",
    needsConsent = ready || (seal?.state === "failed" && !!seal.approved_at);
  const liveWalletBlocked = Boolean(
    config?.mode === "live" && config.wallet && !config.wallet.can_seal,
  );
  const correctionError = textLengthError(correction, "Correction note", {
    required: true,
    min: 10,
    max: INPUT_LIMITS.COMMENT,
  });
  const visibleCorrectionError =
    correctionTouched || correction.length > 0 ? correctionError : "";
  const publishDisabled =
    busy ||
    !reviewed ||
    !config?.worker_enabled ||
    (config.mode === "live" && (!config.configured || liveWalletBlocked));
  const prepareDisabled = busy || !config?.worker_enabled;
  const retryDisabled =
    busy ||
    (needsConsent && !reviewed) ||
    !config?.worker_enabled ||
    (Boolean(seal?.approved_at) && liveWalletBlocked);
  const correctionDisabled =
    busy || !config?.worker_enabled || Boolean(correctionError);

  const openConfirmModal = () => {
    if (publishDisabled || !seal) return;
    setConfirmOpen(true);
    void refreshConfirmQuote();
  };

  const closeConfirmModal = () => {
    if (busy) return;
    quoteRequestRef.current += 1;
    setConfirmOpen(false);
    setQuoteError("");
    setQuoteLoading(false);
  };

  const confirmEffectiveConfig = quoteConfig ?? config;
  const confirmIsLive = confirmEffectiveConfig?.mode !== "simulation";
  const quoteWallet = quoteConfig?.wallet ?? null;
  const balanceAfterSeal = estimateBalanceAfterSeal(quoteWallet);
  const quoteCheckedAt = formatPhDateTime(quoteWallet?.checked_at);
  const confirmSubmitDisabled =
    quoteLoading ||
    busy ||
    Boolean(quoteError) ||
    !quoteConfig?.worker_enabled ||
    (confirmIsLive &&
      (!quoteConfig?.configured || !quoteWallet || !quoteWallet.can_seal));

  const handleConfirmSeal = async () => {
    if (!seal || confirmSubmitDisabled) return;
    setBusy(true);
    setBusyAction("publish");
    setError("");
    setQuoteError("");
    try {
      await approveSeal(seal);
      setConfirmOpen(false);
      await refresh();
      setReviewed(false);
      toast(
        confirmIsLive
          ? "Publication submitted for sealing."
          : "Publication simulation started.",
        "success",
      );
    } catch (e) {
      const message = readableUiError(
        e,
        "Could not submit publication for sealing.",
        "write",
      );
      setQuoteError(message);
      setError(message);
      toast(message, "error");
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  return (
    <>
    <Modal
      isOpen
      title="Seal project on blockchain"
      description={title}
      width="max-w-5xl"
      className="project-seal-dialog"
      preventClose={busy || confirmOpen}
      onClose={onClose}
      footer={
        <div className="project-seal-footer">
          <span>
            <LockKeyhole size={15} />
            Polygon Amoy · testnet
          </span>
          <div>
            <Button variant="outline" disabled={busy} onClick={onClose}>
              Close
            </Button>
            {ready && (
              <Button
                disabled={publishDisabled}
                onClick={openConfirmModal}
              >
                <ShieldCheck size={16} />
                {busy && busyAction === "publish"
                  ? "Working…"
                  : config?.mode === "simulation"
                    ? "Run simulation"
                    : "Publish and seal"}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {error && (
        <div className="project-seal-error" role="alert">
          <AlertTriangle size={20} />
          <div>
            <strong>Publication needs attention</strong>
            <p>{error}</p>
          </div>
        </div>
      )}
      {loading ? (
        <div className="project-seal-loading" role="status">
          <LoaderCircle size={26} className="animate-spin" />
          Checking publication…
        </div>
      ) : (
        <>
          {!config && (
            <div className="project-seal-note" role="status">
              Publishing status could not be checked, so sealing is paused. You
              can still review saved records.{" "}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void reloadConfig()}
              >
                {busy && busyAction === "config" ? "Working…" : "Check again"}
              </Button>
            </div>
          )}
          {config && !config.worker_enabled && (
            <div className="project-seal-note">
              Publishing is unavailable right now. You can still view saved seals. Ask your administrator to restore publishing before preparing a new seal.
            </div>
          )}
          <div
            className={`project-seal-status ${sealed ? "is-sealed" : ""}`}
            role="status"
          >
            {sealed ? (
              <CheckCircle2 size={28} />
            ) : isSealPending(seal?.state) ? (
              <LoaderCircle size={28} className="animate-spin" />
            ) : (
              <ShieldCheck size={28} />
            )}
            <div>
              <strong>
                {seal ? sealLabels[seal.state] : "Archived · Not sealed"}
              </strong>
              <p>
                {sealed
                  ? "This reviewed version has a confirmed Amoy certificate."
                  : config?.message ||
                    "Your archived project stays private until you approve publication."}
              </p>
            </div>
          </div>
          {config?.mode === "live" && config.wallet && (
            <div
              className={`project-seal-wallet-strip ${
                !config.wallet.can_seal
                  ? "is-blocked"
                  : config.wallet.low_balance
                    ? "is-low"
                    : "is-ready"
              }`}
            >
              <div className="project-seal-wallet-metrics">
                <div className="project-seal-wallet-metric">
                  <span>Wallet balance</span>
                  <strong className="tabular-nums">
                    {config.wallet.balance_pol ?? "—"} POL
                  </strong>
                </div>
                <div className="project-seal-wallet-metric">
                  <span>Est. gas cost</span>
                  <strong className="tabular-nums">
                    ~{config.wallet.estimated_fee_pol ?? "—"} POL
                    {config.wallet.gas_price_gwei ? (
                      <small> · {config.wallet.gas_price_gwei} Gwei</small>
                    ) : null}
                  </strong>
                </div>
                <div className="project-seal-wallet-metric">
                  <span>Seals remaining</span>
                  <strong className="tabular-nums">
                    {config.wallet.estimated_seals_remaining ?? "—"}
                  </strong>
                </div>
                <div className="project-seal-wallet-badge">
                  {!config.wallet.can_seal ? (
                    <span className="project-seal-pill is-danger">
                      <AlertTriangle size={14} aria-hidden="true" />
                      Sealing blocked
                    </span>
                  ) : config.wallet.low_balance ? (
                    <span className="project-seal-pill is-warning">
                      <AlertTriangle size={14} aria-hidden="true" />
                      Low POL
                    </span>
                  ) : (
                    <span className="project-seal-pill is-ready" role="status">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      Sufficient POL · Ready to seal
                    </span>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void reloadConfig()}
                    aria-label="Refresh POL balance and gas quote"
                    title="Refresh POL balance and gas quote"
                  >
                    <RefreshCw
                      size={14}
                      className={
                        busy && busyAction === "config"
                          ? "animate-spin"
                          : undefined
                      }
                      aria-hidden="true"
                    />
                  </Button>
                </div>
              </div>
              {!config.wallet.can_seal ? (
                <div className="project-seal-wallet-alert is-danger" role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>
                    {config.wallet.block_reason ||
                      "Insufficient Polygon Amoy POL balance to seal this project. Ask an Admin to top up the sealing wallet."}
                  </span>
                </div>
              ) : config.wallet.low_balance ? (
                <div className="project-seal-wallet-alert is-warning" role="status">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>
                    Low POL balance — fewer than 5 seals remaining. Notify an Admin to top up soon.
                  </span>
                </div>
              ) : null}
            </div>
          )}
          {seal?.error && (
            <div
              className={
                seal.state === "failed"
                  ? "project-seal-error"
                  : "project-seal-note"
              }
              role={seal.state === "failed" ? "alert" : "status"}
            >
              {seal.error}
            </div>
          )}
          {(!seal ||
            seal.state === "cancelled" ||
            seal.state === "simulation") && (
            <div className="project-seal-intro">
              <h3>Review first. Publish once.</h3>
              <p>
                Prepare a permanent copy of project details, tasks, subtasks,
                budgets, reviews and evidence. Account passwords, personnel
                health records and private personnel files are excluded.
              </p>
              <p>
                After approval, this version is locked. Later corrections keep
                the original certificate.
              </p>
              <Button
                disabled={prepareDisabled}
                onClick={() =>
                  void act(
                    () => prepareSeal(projectId),
                    "Publication preview prepared.",
                    { actionKey: "prepare" },
                  )
                }
              >
                {busy && busyAction === "prepare"
                  ? "Working…"
                  : "Prepare project preview"}
              </Button>
            </div>
          )}
          {seal?.manifest && (
            <ArchivePreview
              seal={seal}
              onError={setError}
              onBusy={setBusy}
              onUpdated={async () => {
                await refresh();
                setReviewed(false);
              }}
            />
          )}
          {needsConsent && (
            <div className="project-seal-review">
              <label>
                <input
                  type="checkbox"
                  checked={reviewed}
                  disabled={busy}
                  onChange={(e) => setReviewed(e.target.checked)}
                />
                <span>
                  I reviewed the full record and files. I understand this
                  publishes them publicly and locks this project version.
                </span>
              </label>
              {ready && (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleDiscard(seal.id)}
                >
                  {busy && busyAction === "discard"
                    ? "Working…"
                    : "Discard preview"}
                </Button>
              )}
            </div>
          )}
          {seal?.state === "failed" && (
            <>
              <Button
                disabled={retryDisabled}
                onClick={() =>
                  void act(
                    () => retrySeal(seal.id),
                    "Publication retry started.",
                    { actionKey: "retry" },
                  )
                }
              >
                {busy && busyAction === "retry"
                  ? "Working…"
                  : "Retry saved publication"}
              </Button>
              {!seal.approved_at && (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleDiscard(seal.id)}
                >
                  {busy && busyAction === "discard"
                    ? "Working…"
                    : "Discard preview"}
                </Button>
              )}
              {seal.archive_uri && (
                <p>
                  Approved files may already be public. Retrying continues the
                  same publication.
                </p>
              )}
            </>
          )}
          {sealed && (
            <div className="project-seal-links">
              <a
                href={publicRecordUrl(seal.id)}
                target="_blank"
                rel="noopener noreferrer"
              >
                View public project record <ExternalLink size={15} />
              </a>
              <a
                href={`https://amoy.polygonscan.com/tx/${seal.tx_hash}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                View Amoy transaction <ExternalLink size={15} />
              </a>
              <code>{seal.archive_uri}</code>
            </div>
          )}
          {sealed && (
            <section className="project-seal-review">
              <h3>Append a correction</h3>
              <p>
                Add an explanation and a new linked certificate. The original
                record and certificate stay available.
              </p>
              <div className="grid gap-1.5">
                <label htmlFor={correctionId}>
                  Correction note{" "}
                  <span className="text-[var(--eflow-negative-text)]" aria-hidden="true">
                    *
                  </span>
                </label>
                <BoundedTextarea
                  id={correctionId}
                  value={correction}
                  maxLength={INPUT_LIMITS.COMMENT}
                  disabled={busy}
                  aria-required="true"
                  error={visibleCorrectionError || undefined}
                  placeholder="Explain the correction or appended context (at least 10 characters)…"
                  onChange={(e) => {
                    setCorrection(e.target.value);
                    if (!correctionTouched) setCorrectionTouched(true);
                  }}
                  onBlur={() => setCorrectionTouched(true)}
                  rows={3}
                />
              </div>
              <Button
                disabled={correctionDisabled}
                onClick={() => {
                  setCorrectionTouched(true);
                  if (correctionError) return;
                  void act(
                    async () => {
                      await prepareSeal(projectId, correction.trim());
                      setCorrection("");
                      setCorrectionTouched(false);
                    },
                    "Linked correction preview prepared.",
                    { actionKey: "correction" },
                  );
                }}
              >
                {busy && busyAction === "correction"
                  ? "Working…"
                  : "Prepare linked correction"}
              </Button>
            </section>
          )}
        </>
      )}
    </Modal>
    {confirmOpen && seal && (
      <Modal
        isOpen
        title={
          confirmIsLive
            ? "Confirm blockchain seal"
            : "Confirm publication simulation"
        }
        width="max-w-xl"
        className="project-seal-confirm-modal"
        overlayClassName="project-seal-confirm-overlay"
        preventClose={busy}
        onClose={closeConfirmModal}
        footer={
          <div className="project-seal-confirm-footer">
            <Button
              variant="outline"
              disabled={busy}
              onClick={closeConfirmModal}
            >
              Cancel
            </Button>
            <div className="project-seal-confirm-actions">
              <Button
                variant="outline"
                disabled={quoteLoading || busy}
                onClick={() => void refreshConfirmQuote()}
              >
                <RefreshCw
                  size={15}
                  className={quoteLoading ? "animate-spin" : undefined}
                  aria-hidden="true"
                />
                Refresh quote
              </Button>
              <Button
                disabled={confirmSubmitDisabled}
                onClick={() => void handleConfirmSeal()}
              >
                <ShieldCheck size={16} aria-hidden="true" />
                {busy && busyAction === "publish"
                  ? "Submitting…"
                  : confirmIsLive
                    ? "Confirm & seal on Amoy"
                    : "Confirm simulation"}
              </Button>
            </div>
          </div>
        }
      >
        <div className="project-seal-confirm-body">
          {quoteLoading && (
            <div className="project-seal-quote-loading" role="status">
              <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
              <span>Checking live POL balance &amp; gas…</span>
            </div>
          )}

          {quoteError && (
            <div className="project-seal-error" role="alert">
              <AlertTriangle size={18} aria-hidden="true" />
              <span>{quoteError}</span>
            </div>
          )}

          <dl className="project-seal-confirm-grid">
            <div className="project-seal-confirm-row">
              <dt>Project</dt>
              <dd>
                <strong>{title}</strong>{" "}
                <span className="project-seal-version-tag">v{seal.version}</span>
              </dd>
            </div>
            <div className="project-seal-confirm-row">
              <dt>Manifest SHA-256</dt>
              <dd>
                <code title={seal.manifest_hash ?? undefined}>
                  {formatManifestFingerprint(seal.manifest_hash)}
                </code>
              </dd>
            </div>
            <div className="project-seal-confirm-row">
              <dt>Network</dt>
              <dd>Polygon Amoy · Chain {confirmEffectiveConfig?.chain_id ?? 80002}</dd>
            </div>
            {confirmIsLive && (
              <>
                <div className="project-seal-confirm-row">
                  <dt>Publisher Wallet Balance</dt>
                  <dd className="tabular-nums">
                    {quoteWallet?.balance_pol != null
                      ? `${quoteWallet.balance_pol} POL`
                      : "—"}
                  </dd>
                </div>
                <div className="project-seal-confirm-row">
                  <dt>Estimated Gas Cost</dt>
                  <dd className="tabular-nums">
                    {quoteWallet
                      ? `~${quoteWallet.estimated_fee_pol ?? "—"} POL · ${quoteWallet.estimated_gas_units.toLocaleString()} gas`
                      : "—"}
                  </dd>
                </div>
                <div className="project-seal-confirm-row">
                  <dt>Estimated Balance After Seal</dt>
                  <dd className="tabular-nums">
                    {balanceAfterSeal ?? "—"}
                  </dd>
                </div>
                <div className="project-seal-confirm-row">
                  <dt>Max Fee Cap</dt>
                  <dd className="tabular-nums">
                    {quoteWallet?.max_fee_pol ? `${quoteWallet.max_fee_pol} POL` : "—"}
                  </dd>
                </div>
                <div className="project-seal-confirm-row">
                  <dt>Live Verdict</dt>
                  <dd>
                    {quoteLoading ? (
                      <span className="project-seal-pill is-neutral">
                        Checking…
                      </span>
                    ) : quoteWallet?.can_seal ? (
                      <span className="project-seal-pill is-ready" role="status">
                        <CheckCircle2 size={14} aria-hidden="true" />
                        Ready — sufficient POL
                      </span>
                    ) : (
                      <span className="project-seal-pill is-danger" role="alert">
                        <AlertTriangle size={14} aria-hidden="true" />
                        {quoteWallet?.block_reason || "Insufficient POL — cannot seal"}
                      </span>
                    )}
                  </dd>
                </div>
              </>
            )}
          </dl>

          {confirmIsLive && quoteCheckedAt && (
            <p className="project-seal-quote-meta">
              Checked {quoteCheckedAt} (Asia/Manila)
            </p>
          )}

          <p className="project-seal-irreversible">
            <LockKeyhole size={14} aria-hidden="true" />
            <span>
              {confirmIsLive
                ? "Once confirmed, the reviewed archive and manifest hash are permanently locked and anchored on Polygon Amoy."
                : "Simulation verifies the archive and manifest hash without broadcasting a transaction to Polygon Amoy."}
            </span>
          </p>
        </div>
      </Modal>
    )}
    {confirmation.dialog}
    </>
  );
}
