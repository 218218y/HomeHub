import type { MapPreference, Receipt, ReceiptRecord, Snapshot } from '../../../packages/api-contracts/index.ts';
import { receiptStatuses } from '../../../packages/api-contracts/index.ts';
import type { TextKey } from '../../../packages/i18n';
import { appMount, boundedJson, object, provesRefusal } from '../../../../../shared/ui/react/device-client.ts';
import { serviceFetch } from '../../../../../shared/ui/react/service-clock.ts';

import {
  decodeLiveMap,
  decodeReceiptRecord,
  decodeView,
  type Decoder,
} from '../../../packages/api-contracts/decode.ts';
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
  // The answer itself proves that nothing was sent to a device. Without that proof, a
  // refusal of a write says only that the service did not accept it, not that it did nothing.
  readonly notSent: boolean;
  constructor(status: number, message: TextKey, notSent = false) {
    super(message);
    this.status = status;
    this.notSent = notSent;
  }
}

// Reasons the service names for a refusal, each with its own text. A coordinated start that
// cannot happen names the check that failed; every such check only reads the robot.
const namedReasons: ReadonlySet<string> = new Set([
  'deviceMismatch',
  'staleGeneration',
  'coordinationUnknown',
  'activeRunConflict',
  'admissionBusy',
  'mapHoldConflict',
  'mapRestorePending',
  'robotNotReady',
  'betweenStages',
  'shortcutMapChanged',
  'zoneCovered',
  'invalidZone',
  'roomUnavailable',
  'scheduleEnabled',
  'customizedCleaningEnabled',
  'requestExpired',
  'nativeShortcutNotReady',
  'nativeStartCheckFailed',
  'cameraBusy',
  'cameraClosed',
  'photoRefused',
  'photoMissing',
  'videoRefused',
  'videoUnavailable',
  'talkBusy',
  'talkClosed',
  'talkRefused',
  'talkUnverified',
]);

// An error answer is a few lines of JSON; the limit keeps a broken proxy page from filling memory.
const errorBodyLimit = 64 * 1024;

export async function read<T>(
  path: string,
  decode: Decoder<T>,
  method = 'GET',
  data?: unknown,
  csrf?: string,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(method === 'GET' ? 12_000 : 55_000);
  const response = await serviceFetch(prefix + path, {
    method,
    cache: 'no-store',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf ?? '' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    // The deadline and the caller's signal also end a body that never finishes.
    const body = await boundedJson(response, errorBodyLimit).catch(() => null);
    const detail: { reason?: string } | undefined =
      object(body) && typeof body.reason === 'string' ? { reason: body.reason } : undefined;
    const reason = response.status === 403 ? undefined : detail?.reason;
    // The HomeHub gateway names why it refused a request made through the site.
    const refused =
      detail?.reason === 'viewOnly'
        ? 'viewOnlyAccount'
        : detail?.reason === 'homeOnly'
          ? 'homeOnlyAction'
          : 'requestForbidden';
    const message =
      reason !== undefined && namedReasons.has(reason)
        ? (reason as TextKey)
        : response.status === 423
          ? 'scheduleBlocked'
          : response.status === 409
            ? 'conflict'
            : response.status === 401
              ? 'loginError'
              : response.status === 403
                ? refused
                : response.status === 408
                  ? 'requestExpired'
                  : response.status === 429
                    ? 'rateLimited'
                    : response.status >= 500
                      ? 'unavailable'
                      : 'commandError';
    throw new ApiError(response.status, message, provesRefusal(response, body));
  }
  const value = await boundedJson(response);
  if (value === null) throw new Error('invalid response body');
  return decode(value);
}

export function loadLiveMap({ device, id, revision }: MapRequest, signal: AbortSignal) {
  const query = new URLSearchParams({ deviceId: device, revision });
  return read(`/maps/${encodeURIComponent(id)}?${query}`, decodeLiveMap, 'GET', undefined, undefined, signal);
}

export function mapPreferencePath(device: string, id: string) {
  return `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(id)}/view`;
}

// A saved view is a few numbers; anything larger is not a reply of this service.
const viewBodyLimit = 64 * 1024;

export async function saveMapPreference(path: string, view: MapPreference, csrf: string) {
  const response = await serviceFetch(prefix + path, {
    method: 'POST',
    keepalive: true,
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
    body: JSON.stringify(view),
  });
  if (response.status === 409) return decodeView(await boundedJson(response, viewBodyLimit));
  if (!response.ok) throw new ApiError(response.status, 'mapPreferenceRejected');
  const saved = decodeView(await boundedJson(response, viewBodyLimit));
  if (
    saved.zoom !== view.zoom ||
    saved.rotation !== view.rotation ||
    saved.offset.some((value, index) => value !== view.offset[index]) ||
    (saved.changedAt ?? 0) !== (view.changedAt ?? 0)
  )
    throw new Error('map preference was not confirmed');
  return undefined;
}

export function isReceipt(value: ReceiptRecord | undefined, id: string): value is Receipt {
  return value !== undefined && value.id === id && receiptStatuses.some(status => status === value.status);
}

export async function readReceipt(id: string, signal?: AbortSignal, address?: RuntimeAddress) {
  const value = await read(
    runtimePath('/commands/' + encodeURIComponent(id), address),
    decodeReceiptRecord,
    'GET',
    undefined,
    undefined,
    signal,
  );
  if (value.id !== id || (value.deviceId && address?.device && value.deviceId !== address.device.id))
    throw new Error('invalid command receipt');
  return value;
}
