import { supabase } from '../../../../lib/supabase';
import { SESSION_REFRESH_MESSAGE } from '../../../shared/userFacingError';

export interface LockedAccount {
  user_id: string;
  email: string;
  full_name: string;
  role: string;
  failed_attempts: number;
  locked_at: string;
  last_failed_at: string;
}
export interface LoginSecurity {
  max_attempts: number;
  accounts: LockedAccount[];
}

const REQUEST_TIMEOUT_MS = 25_000;
const UNAVAILABLE_MESSAGE =
  'The account security service is unavailable. Please try again shortly.';

function resolveEndpoint(path: string): { url: string; anonKey: string } {
  const baseUrl = String(import.meta.env.VITE_SUPABASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (!baseUrl || !anonKey) {
    throw new Error(UNAVAILABLE_MESSAGE);
  }
  const cleanPath = path.replace(/^\/+/, '');
  return {
    url: `${baseUrl}/functions/v1/admin-login-security${cleanPath ? `/${cleanPath}` : ''}`,
    anonKey,
  };
}

async function getAccessToken(forceRefresh = false): Promise<string> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  let session = data.session;
  const expiresSoon = Boolean(
    session?.expires_at && session.expires_at * 1_000 <= Date.now() + 60_000,
  );
  if (forceRefresh || expiresSoon) {
    const { data: refreshed, error: refreshError } =
      await supabase.auth.refreshSession();
    if (refreshError) throw new Error(SESSION_REFRESH_MESSAGE);
    session = refreshed.session;
  }
  const token = session?.access_token;
  if (!token) throw new Error(SESSION_REFRESH_MESSAGE);
  return token;
}

async function fetchEdge(
  url: string,
  anonKey: string,
  accessToken: string,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set('apikey', anonKey);
  headers.set('Authorization', `Bearer ${accessToken}`);
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS,
  );
  try {
    return await fetch(url, {
      ...init,
      headers,
      signal: init?.signal || controller.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error(UNAVAILABLE_MESSAGE);
    }
    if (error instanceof TypeError) {
      throw new Error(UNAVAILABLE_MESSAGE);
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

async function request(path: string, init?: RequestInit) {
  const { url, anonKey } = resolveEndpoint(path);
  let accessToken = await getAccessToken(false);
  let response = await fetchEdge(url, anonKey, accessToken, init);
  if (response.status === 401) {
    accessToken = await getAccessToken(true);
    response = await fetchEdge(url, anonKey, accessToken, init);
    if (response.status === 401) throw new Error(SESSION_REFRESH_MESSAGE);
  }
  if (!response.ok) {
    if (response.status === 403) {
      throw new Error('Only Admin can manage account lockouts.');
    }
    const payload = (await response.json().catch(() => null)) as {
      detail?: unknown;
      error?: unknown;
    } | null;
    const detail =
      typeof payload?.detail === 'string' && payload.detail.trim()
        ? payload.detail.trim()
        : typeof payload?.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : '';
    throw new Error(
      detail || 'Could not finish this change. Refresh the list before retrying.',
    );
  }
  return response.json();
}

export const readLoginSecurity = (): Promise<LoginSecurity> => request('');
export const saveLoginAttemptLimit = (max_attempts: number) =>
  request('', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ max_attempts }),
  });
export const unlockLoginAccount = (userId: string) =>
  request('/' + encodeURIComponent(userId) + '/unlock', { method: 'POST' });
