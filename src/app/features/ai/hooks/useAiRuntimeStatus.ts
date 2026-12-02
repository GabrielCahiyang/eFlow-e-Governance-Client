import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "../../../../lib/supabase";
import {
  AI_RESTARTING_MESSAGE,
  getAiEndpointStatus,
  isAiHeartbeatFresh,
  type AiRuntimeState,
} from "../../../shared/controlPanelClient";
import {
  getActiveAiProviderConfig,
  invalidateAiProviderConfigCache,
  readGeminiQuotaSnapshot,
  type AiProviderId,
} from "../services/geminiEdgeClient";

const RUNTIME_KEYS = new Set([
  "ai_endpoint",
  "ai_endpoint_status",
  "ai_endpoint_status_message",
  "ai_endpoint_heartbeat",
  "ai_provider",
  "ai_gemini_model",
  "ai_gemini_help_model",
  "ai_gemini_quota_cascade",
  "ai_auto_fallback",
  "ai_gemini_key_configured",
]);

export type ExtendedAiRuntimeState = AiRuntimeState & {
  provider: AiProviderId;
  geminiModel: string;
  quotaExhausted: boolean;
  quotaResetAtUtc: string | null;
  keyMissing: boolean;
  keyInvalid: boolean;
};

const INITIAL_STATE: ExtendedAiRuntimeState = {
  endpoint: "",
  status: "unknown",
  message: "",
  provider: "local",
  geminiModel: "gemini-3.5-flash-lite",
  quotaExhausted: false,
  quotaResetAtUtc: null,
  keyMissing: false,
  keyInvalid: false,
};

export function useAiRuntimeStatus(): ExtendedAiRuntimeState {
  const [runtime, setRuntime] = useState<ExtendedAiRuntimeState>(INITIAL_STATE);
  const runtimeRef = useRef<ExtendedAiRuntimeState>(INITIAL_STATE);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  const updateRuntime = useCallback((seq: number, next: ExtendedAiRuntimeState) => {
    if (!mountedRef.current || seq !== requestSeqRef.current) return;
    runtimeRef.current = next;
    setRuntime(next);
  }, []);

  const refresh = useCallback(async (forceProviderReload = false) => {
    const seq = ++requestSeqRef.current;
    try {
      const providerConfig = await getActiveAiProviderConfig(forceProviderReload);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      const quota = providerConfig.geminiKeyConfigured
        ? await readGeminiQuotaSnapshot(providerConfig)
        : {
            exhausted: false,
            keyInvalid: false,
            keyInvalidMessage: "",
            resetAtUtc: null,
            message: "",
            used: 0,
            limit: 0,
          };
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (providerConfig.provider === "gemini") {
        if (!providerConfig.geminiKeyConfigured) {
          updateRuntime(seq, {
            endpoint: "gemini-cloud",
            status: "offline",
            message:
              "Gemini API key is not configured. Ask an Admin to add and test a Gemini API key under System & Maintenance → AI Engine.",
            provider: "gemini",
            geminiModel: providerConfig.geminiModel,
            quotaExhausted: false,
            quotaResetAtUtc: null,
            keyMissing: true,
            keyInvalid: false,
          });
          return;
        }

        if (quota.keyInvalid) {
          updateRuntime(seq, {
            endpoint: "gemini-cloud",
            status: "offline",
            message: quota.keyInvalidMessage,
            provider: "gemini",
            geminiModel: providerConfig.geminiModel,
            quotaExhausted: false,
            quotaResetAtUtc: quota.resetAtUtc,
            keyMissing: false,
            keyInvalid: true,
          });
          return;
        }

        if (quota.exhausted) {
          // If auto-fallback is ON and local server happens to be online, stay online
          if (providerConfig.autoFallback) {
            const local = await getAiEndpointStatus().catch(() => null);
            if (!mountedRef.current || seq !== requestSeqRef.current) return;
            if (local && local.status === "online" && Boolean(local.endpoint)) {
              updateRuntime(seq, {
                ...local,
                provider: "gemini",
                geminiModel: providerConfig.geminiModel,
                quotaExhausted: true,
                quotaResetAtUtc: quota.resetAtUtc,
                keyMissing: false,
                keyInvalid: false,
              });
              return;
            }
          }
          updateRuntime(seq, {
            endpoint: "gemini-cloud",
            status: "offline",
            message: quota.message,
            provider: "gemini",
            geminiModel: providerConfig.geminiModel,
            quotaExhausted: true,
            quotaResetAtUtc: quota.resetAtUtc,
            keyMissing: false,
            keyInvalid: false,
          });
          return;
        }

        // Gemini Cloud is ready — works 24/7 even when local server PC is completely OFF!
        updateRuntime(seq, {
          endpoint: "gemini-cloud",
          status: "online",
          message: "",
          provider: "gemini",
          geminiModel: providerConfig.geminiModel,
          quotaExhausted: false,
          quotaResetAtUtc: quota.resetAtUtc,
          keyMissing: false,
          keyInvalid: false,
        });
        return;
      }

      // Local primary mode
      const localState = await getAiEndpointStatus();
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (
        localState.status !== "online" &&
        providerConfig.autoFallback &&
        providerConfig.geminiKeyConfigured &&
        !quota.exhausted &&
        !quota.keyInvalid
      ) {
        // Local is offline, but Gemini Cloud auto-fallback is configured and ready — suppress false offline banner
        updateRuntime(seq, {
          endpoint: "gemini-cloud",
          status: "online",
          message: "",
          provider: "local",
          geminiModel: providerConfig.geminiModel,
          quotaExhausted: false,
          quotaResetAtUtc: quota.resetAtUtc,
          keyMissing: false,
          keyInvalid: false,
        });
        return;
      }

      updateRuntime(seq, {
        ...localState,
        provider: "local",
        geminiModel: providerConfig.geminiModel,
        quotaExhausted: quota.exhausted,
        quotaResetAtUtc: quota.resetAtUtc,
        keyMissing: false,
        keyInvalid: quota.keyInvalid,
      });
    } catch {
      const currentProvider = runtimeRef.current.provider;
      updateRuntime(seq, {
        endpoint: currentProvider === "gemini" ? "gemini-cloud" : "",
        status: "offline",
        message:
          currentProvider === "gemini"
            ? "Could not refresh Gemini AI status. Check your connection and try again."
            : AI_RESTARTING_MESSAGE,
        provider: currentProvider,
        geminiModel: runtimeRef.current.geminiModel,
        quotaExhausted: false,
        quotaResetAtUtc: null,
        keyMissing: false,
        keyInvalid: false,
      });
    }
  }, [updateRuntime]);

  useEffect(() => {
    mountedRef.current = true;
    let configDebounceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let usageDebounceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

    const scheduleConfigRefresh = (force: boolean, delayMs = 280) => {
      if (configDebounceTimer) globalThis.clearTimeout(configDebounceTimer);
      configDebounceTimer = globalThis.setTimeout(() => {
        configDebounceTimer = null;
        if (mountedRef.current) void refresh(force);
      }, delayMs);
    };

    const scheduleUsageRefresh = (delayMs = 450) => {
      if (usageDebounceTimer) globalThis.clearTimeout(usageDebounceTimer);
      usageDebounceTimer = globalThis.setTimeout(() => {
        usageDebounceTimer = null;
        if (mountedRef.current) void refresh(false);
      }, delayMs);
    };

    void refresh(true);
    const pollingFallback = globalThis.setInterval(() => {
      if (mountedRef.current) void refresh(false);
    }, 45_000);

    const onLocalRefresh = () => {
      scheduleConfigRefresh(true, 100);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("eflow-ai-provider-changed", onLocalRefresh);
      window.addEventListener("eflow-ai-quota-changed", onLocalRefresh);
    }

    const channel = supabase
      .channel(`ai_runtime_${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "system_config" },
        (payload) => {
          const changed = (payload.new || payload.old) as {
            key?: string;
            value?: string | null;
          };
          if (!changed.key || !RUNTIME_KEYS.has(changed.key)) return;
          if (
            changed.key.startsWith("ai_provider") ||
            changed.key.startsWith("ai_gemini") ||
            changed.key === "ai_auto_fallback"
          ) {
            // Do not emit local window event or broadcast here — debounce a single refresh
            invalidateAiProviderConfigCache(false, false);
            scheduleConfigRefresh(true, 280);
            return;
          }
          if (
            changed.key === "ai_endpoint_heartbeat" &&
            runtimeRef.current.status === "online" &&
            Boolean(runtimeRef.current.endpoint) &&
            runtimeRef.current.endpoint !== "gemini-cloud" &&
            isAiHeartbeatFresh(changed.value)
          ) {
            return;
          }
          scheduleConfigRefresh(false, 280);
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ai_provider_usage" },
        () => {
          scheduleUsageRefresh(450);
        },
      )
      .subscribe();

    return () => {
      mountedRef.current = false;
      if (configDebounceTimer) globalThis.clearTimeout(configDebounceTimer);
      if (usageDebounceTimer) globalThis.clearTimeout(usageDebounceTimer);
      globalThis.clearInterval(pollingFallback);
      if (typeof window !== "undefined") {
        window.removeEventListener("eflow-ai-provider-changed", onLocalRefresh);
        window.removeEventListener("eflow-ai-quota-changed", onLocalRefresh);
      }
      void supabase.removeChannel(channel);
    };
  }, [refresh]);

  return runtime;
}
