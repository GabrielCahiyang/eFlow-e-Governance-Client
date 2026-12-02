/** One-active-session helper shared by sign-in Edge Functions. Fail-open: never blocks a valid login. */

export type ClientKind = "web" | "mobile";

export function sessionIdFromAccessToken(token: string): string | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const sid = JSON.parse(json)?.session_id;
    return typeof sid === "string" && sid ? sid : null;
  } catch {
    return null;
  }
}

export function describeDevice(userAgent: string, kind: ClientKind): string {
  const ua = userAgent || "";
  const os = /Android/i.test(ua) ? "Android"
    : /iPhone|iPad|iOS/i.test(ua) ? "iOS"
    : /Windows/i.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/i.test(ua) ? "macOS"
    : /Linux/i.test(ua) ? "Linux"
    : "";
  const browser = /Edg\//i.test(ua) ? "Edge"
    : /OPR\/|Opera/i.test(ua) ? "Opera"
    : /Firefox\//i.test(ua) ? "Firefox"
    : /Chrome\//i.test(ua) ? "Chrome"
    : /Safari\//i.test(ua) ? "Safari"
    : "";
  const head = kind === "mobile" ? "Mobile app" : "Web";
  return [head, os, kind === "web" ? browser : ""].filter(Boolean).join(" · ");
}

export async function claimSession(
  fetchUpstream: typeof fetch,
  base: string,
  serviceKey: string,
  request: Request,
  userId: string,
  accessToken: string,
  kind: ClientKind,
  deviceId?: string | null,
): Promise<void> {
  try {
    const sessionId = sessionIdFromAccessToken(accessToken);
    if (!sessionId) return;
    const userAgent = request.headers.get("user-agent") ?? "";
    const ip = request.headers.get("x-forwarded-for") ?? request.headers.get("cf-connecting-ip") ?? "";
    const claimRes = await fetchUpstream(`${base}/rest/v1/rpc/eflow_claim_session_service`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_user: userId,
        p_session: sessionId,
        p_client_kind: kind,
        p_device_label: describeDevice(userAgent, kind),
        p_user_agent: userAgent,
        p_ip: ip,
        p_device_id: typeof deviceId === "string" && deviceId.trim() ? deviceId.trim().slice(0, 120) : null,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    const claimData = await claimRes.json().catch(() => null);
    if (claimData?.status === "disabled") return;
    // Also revoke other refresh tokens via GoTrue's documented logout?scope=others API (fail-open).
    await fetchUpstream(`${base}/auth/v1/logout?scope=others`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${accessToken}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  } catch {
    // Fail-open by design: the registry/realtime layer still protects the account.
  }
}
