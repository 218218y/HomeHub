import {
  clientHeader,
  cookieNames,
  commandPlan,
  readPath,
  validTarget,
  nativeApp,
} from './frontend/native-shortcut-contract.mts';
import {
  decodeDreameShortcut,
  decodeDreameShortcutReceipt,
  dreameCommandBody,
  dreameCsrf,
  dreameIdentity,
  dreameSessionPath,
  dreameShortcutActions,
  readDreameIntent,
} from './frontend/dreame-shortcut-contract.mts';
import {
  cameraControlIntent,
  cameraInventoryPath,
  cameraMovePath,
  cameraPowerIntent,
  cameraPowerPath,
  cameraQualityPath,
  cameraShortcutIdentity,
  cameraStreamAllowed,
  cameraRecordingIntent,
  cameraStreamOptions,
  cameraStreamPath,
  cameraTalkIntent,
  decodeCameraPower,
  projectCameraShortcut,
} from './frontend/camera-shortcut-contract.mts';
import { relayWebSocket } from './stream-relay.mts';
import { traceHeaders } from './request-log.mts';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { IncomingMessage as RequestMessage } from 'node:http';
import type { ServerResponse as Reply } from 'node:http';
type SendJson = (res: Reply, code: number, value: unknown) => void;

// Only fixed loopback endpoints. Never forward incoming headers, cookies,
// redirects or arbitrary URLs. Credentials live only within one exchange.
const MAX_RESPONSE = 1024 * 1024;

// Node fetch returns a node:stream/web stream. The DOM declarations disagree
// with Node on the optional value of the terminal read result.
function mediaStream(body: NonNullable<Response['body']>) {
  return Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>);
}
async function boundedBody(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Response too large');
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function incoming(req: RequestMessage, limit: number = 1024) {
  if (
    req.headers['content-type'] !== 'application/json' ||
    req.headers['transfer-encoding'] ||
    !/^\d{1,5}$/.test(req.headers['content-length'] ?? '') ||
    Number(req.headers['content-length']) > limit
  )
    throw new Error('Invalid request');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Invalid request');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function upstreamJson(response: Response) {
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Invalid response');
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBody(response, MAX_RESPONSE)));
}

async function readCameraShortcut(upstream: string, id: string, signal: AbortSignal) {
  const response = await fetch(upstream + cameraInventoryPath(id), { signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Camera inventory unavailable');
  }
  const value = projectCameraShortcut(id, await upstreamJson(response));
  signal.throwIfAborted();
  return value;
}

async function cameraExchange(
  upstream: string,
  id: string,
  intent: ReturnType<typeof cameraControlIntent> | undefined,
  signal: AbortSignal,
) {
  const camera = await readCameraShortcut(upstream, id, signal);
  if (!intent) return { status: 200, value: { camera } };
  const quality = intent.kind === 'quality';
  if (
    !camera ||
    camera.power !== 'allowed' ||
    camera.freshness !== 'current' ||
    camera.id !== intent.id ||
    (quality ? !camera.qualities : !camera.move)
  ) {
    return { status: 409, value: { error: 'shortcutUnavailable' } };
  }
  const path = quality ? cameraQualityPath(camera.id) : cameraMovePath(camera.id, intent.owner);
  const body = quality
    ? { view: intent.owner, tab: intent.tab, quality: intent.quality }
    : { direction: intent.direction };
  const response = await fetch(upstream + path, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      ...traceHeaders(),
      origin: upstream,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-camera-action': intent.kind,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, value: { error: 'upstreamRejected' } };
  }
  const reply = await upstreamJson(response);
  if (reply?.sent !== true) throw new Error('Unverified Camera shortcut reply');
  return { status: 200, value: { sent: true } };
}

async function cameraPowerExchange(
  upstream: string,
  id: string,
  intent: ReturnType<typeof cameraPowerIntent>,
  signal: AbortSignal,
) {
  const camera = await readCameraShortcut(upstream, id, signal);
  if (
    !camera?.powerControl ||
    camera.freshness !== 'current' ||
    camera.id !== intent.id ||
    camera.group !== intent.group
  ) {
    return { status: 409, value: { error: 'shortcutUnavailable' } };
  }
  const change = intent.kind === 'change';
  signal.throwIfAborted();
  const response = await fetch(upstream + cameraPowerPath(camera.id), {
    method: change ? 'POST' : 'GET',
    redirect: 'error',
    signal,
    headers: {
      ...traceHeaders(),
      origin: upstream,
      'sec-fetch-site': 'same-origin',
      ...(change && { 'content-type': 'application/json', 'x-camera-action': 'power' }),
    },
    body: change ? JSON.stringify({ on: intent.on, expected: intent.expected }) : null,
  });
  if (!response.ok) {
    const error = (await upstreamJson(response).catch(() => null))?.error;
    return {
      status: response.status,
      value: {
        error: ['cameraBusy', 'cameraInUse', 'powerUnverified', 'powerChanged'].includes(error)
          ? error
          : 'upstreamRejected',
      },
    };
  }
  return { status: 200, value: decodeCameraPower(await upstreamJson(response)) };
}

const talkTurns: Map<string, { stopped: boolean; expires: number }> = new Map();
async function cameraTalkExchange(
  upstream: string,
  layoutId: string,
  intent: ReturnType<typeof cameraTalkIntent>,
  signal: AbortSignal,
) {
  const { id, ...body } = intent;
  const key = JSON.stringify([upstream, layoutId, id, body.view, body.lease, body.generation]);
  const now = Date.now();
  prune(talkTurns, now);
  if (body.action === 'start') {
    const camera = await readCameraShortcut(upstream, layoutId, signal);
    if (camera?.id !== id || !camera.talk || camera.power !== 'allowed' || camera.freshness !== 'current') {
      return { status: 409, value: { error: 'shortcutUnavailable' } };
    }
    if (talkTurns.size >= 32 || talkTurns.has(key)) return { status: 429, value: { error: 'cameraBusy' } };
  } else {
    const turn = talkTurns.get(key);
    // A stop is always forwarded: it may overtake its own start, and Camera
    // confirms it also after the viewing connection has ended.
    if (body.action !== 'stop' && (!turn || turn.stopped)) return { status: 410, value: { error: 'sessionExpired' } };
    if (!turn && talkTurns.size >= 32) return { status: 429, value: { error: 'cameraBusy' } };
    if (turn?.stopped) return { status: 200, value: { accepted: true } };
  }

  signal.throwIfAborted();
  const turn = talkTurns.get(key) ?? { stopped: false, expires: now + 30_000 };
  turn.expires = now + 30_000;
  talkTurns.set(key, turn);
  const response = await fetch(upstream + '/api/devices/' + id + '/talk', {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      ...traceHeaders(),
      origin: upstream,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-camera-action': 'talk',
    },
    body: JSON.stringify(body),
  });
  const reply = await upstreamJson(response).catch(() => null);
  if (!response.ok || reply?.accepted !== true) {
    return {
      status: response.ok ? 502 : response.status,
      value: { error: response.status === 410 ? 'sessionExpired' : 'cameraUnavailable' },
    };
  }
  if (body.action === 'stop') turn.stopped = true;
  return { status: 200, value: { accepted: true } };
}

const recordings: Map<string, { expires: number }> = new Map();
const downloads: Map<string, { layoutId: string; upstream: string; expires: number }> = new Map();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const prune = <T extends { expires: number }>(map: Map<string, T>, now: number) => {
  for (const [key, entry] of map) if (entry.expires <= now) map.delete(key);
};
async function cameraRecordingExchange(
  upstream: string,
  layoutId: string,
  intent: ReturnType<typeof cameraRecordingIntent>,
  signal: AbortSignal,
) {
  const { camera: id, action, ...body } = intent;
  const key = JSON.stringify([upstream, layoutId, id, body.id, body.view, body.tab, body.generation]);
  const now = Date.now();
  prune(recordings, now);
  const existing = recordings.has(key);
  if (action === 'start' && !existing) {
    const camera = await readCameraShortcut(upstream, layoutId, signal);
    if (
      camera?.id !== id ||
      (!camera.liveRecording && !camera.go2rtcRecording) ||
      camera.power !== 'allowed' ||
      camera.freshness !== 'current'
    ) {
      return { status: 409, value: { error: 'shortcutUnavailable' } };
    }
    if (recordings.size >= 128) return { status: 429, value: { error: 'recordingBusy' } };
  } else if (!existing) return { status: 410, value: { error: 'recordingSourceChanged' } };
  signal.throwIfAborted();
  recordings.set(key, { expires: now + 15 * 60_000 });
  const response = await fetch(upstream + '/api/live-recordings/' + id + '/' + action, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      ...traceHeaders(),
      origin: upstream,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-camera-action': 'live-recording',
    },
    body: JSON.stringify(body),
  });
  const reply = await upstreamJson(response);
  if (!response.ok)
    return {
      status: response.status,
      value: { error: typeof reply?.error === 'string' ? reply.error : 'upstreamRejected' },
    };
  if (action === 'ticket') {
    prune(downloads, now);
    if (typeof reply?.ticket !== 'string' || !uuid.test(reply.ticket) || downloads.size >= 128)
      throw new Error('Invalid Camera download ticket');
    downloads.set(reply.ticket, { layoutId, upstream, expires: now + 15000 });
  }
  return { status: 200, value: reply };
}

async function cameraRecordingDownload(
  res: Reply,
  upstream: string,
  layoutId: string,
  ticket: string,
  json: SendJson,
  signal: AbortSignal,
) {
  const grant = downloads.get(ticket);
  if (!grant || grant.expires <= Date.now() || grant.upstream !== upstream || grant.layoutId !== layoutId)
    return json(res, 404, { error: 'notFound' });
  downloads.delete(ticket);
  const response = await fetch(upstream + '/api/live-recordings/download/' + ticket, { redirect: 'error', signal });
  const type = response.headers.get('content-type');
  const length = response.headers.get('content-length') ?? '';
  const disposition = response.headers.get('content-disposition') ?? '';
  if (
    !response.ok ||
    !response.body ||
    type !== 'video/mp4' ||
    !/^\d{1,15}$/.test(length) ||
    !/^attachment; filename="[A-Za-z0-9_.-]{1,120}"$/.test(disposition)
  ) {
    await response.body?.cancel();
    return json(res, 503, { error: 'unavailable' });
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': length,
    'Content-Disposition': disposition,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  await pipeline(mediaStream(response.body), res, { signal });
}

async function cameraArchive(
  res: Reply,
  upstream: string,
  layoutId: string,
  endpoint: string,
  params: URLSearchParams,
  json: SendJson,
  signal: AbortSignal,
) {
  const expected = params.get('camera');
  const view = params.get('view');
  const session = endpoint === 'session';
  const catalog = endpoint === 'catalog';
  // The list of a day is read without holding the camera. Playing from it needs the page's own view.
  const listOnly = catalog && !params.has('at') && view === null;
  const allowed = session
    ? ['camera', 'view']
    : catalog
      ? ['camera', 'view', 'date', 'refresh', 'at', 'cacheOnly']
      : ['camera', 'view', 'offset', 'speed', 'stream', 'receipt', 'continuous'];
  if (
    !/^[a-f0-9]{24}$/.test(expected ?? '') ||
    (view !== null && !uuid.test(view)) ||
    [...params.keys()].some(key => params.getAll(key).length !== 1 || !allowed.includes(key)) ||
    (session && !view) ||
    (catalog &&
      ((params.has('date') && !/^\d{4}-\d\d-\d\d$/.test(params.get('date') ?? '')) ||
        (params.has('at') && (!/^[1-9]\d{0,9}$/.test(params.get('at') ?? '') || params.has('date'))) ||
        (params.has('refresh') && params.get('refresh') !== '1') ||
        (params.has('cacheOnly') && (params.get('cacheOnly') !== '1' || params.has('refresh') || view !== null)))) ||
    (!session &&
      !catalog &&
      (params.get('stream') !== '1' ||
        (params.has('continuous') && params.get('continuous') !== '1') ||
        params.get('receipt') !== '1' ||
        (params.has('offset') && !/^\d{1,10}$/.test(params.get('offset') ?? '')) ||
        (params.has('speed') && !['4', '16'].includes(params.get('speed') ?? ''))))
  ) {
    return json(res, 400, { error: 'invalidRequest' });
  }
  const camera = await readCameraShortcut(upstream, layoutId, AbortSignal.any([signal, AbortSignal.timeout(9000)]));
  if (
    camera?.id !== expected ||
    !camera.recordings ||
    camera.power !== 'allowed' ||
    camera.freshness !== 'current' ||
    (!listOnly && camera.direct !== Boolean(view))
  )
    return json(res, 409, { error: 'shortcutUnavailable' });
  const query = new URLSearchParams(params);
  query.delete('camera');
  if (session) query.set('mode', 'archive');
  const path = '/api/devices/' + camera.id + (session ? '/session' : catalog ? '/archive' : '/archive/' + endpoint);
  const response = await fetch(upstream + path + '?' + query, { signal, redirect: 'error' });
  if (!response.ok) {
    const value = await upstreamJson(response).catch(() => null);
    return json(res, response.status, { error: typeof value?.error === 'string' ? value.error : 'upstreamRejected' });
  }
  if (catalog) return json(res, 200, await upstreamJson(response));
  const type = response.headers.get('content-type') ?? '';
  if (
    !response.body ||
    !(session ? type === 'text/plain' : /^(?:application\/octet-stream|video\/mp4)(?:;[^\r\n]{1,120})?$/i.test(type))
  ) {
    await response.body?.cancel();
    return json(res, 503, { error: 'unavailable' });
  }
  const headers: Record<string, string> = {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  for (const name of [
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
  ]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  res.writeHead(200, headers);
  res.flushHeaders();
  await pipeline(mediaStream(response.body), res, { signal });
}

const validPort = (port: number | undefined, origin: string) =>
  typeof port === 'number' &&
  Number.isInteger(port) &&
  port >= 1024 &&
  port <= 65535 &&
  origin !== 'http://127.0.0.1:' + port;

export function cameraShortcutStreams(
  origin: string,
  port: number | undefined,
): (req: RequestMessage, socket: import('node:stream').Duplex, head: Buffer) => Promise<void> {
  const host = new URL(origin).host;
  const sockets = new Set();
  const statuses = {
    400: 'Bad Request',
    403: 'Forbidden',
    404: 'Not Found',
    409: 'Conflict',
    429: 'Too Many Requests',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
  };
  return async (req, socket, head) => {
    const fail = (code: keyof typeof statuses) => {
      if (!socket.destroyed)
        socket.end(`HTTP/1.1 ${code} ${statuses[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    socket.on('error', () => socket.destroy());
    if (
      req.method !== 'GET' ||
      req.headers.host !== host ||
      req.headers.origin !== origin ||
      ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'])
    )
      return fail(403);
    let url;
    try {
      url = new URL(req.url ?? '', origin);
    } catch {
      return fail(400);
    }
    const match = /^\/api\/v1\/shortcuts\/camera\/([^/]+)\/stream$/.exec(url.pathname);
    if (!match || !cameraShortcutIdentity(match[1])) return fail(404);
    if (!validPort(port, origin)) return fail(503);
    let expected;
    try {
      expected = cameraStreamOptions(url.searchParams);
    } catch {
      return fail(400);
    }
    if (sockets.size >= 32) return fail(429);
    const disconnect = new AbortController();
    sockets.add(socket);
    socket.once('end', () => socket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      disconnect.abort();
    });
    const upstream = 'http://127.0.0.1:' + port;
    try {
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(7000)]);
      const camera = await readCameraShortcut(upstream, match[1], signal);
      if (!camera) return fail(404);
      if (camera.id !== expected.id || !cameraStreamAllowed(camera, expected.stream)) return fail(409);
      if (socket.destroyed || disconnect.signal.aborted) return;
      relayWebSocket(
        req,
        socket,
        head,
        upstream + cameraStreamPath(camera, expected.stream),
        { host: new URL(upstream).host, origin: upstream, 'sec-fetch-site': 'same-origin' },
        fail,
      );
    } catch {
      fail(503);
    }
  };
}

async function dreameExchange(
  upstream: string,
  id: string,
  intent: ReturnType<typeof readDreameIntent> | undefined,
  receiptId: string | undefined,
  signal: AbortSignal,
  mock: boolean,
) {
  const inbound = await fetch(upstream + dreameSessionPath(id), { redirect: 'error', signal });
  const token = inbound.headers
    .getSetCookie()
    .map(value => value.split(';')[0] ?? '')
    .find(value => value.startsWith('dreame_local='));
  if (!inbound.ok || (token ? !dreameIdentity(token.slice('dreame_local='.length)) : !mock)) {
    await inbound.body?.cancel();
    throw new Error('Dreame session unavailable');
  }
  const session = await upstreamJson(inbound);
  const snapshot = decodeDreameShortcut(id, session);
  if (!intent && !receiptId) return { status: 200, value: { snapshot } };
  if (
    !snapshot ||
    (intent &&
      ((!intent.run && !dreameShortcutActions(snapshot).includes(intent.kind)) ||
        (intent.run && snapshot.sharedRun?.mapHold)))
  ) {
    return { status: 409, value: { error: 'shortcutUnavailable' } };
  }
  const headers = {
    ...traceHeaders(),
    'sec-fetch-site': 'same-origin',
    ...(token && { cookie: token }),
    ...(intent && { origin: upstream, 'content-type': 'application/json', 'x-dreame-csrf': dreameCsrf(session) }),
  };
  const scope = snapshot.runtimeGeneration
    ? '?' + new URLSearchParams({ runtimeDevice: id, runtimeGeneration: snapshot.runtimeGeneration })
    : '';
  signal.throwIfAborted();
  const response = await fetch(upstream + '/api/v1/commands' + (receiptId ? '/' + receiptId : '') + scope, {
    method: intent ? 'POST' : 'GET',
    headers,
    redirect: 'error',
    signal,
    body: intent ? JSON.stringify(dreameCommandBody(id, intent)) : null,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return {
      status: response.status >= 400 && response.status <= 599 ? response.status : 502,
      value: { error: 'upstreamRejected' },
    };
  }
  const expected = intent?.id ?? receiptId;
  if (!expected) throw new Error('Missing Dreame receipt identity');
  const value = decodeDreameShortcutReceipt(expected, await upstreamJson(response));
  return { status: 200, value };
}

export async function handleShortcut(
  req: RequestMessage,
  res: Reply,
  url: URL,
  origin: string,
  ports: Record<string, number>,
  json: SendJson,
  { mock = false }: { mock?: boolean } = {},
) {
  const refuse = (status: number, error: string) => {
    res.setHeader('X-HomeHub-Dispatch', 'none');
    return json(res, status, { error });
  };
  const catalog =
    /^\/api\/v1\/shortcuts\/(climate|lighting|aircare|switcher|dreame|camera)\/@schedules(?:\/([A-Za-z0-9_-]{1,96}))?$/.exec(
      url.pathname,
    );
  if (
    catalog &&
    (req.method !== 'GET' ||
      url.search ||
      (catalog[2] &&
        catalog[1] !== 'switcher' &&
        !(catalog[1] === 'aircare' && (catalog[2] === 'devices' || /^[a-f0-9]{8}$/.test(catalog[2])))))
  )
    return refuse(404, 'notFound');
  const match = catalog
    ? [catalog[0], catalog[1], catalog[2] ?? 'catalog']
    : /^\/api\/v1\/shortcuts\/([a-z]+)\/([A-Za-z0-9_:-]{1,96})(?:\/receipts\/([a-f0-9-]{36})|\/(power|talk|recording)|\/recording\/download\/([a-f0-9-]{36})|\/archive\/(session|catalog|\d{1,10}))?$/.exec(
        url.pathname,
      );
  if (!match || !match[1] || !match[2] || (url.search && !match[6]) || !Object.hasOwn(ports, match[1]))
    return refuse(404, 'notFound');
  const [, app, id, receiptId, cameraAction, ticket, archive] = match;
  const dreame = app === 'dreame';
  const camera = app === 'camera';
  if (
    (!catalog && !(camera ? cameraShortcutIdentity(id) : dreame ? dreameIdentity(id) : validTarget(app, id))) ||
    (receiptId && (!dreame || !dreameIdentity(receiptId) || req.method !== 'GET')) ||
    (cameraAction && (!camera || req.method !== 'POST')) ||
    (ticket && (!camera || !uuid.test(ticket) || req.method !== 'GET')) ||
    (archive && (!camera || req.method !== 'GET'))
  )
    return refuse(404, 'notFound');
  if (
    req.headers.host !== new URL(origin).host ||
    (req.headers.origin && req.headers.origin !== origin) ||
    !['GET', 'POST'].includes(req.method ?? '') ||
    (!ticket && req.headers['x-homehub-client'] !== 'shortcut') ||
    (req.method === 'POST' && req.headers.origin !== origin) ||
    ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'])
  )
    return refuse(403, 'forbidden');
  const port = ports[app];
  if (!validPort(port, origin)) return json(res, 503, { error: 'unavailable' });
  const upstream = 'http://127.0.0.1:' + port;
  let exchange: ((signal: AbortSignal) => Promise<{ status: number; value: unknown }>) | undefined;
  let native;
  try {
    if (catalog && camera)
      exchange = async signal => {
        const result = await fetch(upstream + '/api/cameras/schedules', { signal, redirect: 'error' });
        if (!result.ok) {
          await result.body?.cancel();
          throw Error('Camera schedules unavailable');
        }
        return { status: 200, value: await upstreamJson(result) };
      };
    else if (catalog && dreame)
      exchange = async signal => {
        const inbound = await fetch(upstream + '/api/v1/session', { redirect: 'error', signal });
        const token = inbound.headers
          .getSetCookie()
          .map(v => v.split(';')[0] ?? '')
          .find(v => v.startsWith('dreame_local='));
        if (!inbound.ok || !token || !dreameIdentity(token.slice('dreame_local='.length))) {
          await inbound.body?.cancel();
          throw new Error('Session unavailable');
        }
        const { snapshot } = await upstreamJson(inbound);
        const device = snapshot?.device?.id,
          generation = snapshot?.runtimeGeneration;
        if (!dreameIdentity(device) || !dreameIdentity(generation)) throw new Error('No robot');
        const query = new URLSearchParams({ runtimeDevice: device, runtimeGeneration: generation });
        const result = await fetch(upstream + '/api/v1/schedules?' + query, {
          signal,
          redirect: 'error',
          headers: { cookie: token },
        });
        if (!result.ok) {
          await result.body?.cancel();
          throw new Error('Schedules unavailable');
        }
        return { status: 200, value: { list: await upstreamJson(result), device, name: snapshot.device.name } };
      };
    else if (camera) {
      const payload = req.method === 'POST' ? await incoming(req, cameraAction === 'talk' ? 11000 : 1024) : undefined;
      if (cameraAction === 'power') {
        const intent = cameraPowerIntent(payload);
        exchange = signal => cameraPowerExchange(upstream, id, intent, signal);
      } else if (cameraAction === 'talk') {
        const intent = cameraTalkIntent(payload);
        exchange = signal => cameraTalkExchange(upstream, id, intent, signal);
      } else if (cameraAction === 'recording') {
        const intent = cameraRecordingIntent(payload);
        exchange = signal => cameraRecordingExchange(upstream, id, intent, signal);
      } else {
        const intent = req.method === 'POST' ? cameraControlIntent(payload) : undefined;
        exchange = signal => cameraExchange(upstream, id, intent, signal);
      }
    } else if (dreame) {
      const intent = req.method === 'POST' ? readDreameIntent(await incoming(req)) : undefined;
      exchange = signal => dreameExchange(upstream, id, intent, receiptId, signal, mock);
    } else if (nativeApp(app) && (catalog || validTarget(app, id))) {
      const target = { app, id };
      const plan =
        req.method === 'GET'
          ? {
              path: catalog
                ? app === 'lighting'
                  ? '/api/lighting/schedules'
                  : app === 'switcher'
                    ? catalog[2]
                      ? '/api/devices/' + id + '/schedules'
                      : '/api/devices'
                    : app === 'aircare' && catalog[2]
                      ? id === 'devices'
                        ? '/api/devices'
                        : '/api/devices/' + id + '/history'
                      : '/api/schedules'
                : readPath(target),
              method: 'GET',
              body: undefined,
            }
          : commandPlan(target, await incoming(req));
      native = { target, plan };
    }
  } catch {
    return refuse(400, 'invalidRequest');
  }
  if (res.destroyed || req.aborted) return;
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once('close', close);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(req.method === 'GET' ? 7000 : 40000)]);
  try {
    if (ticket) return await cameraRecordingDownload(res, upstream, id, ticket, json, controller.signal);
    if (archive) return await cameraArchive(res, upstream, id, archive, url.searchParams, json, controller.signal);
    if (exchange) {
      const { status, value } = await exchange(signal);
      signal.throwIfAborted();
      return json(res, status, value);
    }
    if (!native) return refuse(404, 'notFound');
    const { target, plan } = native;
    const headers: Record<string, string> = {
      ...traceHeaders(),
      [clientHeader(target.app)]: 'web',
      'sec-fetch-site': 'same-origin',
    };
    const cookie = cookieNames[target.app];
    if (cookie) {
      const page = await fetch(upstream + '/', { redirect: 'error', signal });
      const token = page.headers
        .getSetCookie()
        .map(value => value.split(';')[0] ?? '')
        .find(value => value.startsWith(cookie + '='));
      await page.body?.cancel();
      if (!page.ok || (token ? !/^[A-Za-z0-9_-]{1,128}$/.test(token.slice(cookie.length + 1)) : !mock))
        throw new Error('Session unavailable');
      if (token) headers.cookie = token;
    }
    signal.throwIfAborted();
    const response = await fetch(upstream + plan.path, {
      method: plan.method,
      redirect: 'error',
      signal,
      headers: { ...headers, ...(plan.body && { origin: upstream, 'content-type': 'application/json' }) },
      body: plan.body ? JSON.stringify(plan.body) : null,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500 && response.headers.get('x-homehub-dispatch') === 'none')
        return refuse(response.status, 'upstreamRejected');
      return json(res, response.status >= 400 && response.status <= 599 ? response.status : 502, {
        error: 'upstreamRejected',
      });
    }
    const value = await upstreamJson(response);
    signal.throwIfAborted();
    return json(res, 200, value);
  } catch {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) return json(res, 503, { error: 'unavailable' });
  } finally {
    res.removeListener('close', close);
  }
}
