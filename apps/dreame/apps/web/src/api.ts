import type { MapPreference, Receipt, ReceiptRecord, Snapshot } from '../../../packages/api-contracts';
import { receiptRecordStatuses, receiptStatuses, vaultIssues } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { appMount, object } from '../../../../../shared/ui/react/device-client';

export const mount = appMount('dreame');
export const prefix = mount + '/api/v1';

export class ApiError extends Error {
  constructor(readonly status: number, message: TextKey) { super(message); }
}

export async function read<T>(path: string, method = 'GET', data?: unknown, csrf?: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(method === 'GET' ? 12_000 : 55_000);
  const response = await fetch(prefix + path, {
    method, cache: 'no-store', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf ?? '' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const message = response.status === 423 ? 'scheduleBlocked' : response.status === 409 ? 'conflict' : response.status === 401 ? 'loginError' :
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
  const response = await fetch(prefix + path, {
    method: 'POST', keepalive: true, cache: 'no-store', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
    body: JSON.stringify(view),
  });
  if (response.status === 409) return await response.json() as MapPreference;
  if (!response.ok) throw new Error('map preference was not saved');
  return undefined;
}

export function isSnapshot(value: unknown): value is Snapshot {
  if (!object(value)) return false;
  const next = value as Snapshot;
  return ['signedOut', 'selectDevice', 'connecting', 'online', 'stale', 'reconnecting', 'reauthRequired'].includes(next.connection)
    && ['idle', 'docked', 'cleaning', 'paused', 'returning', 'error', 'stationBusy', 'unknown'].includes(next.phase)
    && Array.isArray(next.maps) && next.maps.every(map => map && typeof map.id === 'string' && typeof map.name === 'string')
    && Array.isArray(next.modes) && Array.isArray(next.suctionLevels) && Array.isArray(next.routes)
    && Array.isArray(next.station) && Array.isArray(next.consumables)
    && (next.cleaningScope == null || ['all', 'rooms', 'zone'].includes(next.cleaningScope))
    && (next.live?.activeZones === undefined || (Array.isArray(next.live.activeZones) && next.live.activeZones.every(zone =>
      Array.isArray(zone) && zone.length === 4 && zone.every(Number.isFinite) && zone[0] < zone[2] && zone[1] < zone[3])))
    && (next.devices === undefined || Array.isArray(next.devices))
    && (next.vaultIssue === undefined || vaultIssues.includes(next.vaultIssue));
}

export function isReceiptRecord(value: unknown): value is ReceiptRecord {
  if (!object(value)) return false;
  const record = value as ReceiptRecord;
  return typeof record.id === 'string' && receiptRecordStatuses.includes(record.status)
    && (record.kind == null || typeof record.kind === 'string')
    && (record.issuedAt === undefined || Number.isFinite(record.issuedAt));
}

export function isReceipt(value: unknown, id: string): value is Receipt {
  return isReceiptRecord(value) && value.id === id && receiptStatuses.some(status => status === value.status);
}

export async function readReceipt(id: string, signal?: AbortSignal) {
  const value = await read<unknown>('/commands/' + encodeURIComponent(id), 'GET', undefined, undefined, signal);
  if (!isReceiptRecord(value) || value.id !== id) throw new Error('invalid command receipt');
  return value;
}
