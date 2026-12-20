/** Unpublished tables cannot deliver Postgres Changes. Recheck through the
 * caller's existing authorized reader on resume, reconnect or a visible interval. */
export function visibleRecheck(refresh: () => void, intervalMs = 90_000) {
  if (typeof window === 'undefined') return () => {};
  let last = -Infinity;
  const check = () => {
    if (document.hidden || Date.now() - last < 1000) return;
    last = Date.now();
    refresh();
  };
  const timer = window.setInterval(check, intervalMs);
  window.addEventListener('focus', check);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', check);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener('focus', check);
    window.removeEventListener('online', check);
    document.removeEventListener('visibilitychange', check);
  };
}
