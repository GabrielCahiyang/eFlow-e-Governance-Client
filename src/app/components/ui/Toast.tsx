import { WorkspaceTooltip } from "./workspace/WorkspaceTooltip";
// ─── Global Toast Notification System ────────────────────────────
import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from "react";

import { createPortal } from "react-dom";

export type ToastType = "success" | "error" | "warning" | "info";

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastContextValue {
  toast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextValue>({ toast: () => {} });

const MAX_VISIBLE_TOASTS = 4;
const DEDUP_WINDOW_MS = 1500;
const DURATION_BY_TYPE: Record<ToastType, number> = {
  success: 4500,
  info: 4500,
  warning: 6000,
  error: 8000,
};

let idCounter = 0;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const lastRef = useRef<{ message: string; type: ToastType; at: number } | null>(null);

  const addToast = useCallback((message: string, type: ToastType = "info") => {
    const trimmed = message.trim();
    if (!trimmed) return;
    const now = Date.now();
    if (
      lastRef.current &&
      lastRef.current.message === trimmed &&
      lastRef.current.type === type &&
      now - lastRef.current.at < DEDUP_WINDOW_MS
    ) {
      return;
    }
    lastRef.current = { message: trimmed, type, at: now };
    const id = ++idCounter;
    setToasts((prev) => [...prev.slice(-(MAX_VISIBLE_TOASTS - 1)), { id, message: trimmed, type }]);
  }, []);

  const removeToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ toast: addToast }}>
      {children}
      {/* Toast stack */}
      {typeof document !== "undefined" &&
        createPortal(
          <div
            aria-live="polite"
            aria-atomic="false"
            className="eflow-toast-stack fixed top-4 right-4 max-md:top-[calc(60px+env(safe-area-inset-top,0px))] max-sm:left-3 max-sm:right-3 flex flex-col gap-2 pointer-events-none"
          >
            {toasts.map((t) => (
              <ToastNotification key={t.id} item={t} onRemove={removeToast} />
            ))}
          </div>,
          document.body,
        )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

const typeIcons: Record<ToastType, string> = {
  success: "M13.854 3.646a.5.5 0 0 1 0 .708l-7 7a.5.5 0 0 1-.708 0l-3.5-3.5a.5.5 0 1 1 .708-.708L6.5 10.293l6.646-6.647a.5.5 0 0 1 .708 0z",
  error: "M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708z",
  warning: "M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 2a1 1 0 1 1 0 2 1 1 0 0 1 0-2zM6.5 7h3l-.5 5h-2L6.5 7z",
  info: "M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2zm-1.5 4h1V12h1V8h1V7h-3v1z",
};

function ToastNotification({
  item,
  onRemove,
}: {
  item: ToastItem;
  onRemove: (id: number) => void;
}) {
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef<number>(DURATION_BY_TYPE[item.type]);
  const startedAtRef = useRef<number>(Date.now());

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const delay = Math.max(250, remainingRef.current);
    const timer = window.setTimeout(() => onRemove(item.id), delay);
    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [item.id, onRemove, paused]);

  const canHover = () =>
    typeof window === "undefined" ||
    window.matchMedia?.("(hover: hover) and (pointer: fine)").matches;

  return (
    <div
      role={item.type === "error" ? "alert" : "status"}
      data-tone={item.type}
      onMouseEnter={() => {
        if (canHover()) setPaused(true);
      }}
      onMouseLeave={() => {
        if (canHover()) setPaused(false);
      }}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="eflow-toast eflow-feedback pointer-events-auto max-w-sm max-sm:max-w-none w-full rounded-[10px] border px-4 py-3 flex items-start gap-3"
    >
      <svg viewBox="0 0 16 16" className="w-4 h-4 shrink-0 mt-0.5" fill="currentColor" aria-hidden="true">
        <path d={typeIcons[item.type]} />
      </svg>
      <span className="flex-1 text-[13px] font-medium leading-snug">
        {item.message}
      </span>
      <WorkspaceTooltip content="Dismiss notification">
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={() => onRemove(item.id)}
          className="shrink-0 -m-1.5 p-2 rounded-md cursor-pointer text-muted-foreground transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor" aria-hidden="true">
            <path d="M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708z" />
          </svg>
        </button>
      </WorkspaceTooltip>
    </div>
  );
}
