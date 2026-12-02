import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Cpu,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import { supabase } from "../../../../lib/supabase";
import { useAuth } from "../../../contexts/AuthContext";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog";
import { Button } from "../../../components/ui/button";
import { FeedbackState } from "../../../components/ui/FeedbackState";
import { FieldValidationTooltip } from "../../../components/ui/FieldValidationTooltip";
import { useToast } from "../../../components/ui/Toast";
import { WorkspaceHeader } from "../../../components/ui/workspace";
import { formatManilaInstant } from "../../../shared/calendarDisplay";
import { requestNavigation, useNavigationBlocker } from "../../../shared/navigationGuard";
import { isAdminRole } from "../../../shared/roles";
import { getGeminiCascadeChain, type AiProviderId } from "../../ai";
import {
  GEMINI_API_KEY_MAX_LENGTH,
  fetchAdminAiProviderState,
  saveAdminAiProviderState,
  testAdminGeminiConnection,
  validateGeminiApiKeyDraft,
  type AdminAiProviderState,
  type GeminiConnectionTestResult,
} from "./aiProviderService";

function counterLevel(length: number, max: number): "max" | "warn" | undefined {
  if (length >= max) return "max";
  if (length >= Math.floor(max * 0.85)) return "warn";
  return undefined;
}

function AiEngineSkeleton() {
  return (
    <div className="eflow-admin-bento" role="status" aria-label="Loading AI Engine settings">
      <span className="sr-only">Loading AI Engine settings</span>
      {[0, 1, 2, 3].map((slot) => (
        <div key={slot} aria-hidden="true" className="eflow-admin-bento-card eflow-admin-span-6">
          <div className="h-4 w-40 animate-pulse rounded bg-[var(--eflow-subtle)]" />
          <div className="h-14 w-full animate-pulse rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]" />
          <div className="h-10 w-full animate-pulse rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]" />
        </div>
      ))}
    </div>
  );
}

type ConfirmDialogState =
  | { kind: "switch_provider"; from: AiProviderId; to: AiProviderId }
  | { kind: "clear_key" }
  | null;

export function AiEngineMaintenance({ embedded = false }: { embedded?: boolean }) {
  const { userProfile, can } = useAuth();
  const { toast } = useToast();
  const canManage = isAdminRole(userProfile?.role) && can("settings.manage");

  const [saved, setSaved] = useState<AdminAiProviderState | null>(null);
  const [provider, setProvider] = useState<AiProviderId>("local");
  const [geminiModel, setGeminiModel] = useState("gemini-3.5-flash-lite");
  const [geminiHelpModel, setGeminiHelpModel] = useState("gemini-3.1-flash-lite");
  const [quotaCascade, setQuotaCascade] = useState(true);
  const [autoFallback, setAutoFallback] = useState(true);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showKeyDraft, setShowKeyDraft] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<GeminiConnectionTestResult | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);

  const [keyFocused, setKeyFocused] = useState(false);
  const [keyTouched, setKeyTouched] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [transientTip, setTransientTip] = useState<string | null>(null);
  const tipTimerRef = useRef<number | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const testSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    };
  }, []);

  const flashKeyTip = (message: string) => {
    setTransientTip(message);
    if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    tipTimerRef.current = window.setTimeout(() => setTransientTip(null), 2400);
  };

  const applyServerState = useCallback((data: AdminAiProviderState) => {
    setSaved(data);
    setProvider(data.provider);
    setGeminiModel(data.geminiModel);
    setGeminiHelpModel(data.geminiHelpModel);
    setQuotaCascade(data.quotaCascade);
    setAutoFallback(data.autoFallback);
    setApiKeyDraft("");
    setShowKeyDraft(false);
    setKeyTouched(false);
    setSubmitAttempted(false);
    setTestResult(null);
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchAdminAiProviderState();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      applyServerState(data);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(
        err instanceof Error ? err.message : "Could not load AI Engine configuration.",
      );
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [applyServerState]);

  /** Background refresh for usage bars / local server status / midnight reset without wiping unsaved form drafts. */
  const refreshMetricsOnly = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const data = await fetchAdminAiProviderState();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setSaved((prev) =>
        prev
          ? {
              ...prev,
              localServer: data.localServer,
              quotaDayPt: data.quotaDayPt,
              nextResetAtUtc: data.nextResetAtUtc,
              nextResetAtManila: data.nextResetAtManila,
              usage: data.usage,
            }
          : data,
      );
    } catch {
      // Ignore silent background telemetry refresh failures
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep usage bars live via Realtime and automatically refresh after Pacific midnight rollover
  useEffect(() => {
    let usageTimer: number | null = null;
    const scheduleMetrics = () => {
      if (usageTimer) window.clearTimeout(usageTimer);
      usageTimer = window.setTimeout(() => {
        usageTimer = null;
        if (mountedRef.current) void refreshMetricsOnly();
      }, 400);
    };

    const channel = supabase
      .channel(`admin_ai_usage_${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ai_provider_usage" },
        scheduleMetrics,
      )
      .subscribe();

    return () => {
      if (usageTimer) window.clearTimeout(usageTimer);
      void supabase.removeChannel(channel);
    };
  }, [refreshMetricsOnly]);

  useEffect(() => {
    if (!saved?.nextResetAtUtc) return;
    const resetAtMs = Date.parse(saved.nextResetAtUtc);
    if (!Number.isFinite(resetAtMs)) return;
    const delay = resetAtMs - Date.now() + 1_500;
    if (delay <= 0 || delay > 26 * 60 * 60 * 1_000) return;
    const timer = window.setTimeout(() => {
      if (mountedRef.current) void refreshMetricsOnly();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [saved?.nextResetAtUtc, refreshMetricsOnly]);

  const trimmedDraftKey = apiKeyDraft.trim();
  const willHaveKey = Boolean(trimmedDraftKey || saved?.geminiKeyConfigured);

  const keyFormatError = validateGeminiApiKeyDraft(apiKeyDraft);
  const keyMissingForGeminiError =
    provider === "gemini" && !willHaveKey
      ? "Add a valid Gemini API key before switching to Google Gemini API."
      : undefined;
  const apiKeyError = keyFormatError || keyMissingForGeminiError;
  // Show missing-key guidance immediately when selecting Gemini without a saved key; never silently disable Save
  const showApiKeyError = Boolean(
    keyMissingForGeminiError || (keyFormatError && (submitAttempted || keyTouched || keyFocused)),
  );

  const dirty = useMemo(() => {
    if (!saved) return false;
    return (
      provider !== saved.provider ||
      geminiModel !== saved.geminiModel ||
      geminiHelpModel !== saved.geminiHelpModel ||
      quotaCascade !== saved.quotaCascade ||
      autoFallback !== saved.autoFallback ||
      trimmedDraftKey.length > 0
    );
  }, [saved, provider, geminiModel, geminiHelpModel, quotaCascade, autoFallback, trimmedDraftKey]);

  useNavigationBlocker({
    label: "AI Engine settings",
    dirty,
    pending: saving,
    onDiscard: () => {
      if (saved) {
        applyServerState(saved);
        setSaveError(null);
      }
    },
  });

  const selectedPrimarySpec = useMemo(
    () => saved?.catalog.find((m) => m.id === geminiModel) ?? null,
    [saved, geminiModel],
  );
  const selectedHelpSpec = useMemo(
    () => saved?.catalog.find((m) => m.id === geminiHelpModel) ?? null,
    [saved, geminiHelpModel],
  );
  const savedPrimarySpec = useMemo(
    () => saved?.catalog.find((m) => m.id === saved.geminiModel) ?? null,
    [saved],
  );
  const savedHelpSpec = useMemo(
    () => saved?.catalog.find((m) => m.id === saved.geminiHelpModel) ?? null,
    [saved],
  );

  const trackedUsageRows = useMemo(() => {
    if (!saved) return [];
    const priorityIds = new Set<string>([
      saved.geminiModel,
      saved.geminiHelpModel,
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemma-4-31b-it",
      "gemma-4-26b-a4b-it",
    ]);
    return saved.usage.filter(
      (row) => priorityIds.has(row.modelId) || row.requestsCount > 0 || row.exhausted,
    );
  }, [saved]);

  const exhaustionState = useMemo(() => {
    if (!saved) {
      return {
        primaryExhausted: false,
        allCascadeExhausted: false,
        helpExhausted: false,
      };
    }
    const byId = new Map(saved.usage.map((u) => [u.modelId, u]));
    const primaryExhausted = Boolean(byId.get(saved.geminiModel)?.exhausted);
    const helpExhausted = Boolean(byId.get(saved.geminiHelpModel)?.exhausted);
    const chain = getGeminiCascadeChain(saved.geminiModel, saved.quotaCascade);
    const allCascadeExhausted =
      chain.length > 0 && chain.every((id) => Boolean(byId.get(id)?.exhausted));
    return { primaryExhausted, allCascadeExhausted, helpExhausted };
  }, [saved]);

  const anyActiveModelExhausted =
    exhaustionState.primaryExhausted || exhaustionState.helpExhausted;

  const locked = !canManage || saving || testing;

  const commitSave = async (opts?: { clearApiKey?: boolean }) => {
    if (!saved || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      // When clearing the stored key, preserve saved model/toggle settings instead of silently committing unsaved draft edits
      const updated = await saveAdminAiProviderState(
        opts?.clearApiKey
          ? {
              provider: "local",
              geminiModel: saved.geminiModel,
              geminiHelpModel: saved.geminiHelpModel,
              quotaCascade: saved.quotaCascade,
              autoFallback: saved.autoFallback,
              clearApiKey: true,
            }
          : {
              provider,
              geminiModel,
              geminiHelpModel,
              quotaCascade,
              autoFallback,
              ...(trimmedDraftKey ? { geminiApiKey: trimmedDraftKey } : {}),
            },
      );
      if (!mountedRef.current) return;
      applyServerState(updated);
      setConfirmDialog(null);
      toast(
        opts?.clearApiKey
          ? updated.geminiKeySource === "env"
            ? "Stored Gemini API key cleared (an environment fallback key remains configured on the server)."
            : "Stored Gemini API key cleared."
          : updated.provider === "gemini"
            ? `AI Engine switched to Google Gemini API (${updated.geminiModel}).`
            : "AI Engine settings saved (Local AI Server active).",
        "success",
      );
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "Could not save AI Engine settings.";
      setConfirmDialog(null);
      setSaveError(msg);
      toast(msg, "error");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleFormSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitAttempted(true);
    if (apiKeyError) {
      setKeyTouched(true);
      setKeyFocused(true);
      apiKeyInputRef.current?.focus();
      return;
    }
    if (saved && provider !== saved.provider) {
      setConfirmDialog({ kind: "switch_provider", from: saved.provider, to: provider });
      return;
    }
    void commitSave();
  };

  const handleTestConnection = async () => {
    if (testing || saving) return;
    if (keyFormatError) {
      setKeyTouched(true);
      setKeyFocused(true);
      apiKeyInputRef.current?.focus();
      return;
    }
    if (!willHaveKey) {
      setSubmitAttempted(true);
      setKeyTouched(true);
      setKeyFocused(true);
      apiKeyInputRef.current?.focus();
      flashKeyTip("Enter or save a Gemini API key before testing.");
      return;
    }
    const seq = ++testSeqRef.current;
    setTesting(true);
    setTestResult(null);
    setSaveError(null);
    try {
      const result = await testAdminGeminiConnection({
        modelId: geminiModel,
        ...(trimmedDraftKey ? { geminiApiKey: trimmedDraftKey } : {}),
      });
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestResult(result);
      toast(result.message, result.ok ? "success" : "error");
    } catch (err) {
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "Gemini connection test failed.";
      setTestResult({
        ok: false,
        latencyMs: 0,
        model: geminiModel,
        modelDisplayName: selectedPrimarySpec?.displayName || geminiModel,
        message: msg,
        testedAt: new Date().toISOString(),
      });
      toast(msg, "error");
    } finally {
      if (mountedRef.current && seq === testSeqRef.current) setTesting(false);
    }
  };

  const handleKeyChange = (raw: string) => {
    setKeyTouched(true);
    setTestResult(null);
    if (/\s/.test(raw)) {
      flashKeyTip("Spaces were removed from the API key.");
    }
    const stripped = raw.replace(/\s+/g, "");
    if (stripped.length > GEMINI_API_KEY_MAX_LENGTH) {
      flashKeyTip(`Maximum ${GEMINI_API_KEY_MAX_LENGTH} characters reached.`);
    }
    setApiKeyDraft(stripped.slice(0, GEMINI_API_KEY_MAX_LENGTH));
  };

  return (
    <div className="eflow-admin-configuration">
      {!embedded && (
        <WorkspaceHeader
          title="AI Engine"
          description="Switch seamlessly between Google Gemini API (24/7 cloud, no local server required) and your Local AI Server, manage keys, and monitor Free-Tier quota usage."
        />
      )}

      {loading ? (
        <AiEngineSkeleton />
      ) : loadError || !saved ? (
        <div className="eflow-admin-bento-card space-y-3">
          <FeedbackState tone="error" title="Could not load AI Engine settings">
            {loadError || "AI Engine configuration is currently unavailable."}
          </FeedbackState>
          <div>
            <Button variant="outline" onClick={() => void load()}>
              <RefreshCw size={14} aria-hidden="true" />
              Retry
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleFormSubmit} noValidate className="eflow-admin-bento">
          {saveError && (
            <div className="eflow-admin-span-12">
              <FeedbackState tone="error" title="Could not update AI Engine settings">
                {saveError}
              </FeedbackState>
            </div>
          )}

          {saved.provider === "gemini" && anyActiveModelExhausted && (
            <div className="eflow-admin-span-12">
              <FeedbackState
                tone={exhaustionState.allCascadeExhausted ? "error" : "warning"}
                title={
                  exhaustionState.allCascadeExhausted
                    ? "Gemini Free-Tier daily quota exhausted"
                    : exhaustionState.primaryExhausted
                      ? "Primary Gemini model daily limit reached"
                      : "Help Assistant Gemini model daily limit reached"
                }
              >
                {exhaustionState.primaryExhausted
                  ? `${savedPrimarySpec?.displayName || saved.geminiModel} has reached its Free-Tier daily quota.`
                  : `${savedHelpSpec?.displayName || saved.geminiHelpModel} (Help Assistant) has reached its Free-Tier daily quota.`}{" "}
                {exhaustionState.allCascadeExhausted
                  ? "All configured Free-Tier cascade models are exhausted. Switch to Local AI Server, select another Gemini model, or wait for daily reset."
                  : saved.quotaCascade
                    ? "Auto-cascade is active and routing to an available secondary Free-Tier model until reset."
                    : "Enable auto-cascade, switch to another Gemini model, or switch to Local AI Server."}{" "}
                Next daily reset: <strong>{formatManilaInstant(saved.nextResetAtUtc)}</strong>.
              </FeedbackState>
            </div>
          )}

          {/* Card 1 (6 cols): Active AI Engine Toggle */}
          <section className="eflow-admin-bento-card eflow-admin-span-6">
            <div className="eflow-admin-bento-card__head">
              <h2 className="eflow-admin-bento-card__title">
                <Sparkles size={15} aria-hidden="true" />
                Active AI Engine
              </h2>
              <span
                className={`eflow-admin-bento-pill ${
                  saved.provider === "gemini"
                    ? anyActiveModelExhausted
                      ? "eflow-admin-bento-pill--warning"
                      : "eflow-admin-bento-pill--positive"
                    : saved.localServer.status === "online"
                      ? "eflow-admin-bento-pill--info"
                      : "eflow-admin-bento-pill--warning"
                }`}
              >
                {saved.provider === "gemini"
                  ? "Gemini Cloud Active"
                  : saved.localServer.status === "online"
                    ? "Local AI Online"
                    : "Local AI Offline"}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup" aria-label="Active AI provider">
              <button
                type="button"
                role="radio"
                aria-checked={provider === "gemini"}
                disabled={locked}
                onClick={() => setProvider("gemini")}
                className={`flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition ${
                  provider === "gemini"
                    ? "border-[var(--eflow-primary)] bg-[var(--eflow-primary-subtle,rgba(37,99,235,0.06))] ring-1 ring-[var(--eflow-primary)]"
                    : "border-[var(--eflow-border)] bg-[var(--eflow-surface)] hover:border-[var(--eflow-border-strong,var(--eflow-border))]"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--eflow-text)]">
                    <Cloud size={15} aria-hidden="true" />
                    Google Gemini API
                  </span>
                  <span className="eflow-admin-bento-pill eflow-admin-bento-pill--positive">
                    Cloud · 24/7
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--eflow-text-muted)]">
                  Runs via hosted Supabase Cloud. Works even when your local AI server PC is completely turned off.
                </p>
                <span className="text-[11px] font-medium text-[var(--eflow-text-muted)]">
                  Key: {saved.geminiKeyConfigured ? saved.geminiKeyMasked : "Not configured"}
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={provider === "local"}
                disabled={locked}
                onClick={() => setProvider("local")}
                className={`flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition ${
                  provider === "local"
                    ? "border-[var(--eflow-primary)] bg-[var(--eflow-primary-subtle,rgba(37,99,235,0.06))] ring-1 ring-[var(--eflow-primary)]"
                    : "border-[var(--eflow-border)] bg-[var(--eflow-surface)] hover:border-[var(--eflow-border-strong,var(--eflow-border))]"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--eflow-text)]">
                    <Cpu size={15} aria-hidden="true" />
                    Local AI Server
                  </span>
                  <span
                    className={`eflow-admin-bento-pill ${
                      saved.localServer.status === "online"
                        ? "eflow-admin-bento-pill--positive"
                        : "eflow-admin-bento-pill--warning"
                    }`}
                  >
                    {saved.localServer.status === "online" ? "Online" : "Offline"}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--eflow-text-muted)]">
                  Uses on-host GPU (DeepSeek R1 8B, Qwen3.5, LAYA, PyGAD, and local voice) via Cloudflare tunnel.
                </p>
                <span className="text-[11px] font-medium text-[var(--eflow-text-muted)]">
                  {saved.localServer.heartbeat
                    ? `Last seen: ${formatManilaInstant(saved.localServer.heartbeat)}`
                    : "No tunnel heartbeat"}
                </span>
              </button>
            </div>

            <label className="eflow-admin-bento-toggle">
              <input
                type="checkbox"
                disabled={locked}
                checked={autoFallback}
                onChange={(e) => setAutoFallback(e.target.checked)}
              />
              <span>
                Automatically fail over to the other AI engine if the primary hits quota or goes offline
              </span>
            </label>
          </section>

          {/* Card 2 (6 cols): Gemini Models & Free-Tier Quota Tier */}
          <section className="eflow-admin-bento-card eflow-admin-span-6">
            <div className="eflow-admin-bento-card__head">
              <h2 className="eflow-admin-bento-card__title">
                <Zap size={15} aria-hidden="true" />
                Gemini Models &amp; Quota Protection
              </h2>
              <span className="eflow-admin-bento-pill">Free Tier</span>
            </div>

            <div className="eflow-admin-bento-fields">
              <label className="eflow-admin-bento-field">
                Primary Model (Proposals, PDF Enrichment, Offices, Staffing, Drafts)
                <select
                  disabled={locked}
                  value={geminiModel}
                  onChange={(e) => {
                    setGeminiModel(e.target.value);
                    setTestResult(null);
                  }}
                >
                  {saved.catalog.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName} — {m.rpd.toLocaleString("en-US")}/day · {m.rpm} RPM ·{" "}
                      {Math.round(m.tpm / 1000)}K TPM
                      {m.id === "gemini-3.5-flash-lite" ? " (Recommended)" : ""}
                    </option>
                  ))}
                </select>
                {selectedPrimarySpec && (
                  <span className="text-[11px] text-[var(--eflow-text-muted)]">
                    {selectedPrimarySpec.summary}
                  </span>
                )}
              </label>

              <label className="eflow-admin-bento-field">
                Help Assistant Model (Chat &amp; Guided Workflows)
                <select
                  disabled={locked}
                  value={geminiHelpModel}
                  onChange={(e) => setGeminiHelpModel(e.target.value)}
                >
                  {saved.catalog.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName} — {m.rpd.toLocaleString("en-US")}/day · {m.rpm} RPM
                      {m.id === "gemini-3.1-flash-lite" ? " (Recommended for Help)" : ""}
                    </option>
                  ))}
                </select>
                {selectedHelpSpec && (
                  <span className="text-[11px] text-[var(--eflow-text-muted)]">
                    {selectedHelpSpec.summary}
                  </span>
                )}
              </label>

              {(selectedPrimarySpec?.lowQuotaWarning || selectedHelpSpec?.lowQuotaWarning) && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600" />
                  <span>
                    <strong>Low Free-Tier Daily Cap (20 req/day):</strong> Standard Flash models can
                    exhaust in 2–3 multi-batch PDF imports. Use{" "}
                    <strong>Gemini 3.5 Flash Lite (500/day)</strong> for heavy work and{" "}
                    <strong>Gemini 3.1 Flash Lite (500/day)</strong> for Help Assistant.
                  </span>
                </div>
              )}

              <label className="eflow-admin-bento-toggle">
                <input
                  type="checkbox"
                  disabled={locked}
                  checked={quotaCascade}
                  onChange={(e) => setQuotaCascade(e.target.checked)}
                />
                <span>
                  Auto-cascade to secondary Free-Tier models on 429 rate/daily limit (up to 1,000 combined Flash-Lite requests/day, or 28,800 Gemma + 1,000 Flash-Lite when Gemma is selected)
                </span>
              </label>
            </div>
          </section>

          {/* Card 3 (6 cols): Gemini API Key & Live Connection Test */}
          <section className="eflow-admin-bento-card eflow-admin-span-6">
            <div className="eflow-admin-bento-card__head">
              <h2 className="eflow-admin-bento-card__title">
                <KeyRound size={15} aria-hidden="true" />
                Gemini API Key &amp; Verification
              </h2>
              <span
                className={`eflow-admin-bento-pill ${
                  saved.geminiKeyConfigured
                    ? "eflow-admin-bento-pill--positive"
                    : "eflow-admin-bento-pill--warning"
                }`}
              >
                {saved.geminiKeyConfigured ? `Saved: ${saved.geminiKeyMasked}` : "No key saved"}
              </span>
            </div>

            <div className="eflow-admin-bento-fields">
              <label className="eflow-admin-bento-field">
                {saved.geminiKeyConfigured ? "Replace Gemini API Key (optional)" : "Gemini API Key"}
                <div className="relative flex items-center">
                  <input
                    ref={apiKeyInputRef}
                    type={showKeyDraft ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={locked}
                    placeholder={
                      saved.geminiKeyConfigured
                        ? "Leave blank to keep stored key, or paste a new AIza... key"
                        : "AIzaSy..."
                    }
                    aria-invalid={showApiKeyError || undefined}
                    className={`w-full pr-9 font-mono text-[12px] ${
                      showApiKeyError ? "eflow-field-invalid" : ""
                    }`.trim()}
                    value={apiKeyDraft}
                    onFocus={() => setKeyFocused(true)}
                    onBlur={() => {
                      setKeyTouched(true);
                      setKeyFocused(false);
                    }}
                    onChange={(e) => handleKeyChange(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => setShowKeyDraft((v) => !v)}
                    aria-label={showKeyDraft ? "Hide API key input" : "Reveal API key input"}
                    className="absolute right-2 rounded p-1 text-[var(--eflow-text-muted)] hover:text-[var(--eflow-text)]"
                  >
                    {showKeyDraft ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                <FieldValidationTooltip
                  anchorRef={apiKeyInputRef}
                  message={transientTip || (showApiKeyError ? apiKeyError : undefined)}
                  open={Boolean(transientTip) || (keyFocused && Boolean(apiKeyError))}
                />
                <div className="eflow-bounded-meta">
                  <span
                    className="eflow-bounded-meta__hint"
                    data-tone={showApiKeyError ? "error" : undefined}
                  >
                    {showApiKeyError
                      ? apiKeyError
                      : "Stored server-side only (service_role app_config); never exposed to browsers."}
                  </span>
                  <span
                    className="eflow-bounded-counter"
                    data-level={counterLevel(apiKeyDraft.length, GEMINI_API_KEY_MAX_LENGTH)}
                  >
                    {apiKeyDraft.length} / {GEMINI_API_KEY_MAX_LENGTH}
                  </span>
                </div>
              </label>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canManage || testing || saving || Boolean(keyFormatError)}
                  onClick={() => void handleTestConnection()}
                >
                  <ShieldCheck size={14} aria-hidden="true" />
                  {testing ? "Testing Gemini…" : "Test Connection & Quota"}
                </Button>

                {saved.geminiKeyConfigured && saved.geminiKeySource === "app_config" && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={locked || saved.provider === "gemini" || provider === "gemini"}
                    title={
                      saved.provider === "gemini" || provider === "gemini"
                        ? "Switch to Local AI Server before clearing the stored Gemini API key."
                        : "Remove the stored Gemini API key"
                    }
                    onClick={() => setConfirmDialog({ kind: "clear_key" })}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    Clear Stored Key
                  </Button>
                )}
              </div>

              {testResult && (
                <div
                  role="status"
                  className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] ${
                    testResult.ok
                      ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                      : "border-red-200 bg-red-50 text-red-900"
                  }`}
                >
                  {testResult.ok ? (
                    <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-emerald-600" />
                  ) : (
                    <AlertTriangle size={15} className="mt-0.5 shrink-0 text-red-600" />
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div>{testResult.message}</div>
                    <div className="text-[11px] opacity-80">
                      Tested {formatManilaInstant(testResult.testedAt)}
                    </div>
                  </div>
                </div>
              )}

              {saved.updatedAt && (
                <p className="text-[11px] text-[var(--eflow-text-muted)]">
                  Last saved by <strong>{saved.updatedBy || "Admin"}</strong> on{" "}
                  {formatManilaInstant(saved.updatedAt)}.
                </p>
              )}
            </div>
          </section>

          {/* Card 4 (6 cols): Live Free-Tier Daily Usage & Reset Schedule */}
          <section className="eflow-admin-bento-card eflow-admin-span-6">
            <div className="eflow-admin-bento-card__head">
              <h2 className="eflow-admin-bento-card__title">
                <Activity size={15} aria-hidden="true" />
                Daily Free-Tier Usage
              </h2>
              <span className="eflow-admin-bento-pill eflow-admin-bento-pill--info">
                Resets {formatManilaInstant(saved.nextResetAtUtc)}
              </span>
            </div>

            <div className="space-y-3">
              {trackedUsageRows.map((row) => {
                const pct =
                  row.dailyLimit > 0
                    ? Math.min(100, Math.round((row.requestsCount / row.dailyLimit) * 100))
                    : 0;
                const isWarn = !row.exhausted && pct >= 80;
                const isPrimary = row.modelId === saved.geminiModel;
                const isHelp = row.modelId === saved.geminiHelpModel;
                const isSelected = isPrimary || isHelp;
                const roleLabel =
                  isPrimary && isHelp ? "Primary & Help" : isPrimary ? "Primary" : "Help";
                return (
                  <div
                    key={row.modelId}
                    className="space-y-1 rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-[12px]">
                      <span className="font-medium text-[var(--eflow-text)]">
                        {row.displayName}
                        {isSelected && (
                          <span className="ml-1.5 rounded bg-[var(--eflow-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--eflow-text-muted)]">
                            {roleLabel}
                          </span>
                        )}
                      </span>
                      <span
                        className={`eflow-tabular text-[11px] font-semibold ${
                          row.exhausted
                            ? "text-red-600"
                            : isWarn
                              ? "text-amber-600"
                              : "text-[var(--eflow-text-muted)]"
                        }`}
                      >
                        {row.exhausted
                          ? `EXHAUSTED (${row.requestsCount.toLocaleString("en-US")}/${row.dailyLimit.toLocaleString("en-US")})`
                          : `${row.requestsCount.toLocaleString("en-US")} / ${row.dailyLimit.toLocaleString("en-US")} req`}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--eflow-subtle)]">
                      <div
                        className={`h-full rounded-full transition-all ${
                          row.exhausted
                            ? "bg-red-500"
                            : isWarn
                              ? "bg-amber-500"
                              : "bg-[var(--eflow-primary)]"
                        }`}
                        style={{ width: `${row.exhausted ? 100 : pct}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[var(--eflow-text-muted)]">
                      <span>
                        {row.remaining.toLocaleString("en-US")} left today · {row.rpm} RPM
                        {row.rateLimitHits > 0 ? ` · ${row.rateLimitHits} rate-limit hit(s)` : ""}
                      </span>
                      {row.exhaustedAt && (
                        <span className="text-red-600">
                          Hit limit {formatManilaInstant(row.exhaustedAt)}
                        </span>
                      )}
                    </div>
                    {row.lastErrorMessage && (
                      <div className="text-[10px] text-red-700">{row.lastErrorMessage}</div>
                    )}
                  </div>
                );
              })}

              <p className="text-[11px] text-[var(--eflow-text-muted)]">
                Google Gemini daily quotas reset at midnight Pacific Time (
                <strong>{formatManilaInstant(saved.nextResetAtUtc)}</strong>). If usage runs
                out, eFlow automatically cascades to the secondary Free-Tier bucket or alerts users
                with the exact reset time.
              </p>
            </div>
          </section>

          {/* Footer Action Bar (12 cols) */}
          <div className="eflow-admin-bento-footer eflow-admin-span-12">
            <div className="eflow-admin-actions">
              <Button
                type="submit"
                disabled={!canManage || saving || testing || Boolean(keyFormatError) || !dirty}
              >
                {saving ? "Saving…" : "Save AI Engine Settings"}
              </Button>
              {!saving && dirty && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={testing}
                  onClick={() => {
                    applyServerState(saved);
                    setSaveError(null);
                  }}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  Reset draft
                </Button>
              )}
              {!saving && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={testing}
                  onClick={() => void requestNavigation(() => void load())}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  Refresh status
                </Button>
              )}
            </div>

            {!canManage ? (
              <span className="eflow-admin-note">
                <Info size={14} aria-hidden="true" />
                <span>Read-only view</span>
              </span>
            ) : dirty ? (
              <span className="eflow-admin-bento-pill eflow-admin-bento-pill--warning">
                Unsaved changes
              </span>
            ) : (
              <span className="eflow-admin-bento-pill eflow-admin-bento-pill--positive">
                All changes saved
              </span>
            )}
          </div>
        </form>
      )}

      {/* Accessible Confirmation Dialog for Provider Switch or Clearing API Key */}
      <AlertDialog
        open={Boolean(confirmDialog)}
        onOpenChange={(open) => {
          if (!open && !saving) setConfirmDialog(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmDialog?.kind === "clear_key"
                ? "Clear stored Gemini API key?"
                : confirmDialog?.to === "gemini"
                  ? "Switch workspace AI to Google Gemini API?"
                  : "Switch workspace AI to Local AI Server?"}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2.5 text-[12px] leading-relaxed text-[var(--eflow-text-muted)]">
                <p>
                  {confirmDialog?.kind === "clear_key"
                    ? "Removing the stored Gemini API key disables Gemini Cloud AI and Gemini auto-fallback until a new key is saved. Your model and failover preferences will remain unchanged."
                    : confirmDialog?.to === "gemini"
                      ? `All new AI requests (PDF import, decomposition, staffing, collaboration, and Help Assistant) will route immediately to Google Gemini Cloud (${selectedPrimarySpec?.displayName || geminiModel}) with zero local server dependency.`
                      : "All new AI requests will route to your on-host Local AI Server via Cloudflare tunnel. Make sure the local server PC is running (or keep auto-fallback enabled)."}
                </p>
                {confirmDialog?.kind === "switch_provider" &&
                  confirmDialog.to === "gemini" &&
                  (trimmedDraftKey
                    ? !testResult || !testResult.ok
                    : testResult && !testResult.ok) && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                      <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600" />
                      <span>
                        {testResult && !testResult.ok
                          ? "The last connection test failed. Confirm only if you are sure this key and model are valid, or cancel to run Test Connection & Quota first."
                          : "You pasted a new Gemini API key that has not been tested yet. We recommend running Test Connection & Quota before switching."}
                      </span>
                    </div>
                  )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => setConfirmDialog(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={confirmDialog?.kind === "clear_key" ? "destructive" : "default"}
              disabled={saving}
              onClick={() =>
                void commitSave(
                  confirmDialog?.kind === "clear_key" ? { clearApiKey: true } : undefined,
                )
              }
            >
              {saving
                ? "Applying…"
                : confirmDialog?.kind === "clear_key"
                  ? "Clear API Key"
                  : "Confirm Switch"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
