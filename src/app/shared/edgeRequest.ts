import { supabase } from '../../lib/supabase';

export const jsonRequest = (method: string, body: unknown): RequestInit =>
  ({ method, body: JSON.stringify(body) });

/** All privileged work is authenticated again by the function. Never retry a write implicitly. */
export async function edgeRequest<T>(path: string, init: RequestInit = {}, anonymous = false): Promise<T> {
  const route = path.replace(/^\/+/, '');
  const endpoint = /^(admin|notifications|auth)\//.test(route)
    ? 'admin-accounts'
    : 'invitations-onboarding';
  const headers = new Headers(init.headers);
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';
  headers.set('apikey', anonKey);
  headers.set('Content-Type', 'application/json');
  if (!anonymous) {
    const { data, error } = await supabase.auth.getSession();
    if (error || !data.session) throw new Error('Please sign in again.');
    headers.set('Authorization', 'Bearer ' + data.session.access_token);
  }
  const base = (import.meta.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(30000)
      : undefined;
  const response = await fetch(base + '/functions/v1/' + endpoint + '/' + route, {
    ...init, headers, cache: 'no-store', referrerPolicy: 'no-referrer',
    signal: init.signal ?? timeoutSignal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    throw Object.assign(new Error(typeof body?.detail === 'string' ? body.detail : 'This action could not finish. Please try again.'), { status: response.status });
  }
  return body as T;
}
