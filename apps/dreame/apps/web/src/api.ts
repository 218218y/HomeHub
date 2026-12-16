import type { MapPreference, Receipt, ReceiptRecord, Snapshot } from '../../../packages/api-contracts/index.ts';
import { receiptStatuses } from '../../../packages/api-contracts/index.ts';
import type { TextKey } from '../../../packages/i18n';
import { appMount } from '../../../../../shared/ui/react/device-client.ts';

import { decodeLiveMap, decodeReceiptRecord, decodeView, type Decoder } from '../../../packages/api-contracts/decode.ts';
import type { MapRequest } from './map-repository.ts';

export const mount = appMount('dreame');
export const prefix = mount + '/api/v1';

export type RuntimeAddress = Pick<Snapshot, 'device' | 'runtimeGeneration'>;
export function runtimePath(path: string, address?: RuntimeAddress) {
  if (!address?.device || !address.runtimeGeneration) return path;
  const scope = new URLSearchParams({ runtimeDevice: address.device.id, runtimeGeneration: address.runtimeGeneration });
  return path + (path.includes('?') ? '&' : '?') + scope;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: TextKey) { super(message); this.status = status; }
}

export async function read<T>(path: string, decode: Decoder<T>, method = 'GET', data?: unknown, csrf?: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(method === 'GET' ? 12_000 : 55_000);
  const response = await fetch(prefix + path, {
    method, cache: 'no-store', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf ?? '' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const detail: { reason?: string } | undefined = [403, 409, 503].includes(response.status) ? await response.json().catch(() => undefined) : undefined;
    const reason = response.status === 403 ? undefined : detail?.reason;
    // The HomeHub gateway names why it refused a request made through the site.
    const refused = detail?.reason === 'viewOnly' ? 'viewOnlyAccount' : detail?.reason === 'homeOnly' ? 'homeOnlyAction' : 'requestForbidden';
    const message = reason === 'deviceMismatch' || reason === 'staleGeneration' || reason === 'coordinationUnknown' ||
      reason === 'activeRunConflict' || reason === 'admissionBusy' || reason === 'mapHoldConflict' || reason === 'mapRestorePending' ? reason :
      response.status === 423 ? 'scheduleBlocked' : response.status === 409 ? 'conflict' : response.status === 401 ? 'loginError' :
      response.status === 403 ? refused : response.status === 408 ? 'requestExpired' :
        response.status === 429 ? 'rateLimited' : response.status >= 500 ? 'unavailable' : 'commandError';
    throw new ApiError(response.status, message);
  }
  const value: unknown = await response.json();
  return decode(value);
}

export function loadLiveMap({ device, id, revision }: MapRequest, signal: AbortSignal) {
  const query = new URLSearchParams({ deviceId: device, revision });
  return read(`/maps/${encodeURIComponent(id)}?${query}`, decodeLiveMap, 'GET', undefined, undefined, signal);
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
  if (response.status === 409) return decodeView(await response.json());
  if (!response.ok) throw new ApiError(response.status, 'mapPreferenceRejected');
  const saved = decodeView(await response.json());
  if (saved.zoom !== view.zoom || saved.rotation !== view.rotation || saved.offset.some((value, index) => value !== view.offset[index])
    || (saved.changedAt ?? 0) !== (view.changedAt ?? 0)) throw new Error('map preference was not confirmed');
  return undefined;
}

export function isReceipt(value: ReceiptRecord | undefined, id: string): value is Receipt {
  return value !== undefined && value.id === id && receiptStatuses.some(status => status === value.status);
}

export async function readReceipt(id: string, signal?: AbortSignal, address?: RuntimeAddress) {
  const value = await read(runtimePath('/commands/' + encodeURIComponent(id), address), decodeReceiptRecord, 'GET', undefined, undefined, signal);
  if (value.id !== id || value.deviceId && address?.device && value.deviceId !== address.device.id)
    throw new Error('invalid command receipt');
  return value;
}
