import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { supabase } from "../../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { isAdminRole } from "../../shared/roles";
import {
  getRuntimeSystemSettings,
  getSessionSecurityPolicy,
  subscribeRuntimeSystemSettings,
} from "../../shared/systemRuntimeConfig";
import {
  SESSION_ACTIVITY_WRITE_THROTTLE_MS,
  SESSION_CHANNEL_PREFIX,
  SESSION_NOTICE_KEY,
} from "./constants";
import { InactivityWarningDialog } from "./components/InactivityWarningDialog";
import { clearLogoutNotice, writeLogoutNotice } from "./services/logoutNotice";
import {
  clearBrowserSessionActivity,
  getSessionActivityStorageKey,
} from "./services/sessionActivityStorage";
import {
  fetchMyDisplacement,
  getCurrentSessionId,
  isCurrentSession,
  isSelfReauthInFlight,
} from "./services/sessionRegistry";
import { getInactivityState, isMeaningfulKeyboardEvent, readActivityTimestamp } from "./services/sessionTimeline";

type SessionMessage =
  | { type: "activity"; at: number }
  | { type: "logout"; at: number; reason: "inactivity" | "manual_warning" | "displaced" };

const SESSION_CHECK_THROTTLE_MS = 10_000;

function readTabActivityTimestamp(storageKey: string, fallback: number): number {
  try {
    return readActivityTimestamp(window.sessionStorage.getItem(storageKey), fallback);
  } catch {
    return fallback;
  }
}

function writeTabActivityTimestamp(storageKey: string, at: number): void {
  try {
    window.sessionStorage.setItem(storageKey, String(at));
  } catch {
    // Ignore restricted storage environments
  }
}

function wasPageDiscardedByBrowser(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean((document as Document & { wasDiscarded?: boolean }).wasDiscarded);
}

export function SessionSecurityProvider({
  children,
  timeoutMs,
  warningLeadMs,
}: {
  children: ReactNode;
  timeoutMs?: number;
  warningLeadMs?: number;
}) {
  const { user, userProfile, logout } = useAuth();
  const userId = user?.id;
  const accountEmail = (user?.email || userProfile?.email || "").trim() || undefined;
  const isAdminAccount = isAdminRole(userProfile?.role);
  const storageKey = userId ? getSessionActivityStorageKey(userId) : "";

  const [runtimePolicy, setRuntimePolicy] = useState(getSessionSecurityPolicy);

  useEffect(() => {
    setRuntimePolicy(getSessionSecurityPolicy());
    return subscribeRuntimeSystemSettings(() => {
      setRuntimePolicy(getSessionSecurityPolicy());
    });
  }, []);

  const effectiveTimeoutMs = timeoutMs ?? runtimePolicy.timeoutMs;
  const effectiveWarningLeadMs = warningLeadMs ?? runtimePolicy.warningLeadMs;
  const effectiveTimeoutMinutes = Math.max(1, Math.round(effectiveTimeoutMs / 60_000));

  const lastActivityRef = useRef(Date.now());
  const lastWriteRef = useRef(0);
  const initializedUserRef = useRef<string | null>(null);
  const trailingWriteRef = useRef<number | undefined>(undefined);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const logoutStartedRef = useRef(false);
  const displacementCheckInFlightRef = useRef(false);
  const lastSessionVerifyRef = useRef(0);
  const [remainingMs, setRemainingMs] = useState(effectiveTimeoutMs);
  const [warningOpen, setWarningOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const warningOpenRef = useRef(false);
  warningOpenRef.current = warningOpen;

  const publishActivity = useCallback((at: number) => {
    if (!storageKey) return;
    lastWriteRef.current = at;
    writeTabActivityTimestamp(storageKey, at);
    channelRef.current?.postMessage({ type: "activity", at } satisfies SessionMessage);
  }, [storageKey]);

  const recordActivity = useCallback((force = false) => {
    if (!userId || logoutStartedRef.current) return;
    const now = Date.now();
    lastActivityRef.current = now;
    setWarningOpen(false);
    setRemainingMs(effectiveTimeoutMs);
    window.clearTimeout(trailingWriteRef.current);
    if (force || now - lastWriteRef.current >= SESSION_ACTIVITY_WRITE_THROTTLE_MS) {
      publishActivity(now);
      return;
    }
    trailingWriteRef.current = window.setTimeout(
      () => publishActivity(lastActivityRef.current),
      SESSION_ACTIVITY_WRITE_THROTTLE_MS - (now - lastWriteRef.current),
    );
  }, [effectiveTimeoutMs, publishActivity, userId]);

  const expireForInactivity = useCallback(async () => {
    if (logoutStartedRef.current) return;
    logoutStartedRef.current = true;
    window.clearTimeout(trailingWriteRef.current);
    clearBrowserSessionActivity(userId);
    writeLogoutNotice({
      reason: "inactivity",
      timeoutMinutes: effectiveTimeoutMinutes,
    });
    channelRef.current?.postMessage({
      type: "logout",
      at: Date.now(),
      reason: "inactivity",
    } satisfies SessionMessage);
    await logout({ preserveNotice: true });
  }, [effectiveTimeoutMinutes, logout, userId]);

  const signOutFromWarning = useCallback(async () => {
    if (logoutStartedRef.current) return;
    logoutStartedRef.current = true;
    setSigningOut(true);
    window.clearTimeout(trailingWriteRef.current);
    clearBrowserSessionActivity(userId);
    clearLogoutNotice();
    channelRef.current?.postMessage({
      type: "logout",
      at: Date.now(),
      reason: "manual_warning",
    } satisfies SessionMessage);
    try {
      await logout({ silent: true });
    } catch {
      logoutStartedRef.current = false;
      setSigningOut(false);
    }
  }, [logout, userId]);

  const signOutFromRemoteTab = useCallback(async () => {
    if (logoutStartedRef.current) return;
    logoutStartedRef.current = true;
    window.clearTimeout(trailingWriteRef.current);
    clearBrowserSessionActivity(userId);
    await logout({ preserveNotice: true, skipServerRelease: true });
  }, [logout, userId]);

  const handleSessionDisplaced = useCallback(async () => {
    if (logoutStartedRef.current || !userId) return;
    logoutStartedRef.current = true;
    window.clearTimeout(trailingWriteRef.current);
    clearBrowserSessionActivity(userId);

    const supportEmail = getRuntimeSystemSettings().supportEmail?.trim() || undefined;
    const displacement = await fetchMyDisplacement().catch(() => null);

    if (displacement?.reason === "reported_unrecognized") {
      writeLogoutNotice({
        reason: "reported_unrecognized",
        occurredAt: displacement.occurredAt,
        supportEmail,
        accountEmail,
        isAdminAccount,
      });
    } else if (displacement?.reason === "admin_force_signout") {
      writeLogoutNotice({
        reason: "admin_force_signout",
        occurredAt: displacement.occurredAt,
        supportEmail,
        accountEmail,
        isAdminAccount,
      });
    } else {
      writeLogoutNotice({
        reason: "signed_in_elsewhere",
        incidentId: displacement?.incidentId,
        reportToken: displacement?.reportToken ?? undefined,
        newDevice: displacement?.newDevice ?? undefined,
        displacedDevice: displacement?.displacedDevice ?? undefined,
        occurredAt: displacement?.occurredAt,
        supportEmail,
        accountEmail,
        isAdminAccount,
      });
    }

    channelRef.current?.postMessage({
      type: "logout",
      at: Date.now(),
      reason: "displaced",
    } satisfies SessionMessage);

    await logout({ preserveNotice: true, skipServerRelease: true });
  }, [accountEmail, isAdminAccount, logout, userId]);

  const verifySingleSession = useCallback(
    async (options?: { delayMs?: number; force?: boolean }) => {
      if (!userId || logoutStartedRef.current || displacementCheckInFlightRef.current) return;
      if (isSelfReauthInFlight()) return;
      const now = Date.now();
      if (!options?.force && now - lastSessionVerifyRef.current < SESSION_CHECK_THROTTLE_MS) return;

      displacementCheckInFlightRef.current = true;
      lastSessionVerifyRef.current = now;
      try {
        if (options?.delayMs && options.delayMs > 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, options.delayMs));
        }
        if (logoutStartedRef.current || isSelfReauthInFlight()) return;
        const current = await isCurrentSession();
        if (current === false && !logoutStartedRef.current && !isSelfReauthInFlight()) {
          await handleSessionDisplaced();
        }
      } catch {
        // Ignore transient network errors; next focus/realtime event will re-check.
      } finally {
        displacementCheckInFlightRef.current = false;
      }
    },
    [handleSessionDisplaced, userId],
  );

  // Realtime + focus/visibility single-active-session watcher
  useEffect(() => {
    if (!userId) return;
    let active = true;
    let subscribedOnce = false;

    // Initial check on mount (catches tabs reloaded while already displaced).
    void verifySingleSession({ force: true });

    const registryChannel = supabase
      .channel(`session-registry:${userId}:${crypto.randomUUID()}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "user_session_registry",
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          if (!active || logoutStartedRef.current || isSelfReauthInFlight()) return;
          const nextRow = (payload.new ?? null) as {
            session_id?: string | null;
            revoke_reason?: string | null;
          } | null;
          if (!nextRow) return;

          void getCurrentSessionId().then((localSid) => {
            if (!active || logoutStartedRef.current || isSelfReauthInFlight()) return;
            const incomingSid = nextRow.session_id ?? null;
            // Revoked across all devices (Admin force sign-out or unrecognized report)
            if (incomingSid === null && nextRow.revoke_reason) {
              void verifySingleSession({ force: true });
              return;
            }
            // Different session registered — pause briefly so same-browser setSession settles first.
            if (incomingSid && localSid && incomingSid !== localSid) {
              void verifySingleSession({ delayMs: 250, force: true });
            }
          });
        },
      )
      .subscribe((status) => {
        if (!active || status !== "SUBSCRIBED") return;
        if (subscribedOnce) {
          void verifySingleSession({ force: true });
        }
        subscribedOnce = true;
      });

    const onWindowVerify = () => {
      if (document.visibilityState === "visible") {
        void verifySingleSession();
      }
    };
    const onOnlineVerify = () => {
      void verifySingleSession({ force: true });
    };

    window.addEventListener("focus", onWindowVerify);
    window.addEventListener("online", onOnlineVerify);
    document.addEventListener("visibilitychange", onWindowVerify);

    return () => {
      active = false;
      window.removeEventListener("focus", onWindowVerify);
      window.removeEventListener("online", onOnlineVerify);
      document.removeEventListener("visibilitychange", onWindowVerify);
      void supabase.removeChannel(registryChannel);
    };
  }, [userId, verifySingleSession]);

  useEffect(() => {
    if (!userId || !storageKey) {
      initializedUserRef.current = null;
      setSigningOut(false);
      return;
    }
    logoutStartedRef.current = false;
    setSigningOut(false);

    if (initializedUserRef.current !== userId) {
      initializedUserRef.current = userId;
      const now = Date.now();
      // Remove any legacy persistent localStorage timestamps so reopening the site
      // after closing the browser never immediately logs the user out as AFK.
      try {
        window.localStorage.removeItem(storageKey);
      } catch {
        // Ignore restricted storage environments
      }
      // Only resume a prior tab timestamp when the browser discarded & auto-reloaded
      // an already-open idle tab; fresh page opens always start an active AFK timer from now.
      const initialActivity = wasPageDiscardedByBrowser()
        ? readTabActivityTimestamp(storageKey, now)
        : now;
      lastActivityRef.current = initialActivity;
      lastWriteRef.current = initialActivity;
      writeTabActivityTimestamp(storageKey, initialActivity);
    }

    if (typeof BroadcastChannel !== "undefined") {
      channelRef.current = new BroadcastChannel(`${SESSION_CHANNEL_PREFIX}:${userId}`);
      channelRef.current.onmessage = (event: MessageEvent<SessionMessage>) => {
        const message = event.data;
        if (message?.type === "activity" && message.at > lastActivityRef.current) {
          lastActivityRef.current = message.at;
          writeTabActivityTimestamp(storageKey, message.at);
          setWarningOpen(false);
        }
        if (message?.type === "logout") void signOutFromRemoteTab();
      };
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key === SESSION_NOTICE_KEY && event.newValue) void signOutFromRemoteTab();
    };
    const onPointer = (event: PointerEvent) => { if (event.isTrusted && !warningOpenRef.current) recordActivity(); };
    const onTouch = (event: TouchEvent) => { if (event.isTrusted && !warningOpenRef.current) recordActivity(); };
    const onKeyboard = (event: KeyboardEvent) => { if (event.isTrusted && !warningOpenRef.current && isMeaningfulKeyboardEvent(event)) recordActivity(); };
    const onNavigation = (event: PopStateEvent) => { if (event.isTrusted) recordActivity(); };
    const check = () => {
      if (logoutStartedRef.current) return;
      const state = getInactivityState(
        lastActivityRef.current,
        Date.now(),
        effectiveTimeoutMs,
        effectiveWarningLeadMs,
      );
      setRemainingMs(state.remainingMs);
      setWarningOpen(state.phase === "warning");
      if (state.phase === "expired") void expireForInactivity();
    };
    const onVisibility = () => { if (document.visibilityState === "visible") check(); };

    window.addEventListener("storage", onStorage);
    window.addEventListener("pointerdown", onPointer, { capture: true, passive: true });
    window.addEventListener("touchstart", onTouch, { capture: true, passive: true });
    window.addEventListener("keydown", onKeyboard, { capture: true });
    window.addEventListener("popstate", onNavigation);
    document.addEventListener("visibilitychange", onVisibility);
    const ticker = window.setInterval(check, 1000);
    check();

    return () => {
      window.clearInterval(ticker);
      window.clearTimeout(trailingWriteRef.current);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pointerdown", onPointer, { capture: true });
      window.removeEventListener("touchstart", onTouch, { capture: true });
      window.removeEventListener("keydown", onKeyboard, { capture: true });
      window.removeEventListener("popstate", onNavigation);
      document.removeEventListener("visibilitychange", onVisibility);
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [
    effectiveTimeoutMs,
    effectiveWarningLeadMs,
    expireForInactivity,
    publishActivity,
    recordActivity,
    signOutFromRemoteTab,
    storageKey,
    userId,
  ]);

  return (
    <>
      {children}
      {warningOpen && (
        <InactivityWarningDialog
          remainingMs={remainingMs}
          warningLeadMs={effectiveWarningLeadMs}
          timeoutMinutes={effectiveTimeoutMinutes}
          signingOut={signingOut}
          onStaySignedIn={() => recordActivity(true)}
          onSignOut={() => void signOutFromWarning()}
        />
      )}
    </>
  );
}
