import { accountEdgeRoute } from './accountBackend';
import { edgeRequest } from './edgeRequest';
import { controlPanelFetch, normalizeControlPanelBase, resolveControlPanelBase } from './controlPanelClient';

const GATEWAY_OUTAGE_STATUSES = new Set([502, 503, 504, 524, 530]);

export async function phase2Request<T>(path: string, init: RequestInit = {}, anonymous = false): Promise<T> {
  if (accountEdgeRoute(path)) return edgeRequest<T>(path, init, anonymous);
  const options: RequestInit = { ...init, cache: 'no-store', referrerPolicy: 'no-referrer', headers: { 'Content-Type': 'application/json', ...init.headers } };
  const response = anonymous
    ? await fetch(`${normalizeControlPanelBase(import.meta.env.VITE_EFLOW_GATEWAY_URL || '') || await resolveControlPanelBase()}${path}`, options)
    : await controlPanelFetch(path, options, { retryOnEndpointChange: false, timeoutMs: 30000 });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      typeof body.detail === 'string' ? body.detail : 'This action could not finish. Please try again.',
    ) as Error & { status?: number };
    if (GATEWAY_OUTAGE_STATUSES.has(response.status)) {
      err.name = 'GatewayHttpStatusError';
      err.status = response.status;
    }
    throw err;
  }
  return body as T;
}

export const jsonRequest = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
