// Opt in automatically on hosted deployments (e.g. Vercel) where no local Python
// gateway is running, while keeping localhost on gateway unless explicitly set to "edge".
// A write must never be retried against Python after an unknown response from Edge.
const configuredAccountBackend = (import.meta.env.VITE_EFLOW_ACCOUNT_BACKEND || "").trim().toLowerCase();
const browserHost = typeof window !== "undefined" ? window.location.hostname.trim().toLowerCase() : "";
const isHostedBrowserOrigin =
  Boolean(browserHost) &&
  !["localhost", "127.0.0.1", "[::1]"].includes(browserHost);

export const useAccountEdge =
  configuredAccountBackend === "edge" ||
  (configuredAccountBackend !== "gateway" && isHostedBrowserOrigin);

export function accountEdgeRoute(path: string) {
  const route = path.split("?")[0].replace(/^\/+/, "");
  return useAccountEdge && (
    /^(admin\/users\/(?:create|invite|pending-activation|invite-options)|invitations\/managed-account)(?:\/|$)/.test(route) ||
    /^invitations(?:\/(?:validate|accept|create-account|[0-9a-f-]+\/(?:resend|revoke)))?$/i.test(route) ||
    route === "office-team" || route === "onboarding/me"
  );
}
