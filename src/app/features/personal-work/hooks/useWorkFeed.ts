import { useCallback, useEffect, useRef, useState } from "react";
import {
  evictQueryDomain,
  getQueryCacheGeneration,
  isDocumentVisible,
  loadWithQueryCache,
  readCachedQuery,
} from "../../../shared/queryCache";
import { subscribeWorkChanges } from "../../../shared/workChanges";
import { ACCESS_CHANGED_EVENT } from "../../project-access";
import { loadWorkFeed } from "../services/workFeedService";
import type { WorkScope, WorkSnapshot } from "../types";
import { isQueryAccessDenied } from "../../../shared/queryAccess";
import { readableUiError } from "../../../shared/userFacingError";

const WORK_FEED_DOMAIN = "work-feed";

function workFeedCacheKey(userId: string, scope?: WorkScope) {
  return JSON.stringify([
    userId,
    scope?.workspace.id || "all",
    scope?.workspace.timezone,
    scope?.projectIds?.slice().sort() ?? null,
  ]);
}

export function warmWorkFeed(userId: string, scope?: WorkScope) {
  return loadWithQueryCache({
    domain: WORK_FEED_DOMAIN,
    scope: workFeedCacheKey(userId, scope),
    fetcher: () => loadWorkFeed(userId, scope),
  });
}

export function useWorkFeed(userId: string, scope?: WorkScope) {
  const key = workFeedCacheKey(userId, scope);
  const initialCached = readCachedQuery<WorkSnapshot>(WORK_FEED_DOMAIN, key);
  const [state, setState] = useState<{
    key: string;
    data?: WorkSnapshot;
    loading: boolean;
    refreshing: boolean;
    error?: string;
  }>(() => ({
    key: initialCached.hit ? key : "",
    data: initialCached.data,
    loading: !initialCached.hit,
    refreshing: false,
  }));
  const generation = useRef(0);
  const inFlight = useRef<number | undefined>(undefined);
  const autoRetryTimer = useRef<number | undefined>(undefined);
  const autoRetryCount = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  const executeLoad = useCallback(
    async (forceRefresh: boolean, isAutoRetry = false) => {
      if (autoRetryTimer.current !== undefined) {
        clearTimeout(autoRetryTimer.current);
        autoRetryTimer.current = undefined;
      }
      if (!isAutoRetry) {
        autoRetryCount.current = 0;
      }
      const token = ++generation.current;
      const cacheGeneration = getQueryCacheGeneration();
      const current = () => token === generation.current && cacheGeneration === getQueryCacheGeneration();
      inFlight.current = token;
      const cached = !forceRefresh
        ? readCachedQuery<WorkSnapshot>(WORK_FEED_DOMAIN, key)
        : undefined;
      setState((previous) => {
        const existingData =
          previous.key === key ? previous.data : cached?.data;
        return {
          key,
          data: existingData,
          loading: !existingData,
          refreshing: Boolean(existingData),
          error: undefined,
        };
      });
      try {
        const data = await loadWithQueryCache({
          domain: WORK_FEED_DOMAIN,
          scope: key,
          ttlMs: 30_000,
          forceRefresh,
          fetcher: () => loadWorkFeed(userIdRef.current, scopeRef.current),
        });
        if (current()) {
          setState({ key, data, loading: false, refreshing: false });
          if (data.retrying && autoRetryCount.current < 1) {
            autoRetryCount.current += 1;
            const delay = 2000 + Math.floor(Math.random() * 500);
            autoRetryTimer.current = window.setTimeout(() => {
              if (!inFlight.current && isDocumentVisible()) {
                void executeLoad(true, true);
              }
            }, delay);
          } else if (!data.retrying) {
            autoRetryCount.current = 0;
          }
        }
      } catch (error) {
        if (current()) {
          const denied = isQueryAccessDenied(error);
          if (denied) evictQueryDomain(WORK_FEED_DOMAIN, key);
          const rawMessage = (error as Error).message || "";
          const isTimeout =
            !denied &&
            ((error as { code?: string })?.code === "57014" ||
              /canceling statement due to statement timeout|statement timeout|upstream request timeout/i.test(rawMessage));
          if (isTimeout && autoRetryCount.current < 1) {
            autoRetryCount.current += 1;
            const delay = 2000 + Math.floor(Math.random() * 500);
            setState((previous) => ({
              key,
              data: previous.key === key ? previous.data : undefined,
              loading: previous.key !== key || !previous.data,
              refreshing: Boolean(previous.key === key && previous.data),
              error: undefined,
            }));
            autoRetryTimer.current = window.setTimeout(() => {
              if (isDocumentVisible()) {
                void executeLoad(true, true);
              }
            }, delay);
            return;
          }
          setState(previous => ({
            key,
            data: !denied && previous.key === key ? previous.data : undefined,
            loading: false,
            refreshing: false,
            error: isTimeout
              ? readableUiError(error, "Couldn't load your work right now.", "read")
              : rawMessage,
          }));
        }
      } finally {
        if (inFlight.current === token) inFlight.current = undefined;
      }
    },
    [key],
  );

  const refresh = useCallback(async () => {
    await executeLoad(true);
  }, [executeLoad]);

  useEffect(() => {
    void executeLoad(false);
    const timer = window.setInterval(() => {
      if (!inFlight.current && isDocumentVisible()) void executeLoad(false);
    }, 30000);
    const handleRefresh = () => {
      void executeLoad(true);
    };
    const handleResume = () => {
      if (!inFlight.current && isDocumentVisible()) void executeLoad(false);
    };
    const handleAccessChange = () => {
      evictQueryDomain(WORK_FEED_DOMAIN, key);
      setState({ key, loading: true, refreshing: false });
      handleRefresh();
    };
    window.addEventListener("focus", handleResume);
    window.addEventListener("online", handleResume);
    const stopWorkChanges = subscribeWorkChanges(handleRefresh);
    window.addEventListener(ACCESS_CHANGED_EVENT, handleAccessChange);
    return () => {
      ++generation.current;
      clearInterval(timer);
      if (autoRetryTimer.current !== undefined) {
        clearTimeout(autoRetryTimer.current);
        autoRetryTimer.current = undefined;
      }
      window.removeEventListener("focus", handleResume);
      window.removeEventListener("online", handleResume);
      stopWorkChanges();
      window.removeEventListener(ACCESS_CHANGED_EVENT, handleAccessChange);
    };
  }, [executeLoad, key]);

  const currentCached =
    state.key !== key
      ? readCachedQuery<WorkSnapshot>(WORK_FEED_DOMAIN, key)
      : undefined;

  return {
    ...(state.key === key
      ? state
      : currentCached?.hit && currentCached.data
        ? {
            key,
            data: currentCached.data,
            loading: false,
            refreshing: !currentCached.fresh,
          }
        : { key, loading: true, refreshing: false }),
    refresh,
  };
}
