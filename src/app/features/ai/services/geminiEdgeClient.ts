import { supabase } from "../../../../lib/supabase";
import {
  getAiEndpointStatus,
  isAiServiceUnavailableError,
  ControlPanelUnavailableError,
} from "../../../shared/controlPanelClient";
import { formatManilaInstant } from "../../../shared/calendarDisplay";
import { registerAuthCacheReset } from "../../../shared/authCacheReset";
import { SESSION_REFRESH_MESSAGE } from "../../../shared/userFacingError";

export type AiProviderId = "local" | "gemini";

export type GeminiErrorCode =
  | "GEMINI_QUOTA_EXHAUSTED_RPD"
  | "GEMINI_RATE_LIMITED_RPM"
  | "GEMINI_TOKEN_LIMIT_EXCEEDED"
  | "GEMINI_API_KEY_INVALID"
  | "GEMINI_API_KEY_MISSING"
  | "GEMINI_PROVIDER_DISABLED"
  | "GEMINI_MODEL_UNAVAILABLE"
  | "GEMINI_UPSTREAM_UNAVAILABLE"
  | "GEMINI_BAD_REQUEST";

export interface GeminiErrorDetail {
  code: GeminiErrorCode;
  message: string;
  model?: string;
  modelDisplayName?: string;
  used?: number;
  limit?: number;
  resetAtUtc?: string;
  resetAtManila?: string;
  retryAfterSec?: number;
}

export class AiQuotaExhaustedError extends Error {
  readonly code: GeminiErrorCode;
  readonly detail: GeminiErrorDetail;

  constructor(detail: GeminiErrorDetail) {
    super(detail.message);
    this.name = "AiQuotaExhaustedError";
    this.code = detail.code;
    this.detail = detail;
  }
}

export class AiRateLimitedError extends Error {
  readonly code: GeminiErrorCode;
  readonly retryAfterSec: number;
  readonly detail: GeminiErrorDetail;

  constructor(detail: GeminiErrorDetail) {
    super(detail.message);
    this.name = "AiRateLimitedError";
    this.code = detail.code;
    this.retryAfterSec = detail.retryAfterSec ?? 30;
    this.detail = detail;
  }
}

export class AiProviderConfigError extends Error {
  readonly code: GeminiErrorCode;
  readonly detail: GeminiErrorDetail;

  constructor(detail: GeminiErrorDetail) {
    super(detail.message);
    this.name = "AiProviderConfigError";
    this.code = detail.code;
    this.detail = detail;
  }
}

export class AiUpstreamUnavailableError extends Error {
  readonly status: number;
  readonly code: GeminiErrorCode;
  readonly detail: GeminiErrorDetail;

  constructor(detail: GeminiErrorDetail, status = 503) {
    super(detail.message);
    this.name = "AiUpstreamUnavailableError";
    this.status = status;
    this.code = detail.code;
    this.detail = detail;
  }
}

export function isAiQuotaError(error: unknown): error is AiQuotaExhaustedError {
  return error instanceof AiQuotaExhaustedError;
}

export function isAiRateLimitError(error: unknown): error is AiRateLimitedError {
  return error instanceof AiRateLimitedError;
}

export function isAiProviderConfigError(error: unknown): error is AiProviderConfigError {
  return error instanceof AiProviderConfigError;
}

export function isAiUpstreamUnavailableError(
  error: unknown,
): error is AiUpstreamUnavailableError {
  return error instanceof AiUpstreamUnavailableError;
}

export function isNonRetryableAiError(error: unknown): boolean {
  return (
    isAiQuotaError(error) ||
    isAiRateLimitError(error) ||
    isAiProviderConfigError(error)
  );
}

export interface ActiveAiProviderConfig {
  provider: AiProviderId;
  geminiModel: string;
  geminiHelpModel: string;
  quotaCascade: boolean;
  autoFallback: boolean;
  geminiKeyConfigured: boolean;
  geminiKeyMasked: string;
}

const DEFAULT_PROVIDER_CONFIG: ActiveAiProviderConfig = {
  provider: "local",
  geminiModel: "gemini-3.5-flash-lite",
  geminiHelpModel: "gemini-3.1-flash-lite",
  quotaCascade: true,
  autoFallback: true,
  geminiKeyConfigured: false,
  geminiKeyMasked: "",
};

const PROVIDER_CONFIG_KEYS = [
  "ai_provider",
  "ai_gemini_model",
  "ai_gemini_help_model",
  "ai_gemini_quota_cascade",
  "ai_auto_fallback",
  "ai_gemini_key_configured",
  "ai_gemini_key_masked",
] as const;

const CONFIG_TTL_MS = 10_000;
let cachedConfig: { value: ActiveAiProviderConfig; expiresAt: number } | null = null;
let inFlightConfig: Promise<ActiveAiProviderConfig> | null = null;

registerAuthCacheReset(() => {
  cachedConfig = null;
  inFlightConfig = null;
});

const providerBroadcastChannel =
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("eflow-ai-provider-sync")
    : null;

if (providerBroadcastChannel) {
  (providerBroadcastChannel as BroadcastChannel & { unref?: () => void }).unref?.();
  providerBroadcastChannel.onmessage = () => {
    cachedConfig = null;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("eflow-ai-provider-changed"));
    }
  };
}

export function invalidateAiProviderConfigCache(emitEvent = true, broadcast = true): void {
  cachedConfig = null;
  if (emitEvent && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("eflow-ai-provider-changed"));
  }
  if (broadcast && providerBroadcastChannel) {
    try {
      providerBroadcastChannel.postMessage({ type: "invalidate", at: Date.now() });
    } catch {
      // Ignore closed BroadcastChannel errors
    }
  }
}

export function getPacificQuotaDayClient(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export async function getActiveAiProviderConfig(
  forceRefresh = false,
): Promise<ActiveAiProviderConfig> {
  if (!forceRefresh && cachedConfig && Date.now() < cachedConfig.expiresAt) {
    return cachedConfig.value;
  }
  if (!forceRefresh && inFlightConfig) return inFlightConfig;

  const task = (async (): Promise<ActiveAiProviderConfig> => {
    try {
      const { data, error } = await supabase
        .from("system_config")
        .select("key,value")
        .in("key", [...PROVIDER_CONFIG_KEYS]);
      if (error || !Array.isArray(data)) {
        return cachedConfig?.value ?? { ...DEFAULT_PROVIDER_CONFIG };
      }
      const map = new Map<string, string>();
      for (const row of data) {
        if (row && typeof row.key === "string" && typeof row.value === "string") {
          map.set(row.key, row.value.trim());
        }
      }
      const resolved: ActiveAiProviderConfig = {
        provider: map.get("ai_provider") === "gemini" ? "gemini" : "local",
        geminiModel: map.get("ai_gemini_model") || DEFAULT_PROVIDER_CONFIG.geminiModel,
        geminiHelpModel:
          map.get("ai_gemini_help_model") || DEFAULT_PROVIDER_CONFIG.geminiHelpModel,
        quotaCascade: map.get("ai_gemini_quota_cascade") !== "false",
        autoFallback: map.get("ai_auto_fallback") !== "false",
        geminiKeyConfigured: map.get("ai_gemini_key_configured") === "true",
        geminiKeyMasked: map.get("ai_gemini_key_masked") || "",
      };
      cachedConfig = { value: resolved, expiresAt: Date.now() + CONFIG_TTL_MS };
      return resolved;
    } catch {
      return cachedConfig?.value ?? { ...DEFAULT_PROVIDER_CONFIG };
    }
  })().finally(() => {
    if (inFlightConfig === task) inFlightConfig = null;
  });

  inFlightConfig = task;
  return task;
}

export interface GeminiQuotaSnapshot {
  exhausted: boolean;
  keyInvalid: boolean;
  keyInvalidMessage: string;
  resetAtUtc: string | null;
  message: string;
  used: number;
  limit: number;
}

const CASCADE_MAP: Record<string, string[]> = {
  "gemini-3.5-flash-lite": ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  "gemini-3.1-flash-lite": ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"],
  "gemma-4-31b-it": [
    "gemma-4-31b-it",
    "gemma-4-26b-a4b-it",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ],
  "gemma-4-26b-a4b-it": [
    "gemma-4-26b-a4b-it",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ],
  "gemini-3.8-flash": ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  "gemini-3.6-flash": ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  "gemini-2.5-flash": ["gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  "gemini-2.5-flash-lite": [
    "gemini-2.5-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ],
};

export function getGeminiCascadeChain(modelId: string, quotaCascade: boolean): string[] {
  return quotaCascade ? (CASCADE_MAP[modelId] ?? [modelId]) : [modelId];
}

export async function readGeminiQuotaSnapshot(
  config: ActiveAiProviderConfig,
): Promise<GeminiQuotaSnapshot> {
  try {
    const dayPt = getPacificQuotaDayClient();
    const chain = getGeminiCascadeChain(config.geminiModel, config.quotaCascade);
    const { data, error } = await supabase
      .from("ai_provider_usage")
      .select(
        "model_id,requests_count,daily_limit,exhausted_at,reset_at_utc,last_error_code,last_error_message",
      )
      .eq("quota_day_pt", dayPt)
      .in("model_id", chain);
    if (error || !Array.isArray(data) || data.length === 0) {
      return {
        exhausted: false,
        keyInvalid: false,
        keyInvalidMessage: "",
        resetAtUtc: null,
        message: "",
        used: 0,
        limit: 0,
      };
    }
    const byModel = new Map(data.map((r) => [String(r.model_id), r]));
    const nowMs = Date.now();
    let allExhausted = true;
    let keyInvalid = false;
    let keyInvalidMessage = "";
    let totalUsed = 0;
    let totalLimit = 0;
    let resetAtUtc: string | null = null;
    let lastExhaustedMsg = "";

    for (const modelId of chain) {
      const row = byModel.get(modelId);
      if (!row) {
        allExhausted = false;
        continue;
      }
      totalUsed += Number(row.requests_count || 0);
      totalLimit += Number(row.daily_limit || 0);
      if (row.reset_at_utc) resetAtUtc = String(row.reset_at_utc);
      const errCode = typeof row.last_error_code === "string" ? row.last_error_code : "";
      const errMsg = typeof row.last_error_message === "string" ? row.last_error_message.trim() : "";
      if (errCode === "GEMINI_API_KEY_INVALID") {
        keyInvalid = true;
        keyInvalidMessage =
          errMsg ||
          "Gemini API key is invalid, expired, or restricted. Ask an Admin to update and test the key under System & Maintenance → AI Engine.";
      }
      if (
        (errCode === "GEMINI_QUOTA_EXHAUSTED_RPD" || errCode === "GEMINI_MODEL_UNAVAILABLE") &&
        errMsg
      ) {
        lastExhaustedMsg = errMsg;
      }
      const marked =
        Boolean(row.exhausted_at) &&
        (!row.reset_at_utc || Date.parse(String(row.reset_at_utc)) > nowMs);
      const full =
        Number(row.daily_limit || 0) > 0 &&
        Number(row.requests_count || 0) >= Number(row.daily_limit || 0);
      if (!marked && !full) {
        allExhausted = false;
      }
    }

    if (!allExhausted) {
      return {
        exhausted: false,
        keyInvalid,
        keyInvalidMessage,
        resetAtUtc,
        message: "",
        used: totalUsed,
        limit: totalLimit,
      };
    }
    const formattedReset = resetAtUtc ? formatManilaInstant(resetAtUtc) : "";
    const resetLabel =
      formattedReset && formattedReset !== "Not recorded"
        ? formattedReset
        : "the next daily reset";
    return {
      exhausted: true,
      keyInvalid,
      keyInvalidMessage,
      resetAtUtc,
      used: totalUsed,
      limit: totalLimit,
      message:
        lastExhaustedMsg ||
        `Gemini AI daily usage limit reached (${totalUsed.toLocaleString("en-US")}/${totalLimit.toLocaleString("en-US")} requests). Usage resets on ${resetLabel}. Switch to Local AI Server in System & Maintenance → AI Engine, or try again after reset.`,
    };
  } catch {
    return {
      exhausted: false,
      keyInvalid: false,
      keyInvalidMessage: "",
      resetAtUtc: null,
      message: "",
      used: 0,
      limit: 0,
    };
  }
}

function edgeFunctionUrl(): string {
  const base = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("Supabase URL is not configured.");
  return `${base}/functions/v1/eflow-gemini-ai`;
}

function anonKey(): string {
  return (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() || "";
}

async function getAccessToken(forceRefresh = false): Promise<string> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw new Error(SESSION_REFRESH_MESSAGE);
  let session = data.session;
  const expiresSoon = Boolean(
    session?.expires_at && session.expires_at * 1_000 <= Date.now() + 60_000,
  );
  if (forceRefresh || expiresSoon) {
    const { data: refreshed, error: refreshError } = await supabase.auth.refreshSession();
    if (refreshError) throw new Error(SESSION_REFRESH_MESSAGE);
    session = refreshed.session;
  }
  const token = session?.access_token;
  if (!token) throw new Error(SESSION_REFRESH_MESSAGE);
  return token;
}

function throwTypedEdgeError(status: number, body: Record<string, unknown> | null): never {
  const errObj =
    body && typeof body.error === "object" && body.error !== null
      ? (body.error as Partial<GeminiErrorDetail>)
      : null;
  const detailText =
    (typeof body?.detail === "string" && body.detail.trim()) ||
    (typeof errObj?.message === "string" && errObj.message.trim()) ||
    `Gemini AI request failed (${status}).`;
  const code = errObj?.code;

  if (code === "GEMINI_QUOTA_EXHAUSTED_RPD" || code === "GEMINI_MODEL_UNAVAILABLE") {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("eflow-ai-quota-changed"));
    }
    throw new AiQuotaExhaustedError({
      code,
      message: detailText,
      model: errObj?.model,
      modelDisplayName: errObj?.modelDisplayName,
      used: errObj?.used,
      limit: errObj?.limit,
      resetAtUtc: errObj?.resetAtUtc,
      resetAtManila: errObj?.resetAtManila,
    });
  }

  if (code === "GEMINI_RATE_LIMITED_RPM" || code === "GEMINI_TOKEN_LIMIT_EXCEEDED") {
    throw new AiRateLimitedError({
      code,
      message: detailText,
      model: errObj?.model,
      modelDisplayName: errObj?.modelDisplayName,
      retryAfterSec: errObj?.retryAfterSec ?? 30,
    });
  }

  if (
    code === "GEMINI_API_KEY_INVALID" ||
    code === "GEMINI_API_KEY_MISSING" ||
    code === "GEMINI_PROVIDER_DISABLED"
  ) {
    if (code === "GEMINI_PROVIDER_DISABLED") {
      invalidateAiProviderConfigCache(true, false);
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("eflow-ai-quota-changed"));
    }
    throw new AiProviderConfigError({
      code,
      message: detailText,
      model: errObj?.model,
      modelDisplayName: errObj?.modelDisplayName,
    });
  }

  if (code === "GEMINI_UPSTREAM_UNAVAILABLE" || status >= 500) {
    throw new AiUpstreamUnavailableError(
      {
        code: "GEMINI_UPSTREAM_UNAVAILABLE",
        message: detailText,
        model: errObj?.model,
        modelDisplayName: errObj?.modelDisplayName,
      },
      status,
    );
  }

  const err = new Error(detailText) as Error & { status?: number; code?: string };
  err.status = status;
  if (code) err.code = code;
  throw err;
}

export async function invokeGeminiEdge<T>(
  action: string,
  payload: Record<string, unknown> = {},
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const url = edgeFunctionUrl();
  const key = anonKey();

  const send = async (token: string): Promise<Response> => {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (options.signal?.aborted) controller.abort();
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs ?? 90_000);
    try {
      return await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...(key ? { apikey: key } : {}),
        },
        body: JSON.stringify({ action, payload }),
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut && !options.signal?.aborted) {
        throw new AiUpstreamUnavailableError(
          {
            code: "GEMINI_UPSTREAM_UNAVAILABLE",
            message: "Gemini AI request timed out. Please try again.",
          },
          504,
        );
      }
      throw error;
    } finally {
      globalThis.clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  };

  let token = await getAccessToken();
  let response = await send(token);
  if (response.status === 401) {
    const bodyClone = (await response.clone().json().catch(() => null)) as Record<string, unknown> | null;
    const errCode = (bodyClone?.error as { code?: string } | undefined)?.code;
    // Only refresh Supabase session if it's an auth error, NOT a Gemini API key error!
    if (errCode !== "GEMINI_API_KEY_INVALID") {
      token = await getAccessToken(true);
      response = await send(token);
      if (response.status === 401) {
        const retryBody = (await response.clone().json().catch(() => null)) as Record<string, unknown> | null;
        const retryCode = (retryBody?.error as { code?: string } | undefined)?.code;
        if (retryCode !== "GEMINI_API_KEY_INVALID") {
          const sessionErr = new Error(SESSION_REFRESH_MESSAGE) as Error & { status?: number };
          sessionErr.status = 401;
          throw sessionErr;
        }
      }
    }
  }

  const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    throwTypedEdgeError(response.status, parsed);
  }
  if (parsed === null) {
    throw new AiUpstreamUnavailableError(
      {
        code: "GEMINI_UPSTREAM_UNAVAILABLE",
        message: "Gemini AI returned an empty or malformed response. Please try again.",
      },
      502,
    );
  }
  return parsed as T;
}

export function notifyAiFailover(message: string, tone: "info" | "warning" = "info"): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("eflow-ai-failover-notice", { detail: { message, tone } }),
    );
  }
}

async function isLocalAiOnlineNow(): Promise<boolean> {
  try {
    const runtime = await getAiEndpointStatus();
    return runtime.status === "online" && Boolean(runtime.endpoint);
  } catch {
    return false;
  }
}

const LOCAL_UNAVAILABLE_HTTP_STATUSES = new Set([502, 503, 504, 524, 530]);

export function isLocalUnavailableError(error: unknown): boolean {
  if (
    isAiServiceUnavailableError(error) ||
    error instanceof ControlPanelUnavailableError ||
    error instanceof TypeError
  ) {
    return true;
  }
  if (error instanceof Error) {
    const status = (error as Error & { status?: number }).status;
    if (
      (error.name === "JobHttpStatusError" || error.name === "GatewayHttpStatusError") &&
      typeof status === "number" &&
      LOCAL_UNAVAILABLE_HTTP_STATUSES.has(status)
    ) {
      return true;
    }
  }
  return false;
}

export interface LocalRunContext {
  fastFail: boolean;
}

/**
 * Unified provider router:
 * - In `gemini` mode: runs directly on hosted Supabase Edge Function (zero local server needed).
 *   Fails over to local ONLY on quota/rate-limit/upstream/timeout/network failures when
 *   `autoFallback` is enabled AND local server is currently online.
 *   Never fails over on 400/401/403/404/409/422 validation or auth errors.
 * - In `local` mode: pre-checks local availability when Gemini auto-fallback is ready so
 *   callers switch immediately without a 5-minute reconnect stall.
 */
export async function runWithAiProvider<T>(handlers: {
  runGemini: (config: ActiveAiProviderConfig) => Promise<T>;
  runLocal: (ctx?: LocalRunContext) => Promise<T>;
}): Promise<T> {
  const config = await getActiveAiProviderConfig();

  if (config.provider === "gemini") {
    try {
      return await handlers.runGemini(config);
    } catch (error) {
      const canTryLocal =
        config.autoFallback &&
        (isAiQuotaError(error) ||
          isAiRateLimitError(error) ||
          isAiUpstreamUnavailableError(error) ||
          error instanceof TypeError);
      if (canTryLocal && (await isLocalAiOnlineNow())) {
        notifyAiFailover(
          isAiQuotaError(error)
            ? "Gemini daily usage limit reached — switched automatically to Local AI Server."
            : "Gemini API is busy — switched automatically to Local AI Server.",
          "warning",
        );
        try {
          return await handlers.runLocal({ fastFail: true });
        } catch (localError) {
          // If local tunnel died right as failover ran, preserve the original Gemini error!
          if (isLocalUnavailableError(localError)) {
            throw error;
          }
          throw localError;
        }
      }
      throw error;
    }
  }

  // Local primary mode
  const canFailoverToGemini = config.autoFallback && config.geminiKeyConfigured;
  if (canFailoverToGemini && !(await isLocalAiOnlineNow())) {
    notifyAiFailover(
      "Local AI server is offline — using Google Gemini API automatically.",
      "info",
    );
    return await handlers.runGemini(config);
  }

  try {
    return await handlers.runLocal({ fastFail: canFailoverToGemini });
  } catch (error) {
    if (canFailoverToGemini && isLocalUnavailableError(error)) {
      notifyAiFailover(
        "Local AI server is offline — using Google Gemini API automatically.",
        "info",
      );
      return await handlers.runGemini(config);
    }
    throw error;
  }
}
