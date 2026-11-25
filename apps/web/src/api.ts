import type { MapPreference } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

export const prefix = '/api/v1';

export class ApiError extends Error {
  constructor(readonly status: number, message: TextKey) { super(message); }
}

export async function read<T>(path: string, method = 'GET', data?: unknown, csrf?: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(prefix + path, {
    method, cache: 'no-store', signal,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf ?? '' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const message = response.status === 409 ? 'conflict' : response.status === 401 ? 'loginError' :
      response.status === 403 ? 'requestForbidden' : response.status === 408 ? 'requestExpired' :
        response.status === 429 ? 'rateLimited' : response.status >= 500 ? 'unavailable' : 'commandError';
    throw new ApiError(response.status, message);
  }
  return response.json();
}

export function mapPreferencePath(device: string, id: string) {
  return `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(id)}/view`;
}

export async function saveMapPreference(path: string, view: MapPreference, csrf: string) {
  await fetch(prefix + path, {
    method: 'POST', keepalive: true, cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
    body: JSON.stringify(view),
  });
}

const pendingKey = 'dreame.pendingCommands';
type PendingCommand = { device: string; id: string; submitted: number };

export function pendingCommands(): PendingCommand[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingKey) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter(item => item && typeof item.device === 'string' && typeof item.id === 'string'
      && Date.now() - Number(item.submitted) <= 24 * 60 * 60 * 1000);
  } catch { return []; }
}

export function markPending(device: string, id: string, pending: boolean) {
  try {
    const saved = pendingCommands().filter(item => item.id !== id);
    if (pending) saved.push({ device, id, submitted: Date.now() });
    sessionStorage.setItem(pendingKey, JSON.stringify(saved.slice(-8)));
  } catch { /* The local bridge still stores its receipt. */ }
}
