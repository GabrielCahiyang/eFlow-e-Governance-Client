import { supabase } from '../../../../lib/supabase';

export interface SessionDisplacement {
  reason: 'signed_in_elsewhere' | 'reported_unrecognized' | 'admin_force_signout';
  incidentId?: string;
  status?: string;
  newDevice?: string | null;
  displacedDevice?: string | null;
  occurredAt?: number;
  reportToken?: string | null;
}

export interface AdminSecurityIncident {
  id: string;
  user_id: string;
  full_name: string;
  email: string;
  kind: 'session_displaced' | 'contested_session' | 'admin_force_signout';
  status: 'open' | 'confirmed_by_user' | 'reported' | 'acknowledged';
  new_device: string | null;
  new_ip: string | null;
  displaced_device: string | null;
  reported_note: string | null;
  reported_at: string | null;
  created_at: string;
  acknowledged_at: string | null;
}

export type ClaimStatus =
  | 'registered'
  | 'current'
  | 'stale'
  | 'displaced'
  | 'replaced_silent'
  | 'disabled'
  | 'no_session'
  | 'invalid';

const DEVICE_ID_STORAGE_KEY = 'eflow.device_id.v1';

let selfReauthDepth = 0;
let memoryDeviceId: string | null = null;

/** Mark an intentional same-browser re-authentication (e.g. password change) so realtime doesn't treat it as displacement. */
export function beginSelfReauth(): void {
  selfReauthDepth += 1;
}

export function endSelfReauth(): void {
  selfReauthDepth = Math.max(0, selfReauthDepth - 1);
}

export function isSelfReauthInFlight(): boolean {
  return selfReauthDepth > 0;
}

/** Stable random ID per browser profile (distinct across Chrome vs Incognito, PCs, and mobile installs). */
export function getOrCreateDeviceId(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim();
      if (existing && existing.length >= 16 && existing.length <= 120) {
        return existing;
      }
      const created =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `web-${crypto.randomUUID()}`
          : `web-${Date.now()}-${Math.random().toString(36).slice(2, 14)}`;
      window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
      return created;
    }
  } catch {
    // Fallback to in-memory device id in restricted storage environments
  }
  if (!memoryDeviceId) {
    memoryDeviceId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `web-${crypto.randomUUID()}`
        : `web-${Date.now()}-${Math.random().toString(36).slice(2, 14)}`;
  }
  return memoryDeviceId;
}

export function describeCurrentBrowserDevice(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iOS/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/i.test(ua)
      ? 'Opera'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Chrome\//i.test(ua)
          ? 'Chrome'
          : /Safari\//i.test(ua)
            ? 'Safari'
            : '';
  return ['Web', os, browser].filter(Boolean).join(' · ');
}

/** `session_id` claim of the Supabase access token (stable across token refreshes). */
export function sessionIdFromAccessToken(token: string | null | undefined): string | null {
  if (!token) return null;
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
    const sid = JSON.parse(json)?.session_id;
    return typeof sid === 'string' && sid ? sid : null;
  } catch {
    return null;
  }
}

export async function getCurrentSessionId(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return sessionIdFromAccessToken(data.session?.access_token);
}

/** Registers this browser session when it is genuinely newer than the registered one (recovery/activation/existing paths). */
export async function claimBrowserSession(): Promise<ClaimStatus | null> {
  const { data, error } = await supabase.rpc('eflow_claim_session', {
    p_client_kind: 'web',
    p_device_label: describeCurrentBrowserDevice(),
    p_device_id: getOrCreateDeviceId(),
  });
  if (error) return null;
  return (data as { status?: ClaimStatus } | null)?.status ?? null;
}

/** Clears this device's active session slot on intentional manual sign-out so the next login never looks like a displacement. */
export async function releaseBrowserSession(): Promise<void> {
  try {
    await supabase.rpc('eflow_release_session');
  } catch {
    // Non-blocking on sign-out
  }
}

/** True when this session is still the registered one (or enforcement is off / nothing registered). */
export async function isCurrentSession(): Promise<boolean | null> {
  const { data, error } = await supabase.rpc('eflow_session_is_current');
  if (error) return null;
  return (data as { current?: boolean } | null)?.current ?? null;
}

export async function fetchMyDisplacement(): Promise<SessionDisplacement | null> {
  const { data, error } = await supabase.rpc('eflow_get_my_displacement');
  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  const reason = row.reason;
  if (
    reason !== 'signed_in_elsewhere' &&
    reason !== 'reported_unrecognized' &&
    reason !== 'admin_force_signout'
  ) {
    return null;
  }
  const occurred = typeof row.occurred_at === 'string' ? Date.parse(row.occurred_at) : NaN;
  return {
    reason,
    incidentId: typeof row.incident_id === 'string' ? row.incident_id : undefined,
    status: typeof row.status === 'string' ? row.status : undefined,
    newDevice: typeof row.new_device === 'string' ? row.new_device : null,
    displacedDevice: typeof row.displaced_device === 'string' ? row.displaced_device : null,
    occurredAt: Number.isFinite(occurred) ? occurred : undefined,
    reportToken: typeof row.report_token === 'string' ? row.report_token : null,
  };
}

export async function confirmMyIncident(incidentId: string): Promise<void> {
  await supabase.rpc('eflow_confirm_my_incident', { p_incident: incidentId });
}

/** Signed-in report (from the notification bell or Updates feed). */
export async function reportMyIncident(incidentId: string, note?: string): Promise<void> {
  const { error } = await supabase.rpc('eflow_report_my_incident', {
    p_incident: incidentId,
    p_note: note?.trim().slice(0, 300) || null,
  });
  if (error) throw new Error('Could not send your report. Contact your Admin.');
}

function resolveReportEndpoint(): { url: string; anonKey: string } {
  const baseUrl = String(import.meta.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (!baseUrl || !anonKey) {
    throw new Error('Reporting is unavailable. Contact your Admin.');
  }
  return { url: `${baseUrl}/functions/v1/report-unrecognized-signin`, anonKey };
}

/** Signed-out report from the Login page, authenticated by the one-time token. */
export async function reportUnrecognizedSignIn(input: {
  incidentId: string;
  token: string;
  note?: string;
}): Promise<void> {
  const { url, anonKey } = resolveReportEndpoint();
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({
      action: 'report',
      incident_id: input.incidentId,
      token: input.token,
      note: input.note?.trim().slice(0, 300) ?? '',
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { detail?: string };
    throw new Error(body.detail || 'Reporting is unavailable. Contact your Admin.');
  }
}

/** Signed-out "That was me" confirmation: marks incident confirmed and invalidates the unused report token. */
export async function confirmUnrecognizedSignInWithToken(input: {
  incidentId: string;
  token: string;
}): Promise<void> {
  try {
    const { url, anonKey } = resolveReportEndpoint();
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anonKey },
      body: JSON.stringify({
        action: 'confirm',
        incident_id: input.incidentId,
        token: input.token,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Non-blocking on dismiss
  }
}

export async function fetchSingleSessionEnforcement(): Promise<boolean> {
  const { data } = await supabase
    .from('system_config')
    .select('value')
    .eq('key', 'single_session_enforcement')
    .maybeSingle();
  return (data?.value ?? 'true') !== 'false';
}

export async function saveSingleSessionEnforcement(enabled: boolean): Promise<boolean> {
  const { data, error } = await supabase.rpc('save_single_session_enforcement', { p_enabled: enabled });
  if (error) throw new Error(error.message || 'Could not save this setting.');
  return Boolean(data);
}

export async function listAdminSecurityIncidents(limit = 100): Promise<AdminSecurityIncident[]> {
  const { data, error } = await supabase.rpc('eflow_admin_list_security_incidents', { p_limit: limit });
  if (error) throw new Error(error.message || 'Could not load reported sign-ins.');
  return Array.isArray(data) ? (data as AdminSecurityIncident[]) : [];
}

export async function ackAdminSecurityIncident(incidentId: string): Promise<void> {
  const { error } = await supabase.rpc('eflow_admin_ack_incident', { p_incident: incidentId });
  if (error) throw new Error(error.message || 'Could not acknowledge this incident.');
}

export async function forceSignOutUserAccount(userId: string): Promise<void> {
  const { error } = await supabase.rpc('eflow_admin_force_signout', { p_user: userId });
  if (error) throw new Error(error.message || 'Could not sign this account out of all devices.');
}
