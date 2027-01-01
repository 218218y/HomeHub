// What the camera card of the home page asks of its camera, under the same addresses as in the camera application. Only
// these are passed on, and only for the camera that the card shows now.
import type { ServerResponse as Reply } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { CameraShortcut } from './frontend/camera-shortcut-contract.mts';
import { traceHeaders } from './request-log.mts';
import { mediaStream, readCameraShortcut, upstreamJson, uuid, type SendJson } from './shortcut-upstream.mts';

type Ability = 'recordings' | 'eventMetadata' | 'move' | 'catalogWarmup';
type Kind = {
  path: RegExp;
  needs: Ability;
  /** What the query may hold. */
  query?: Record<string, RegExp>;
  /** A change of the camera or of what is kept for it, with a body up to this size. */
  post?: number;
  /** An image of the page, which cannot name its client. */
  picture?: true;
  media?: RegExp;
  /** What is played holds the camera for the card that asked. */
  held?: true;
};
const day = /^\d{4}-\d\d-\d\d$/,
  one = /^1$/,
  seconds = /^\d{1,10}$/,
  milliseconds = /^\d{1,13}$/;
const kinds: readonly Kind[] = [
  {
    path: /^session$/,
    needs: 'recordings',
    query: { view: uuid, mode: /^archive$/ },
    media: /^text\/plain$/i,
    held: true,
  },
  {
    path: /^archive$/,
    needs: 'recordings',
    query: { view: uuid, date: day, refresh: one, at: /^[1-9]\d{0,9}$/, cacheOnly: one },
  },
  {
    path: /^archive\/\d{1,10}$/,
    needs: 'recordings',
    query: { view: uuid, offset: seconds, speed: /^(?:4|16)$/, stream: one, receipt: one, continuous: one },
    media: /^(?:application\/octet-stream|video\/mp4)(?:;[^\r\n]{1,120})?$/i,
    held: true,
  },
  { path: /^events$/, needs: 'eventMetadata', query: { begin: milliseconds, end: milliseconds } },
  {
    path: /^event-image$/,
    needs: 'eventMetadata',
    query: { ref: /^[a-f0-9]{64}$/ },
    media: /^image\/(?:jpeg|png|webp)$/i,
    picture: true,
  },
  { path: /^angles$/, needs: 'move' },
  { path: /^angles$/, needs: 'move', post: 160 * 1024 },
  { path: /^angles\/[a-f0-9]{24}$/, needs: 'move', media: /^image\/jpeg$/i, picture: true },
  { path: /^angle$/, needs: 'move', query: { view: uuid }, post: 1024 },
  { path: /^catalog-warmup$/, needs: 'catalogWarmup', post: 0 },
];
const mediaHeaders = [
  'x-camera-video-type',
  'x-camera-start-offset',
  'x-camera-media-speed',
  'x-camera-rate-mode',
  'x-camera-source-clock',
  'x-camera-run-end',
  'x-camera-next-window',
  'x-camera-archive-receipt-version',
  'x-camera-archive-media-trial',
  'x-camera-native-borders',
];

/** The request that this address makes, or nothing when a card has no such request. */
export function cameraDeviceRequest(address: string, method: string | undefined, params: URLSearchParams) {
  const [, id, path = ''] = /^\/api\/devices\/([a-f0-9]{24})\/(.+)$/.exec(address) ?? [];
  const kind = kinds.find(kind => kind.path.test(path) && method === (kind.post === undefined ? 'GET' : 'POST'));
  if (!id || !kind) return;
  // The number behind an angle is the time of its picture, which only keeps an old one from being shown.
  const query = path.startsWith('angles/') ? new URLSearchParams() : params;
  const known = [...query].every(([key, value]) => query.getAll(key).length === 1 && kind.query?.[key]?.test(value));
  const view = query.has('view');
  if (!known || (path === 'session' && !view) || (path === 'angle' && !view)) return;
  // The saved list is read without the camera, and a single moment is asked for by itself.
  if (query.has('cacheOnly') && (view || query.has('refresh') || query.has('at'))) return;
  if (query.has('at') && query.has('date')) return;
  if (path.startsWith('archive/') && !(query.has('stream') && query.has('receipt'))) return;
  return {
    id,
    path,
    query,
    needs: kind.needs,
    media: kind.media,
    picture: kind.picture,
    held: kind.held || query.has('at'),
    view,
    limit: kind.post,
    post: kind.post !== undefined,
    body: undefined as unknown,
  };
}
type DeviceRequest = NonNullable<ReturnType<typeof cameraDeviceRequest>>;

function allowed(camera: CameraShortcut | null, { id, needs, held, view }: DeviceRequest): camera is CameraShortcut {
  return (
    camera?.id === id &&
    camera[needs] &&
    camera.power === 'allowed' &&
    camera.freshness === 'current' &&
    (!held || camera.direct === view)
  );
}

export async function relayCameraDevice(
  res: Reply,
  upstream: string,
  layoutId: string,
  request: DeviceRequest,
  json: SendJson,
  signal: AbortSignal,
) {
  const { path, query, post, body, media } = request;
  const camera = await readCameraShortcut(upstream, layoutId, AbortSignal.any([signal, AbortSignal.timeout(9000)]));
  if (!allowed(camera, request)) return json(res, 409, { error: 'shortcutUnavailable' });
  const response = await fetch(upstream + '/api/devices/' + camera.id + '/' + path + (query.size ? '?' + query : ''), {
    signal,
    redirect: 'error',
    method: post ? 'POST' : 'GET',
    headers: {
      ...traceHeaders(),
      ...(post && { origin: upstream, 'sec-fetch-site': 'same-origin', 'x-camera-action': path }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  if (!response.ok) {
    const value = await upstreamJson(response).catch(() => null);
    return json(res, response.status, { error: typeof value?.error === 'string' ? value.error : 'upstreamRejected' });
  }
  if (!media) return json(res, 200, await upstreamJson(response));
  const type = response.headers.get('content-type') ?? '';
  if (!response.body || !media.test(type)) {
    await response.body?.cancel();
    return json(res, 503, { error: 'unavailable' });
  }
  const headers: Record<string, string> = {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  for (const name of mediaHeaders) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  res.writeHead(200, headers);
  res.flushHeaders();
  await pipeline(mediaStream(response.body), res, { signal });
}
