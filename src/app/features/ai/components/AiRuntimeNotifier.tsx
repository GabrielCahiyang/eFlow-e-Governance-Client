import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CloudOff, KeyRound, RefreshCw, X } from "lucide-react";
import { useToast } from "../../../components/ui/Toast";
import type { AiRuntimeStatus } from "../../../shared/controlPanelClient";
import { useAiRuntimeStatus } from "../hooks/useAiRuntimeStatus";

const UNAVAILABLE = new Set<AiRuntimeStatus>([
  "offline",
  "starting",
  "restarting",
]);

export function AiRuntimeNotifier() {
  const runtime = useAiRuntimeStatus();
  const { toast } = useToast();
  const previousStatus = useRef<AiRuntimeStatus>("unknown");
  const lastToastedSignature = useRef<string>("");
  const lastFailoverByMsg = useRef<Map<string, number>>(new Map());
  const [dismissedKey, setDismissedKey] = useState<string>("");

  const bannerSignature = `${runtime.status}:${runtime.provider}:${runtime.quotaExhausted}:${runtime.keyMissing}:${runtime.keyInvalid}:${runtime.message}`;

  useEffect(() => {
    const previous = previousStatus.current;
    if (UNAVAILABLE.has(runtime.status)) {
      if (bannerSignature !== lastToastedSignature.current) {
        lastToastedSignature.current = bannerSignature;
        toast(
          runtime.message,
          runtime.quotaExhausted ||
            runtime.keyMissing ||
            runtime.keyInvalid ||
            runtime.status === "offline"
            ? "error"
            : "warning",
        );
      }
    } else if (runtime.status === "online" && UNAVAILABLE.has(previous)) {
      lastToastedSignature.current = "";
      const restoredCopy =
        runtime.provider === "gemini" && !runtime.quotaExhausted
          ? "Gemini AI service is ready."
          : runtime.provider === "gemini" && runtime.quotaExhausted
            ? "Local AI failover is online while Gemini daily quota resets."
            : runtime.endpoint === "gemini-cloud"
              ? "Google Gemini API failover is active while Local AI Server is offline."
              : "AI service restored. The new endpoint was published automatically.";
      toast(restoredCopy, "success");
      setDismissedKey("");
    }
    previousStatus.current = runtime.status;
  }, [
    bannerSignature,
    runtime.endpoint,
    runtime.message,
    runtime.status,
    runtime.provider,
    runtime.quotaExhausted,
    runtime.keyMissing,
    runtime.keyInvalid,
    toast,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFailover = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string; tone?: "info" | "warning" }>).detail;
      const message = detail?.message?.trim();
      if (!message) return;
      const now = Date.now();
      const prevAt = lastFailoverByMsg.current.get(message) ?? 0;
      if (now - prevAt < 60_000) return;
      lastFailoverByMsg.current.set(message, now);
      toast(message, detail?.tone === "warning" ? "warning" : "info");
    };
    window.addEventListener("eflow-ai-failover-notice", onFailover);
    return () => window.removeEventListener("eflow-ai-failover-notice", onFailover);
  }, [toast]);

  if (!UNAVAILABLE.has(runtime.status)) return null;

  if (dismissedKey === bannerSignature) return null;

  const isQuota = runtime.provider === "gemini" && runtime.quotaExhausted;
  const isKeyMissing = runtime.provider === "gemini" && runtime.keyMissing;
  const isKeyInvalid = runtime.provider === "gemini" && runtime.keyInvalid;
  const title = isQuota
    ? "Gemini AI daily usage limit reached"
    : isKeyInvalid
      ? "Gemini AI key invalid or expired"
      : isKeyMissing
        ? "Gemini AI key required"
        : "AI service temporarily unavailable";

  return (
    <div
      role="alert"
      className="fixed bottom-20 left-1/2 z-[250] flex w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 shadow-lg lg:bottom-4"
    >
      {isQuota ? (
        <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />
      ) : isKeyMissing || isKeyInvalid ? (
        <KeyRound size={18} className="mt-0.5 shrink-0 text-red-600" />
      ) : runtime.status === "offline" ? (
        <CloudOff size={18} className="mt-0.5 shrink-0 text-red-600" />
      ) : (
        <RefreshCw size={18} className="mt-0.5 shrink-0 animate-spin text-amber-600" />
      )}
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-medium text-amber-950">{title}</div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-amber-800">
          {runtime.message}
        </div>
      </div>
      <button
        type="button"
        onClick={() => setDismissedKey(bannerSignature)}
        aria-label="Dismiss AI status notice"
        className="-m-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-amber-700 hover:bg-amber-100 hover:text-amber-950"
      >
        <X size={15} />
      </button>
    </div>
  );
}
