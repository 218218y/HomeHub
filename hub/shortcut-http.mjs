import { clientHeader, cookieNames, commandPlan, readPath, validTarget } from './frontend/native-shortcut-contract.mts';
import { decodeDreameShortcut, decodeDreameShortcutReceipt, dreameCommandBody, dreameCsrf, dreameIdentity,
  dreameSessionPath, dreameShortcutActions, readDreameIntent } from './frontend/dreame-shortcut-contract.mts';
import { cameraControlIntent, cameraInventoryPath, cameraMovePath, cameraQualityPath, cameraShortcutIdentity, cameraStreamAllowed,
  cameraStreamOptions, cameraStreamPath, projectCameraShortcut } from './frontend/camera-shortcut-contract.mts';
import { relayWebSocket } from './stream-relay.mjs';

// Only fixed loopback endpoints. Never forward incoming headers, cookies,
// redirects or arbitrary URLs. Credentials live only within one exchange.
const MAX_RESPONSE = 1024 * 1024;
async function boundedBody(response, limit) {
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
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
async function incoming(req) {
  if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] || !/^\d{1,4}$/.test(req.headers['content-length'] ?? '') || Number(req.headers['content-length']) > 1024) throw new Error('Invalid request');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024) throw new Error('Invalid request');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function upstreamJson(response) {
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Invalid response');
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBody(response, MAX_RESPONSE)));
}

async function readCameraShortcut(upstream, id, signal) {
  const response = await fetch(upstream + cameraInventoryPath(id), { signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Camera inventory unavailable');
  }
  const value = projectCameraShortcut(id, await upstreamJson(response));
  signal.throwIfAborted();
  return value;
}

async function cameraExchange(upstream, id, intent, signal) {
  const camera = await readCameraShortcut(upstream, id, signal);
  if (!intent) return { status: 200, value: { camera } };
  const quality = intent.kind === 'quality';
  if (!camera || camera.power !== 'allowed' || camera.freshness !== 'current' || camera.id !== intent.id || (quality ? !camera.qualities : !camera.move)) {
    return { status: 409, value: { error: 'shortcutUnavailable' } };
  }
  const path = quality ? cameraQualityPath(camera.id) : cameraMovePath(camera.id, intent.owner);
  const body = quality ? { view: intent.owner, tab: intent.tab, quality: intent.quality } : { direction: intent.direction };
  const response = await fetch(upstream + path, {
    method: 'POST', redirect: 'error', signal,
    headers: { origin: upstream, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-camera-action': intent.kind },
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

const validPort = (port, origin) => Number.isInteger(port) && port >= 1024 && port <= 65535 && origin !== 'http://127.0.0.1:' + port;

export function cameraShortcutStreams(origin, port) {
  const host = new URL(origin).host;
  const sockets = new Set();
  const statuses = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 429: 'Too Many Requests',
    502: 'Bad Gateway', 503: 'Service Unavailable' };
  return async (req, socket, head) => {
    const fail = code => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${code} ${statuses[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    socket.on('error', () => socket.destroy());
    if (req.method !== 'GET' || req.headers.host !== host || req.headers.origin !== origin ||
        ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return fail(403);
    let url;
    try { url = new URL(req.url, origin); } catch { return fail(400); }
    const match = /^\/api\/v1\/shortcuts\/camera\/([^/]+)\/stream$/.exec(url.pathname);
    if (!match || !cameraShortcutIdentity(match[1])) return fail(404);
    if (!validPort(port, origin)) return fail(503);
    let expected;
    try { expected = cameraStreamOptions(url.searchParams); } catch { return fail(400); }
    if (sockets.size >= 32) return fail(429);
    const disconnect = new AbortController();
    sockets.add(socket);
    socket.once('end', () => socket.destroy());
    socket.once('close', () => { sockets.delete(socket); disconnect.abort(); });
    const upstream = 'http://127.0.0.1:' + port;
    try {
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(7000)]);
      const camera = await readCameraShortcut(upstream, match[1], signal);
      if (!camera) return fail(404);
      if (camera.id !== expected.id || !cameraStreamAllowed(camera, expected.stream)) return fail(409);
      if (socket.destroyed || disconnect.signal.aborted) return;
      relayWebSocket(req, socket, head, upstream + cameraStreamPath(camera, expected.stream),
        { host: new URL(upstream).host, origin: upstream, 'sec-fetch-site': 'same-origin' }, fail);
    } catch { fail(503); }
  };
}

async function dreameExchange(upstream, id, intent, receiptId, signal, mock) {
  const inbound = await fetch(upstream + dreameSessionPath(id), { redirect: 'error', signal });
  const token = inbound.headers.getSetCookie().map(value => value.split(';')[0])
    .find(value => value.startsWith('dreame_local='));
  if (!inbound.ok || (token ? !dreameIdentity(token.slice('dreame_local='.length)) : !mock)) {
    await inbound.body?.cancel();
    throw new Error('Dreame session unavailable');
  }
  const session = await upstreamJson(inbound);
  const snapshot = decodeDreameShortcut(id, session);
  if (!intent && !receiptId) return { status: 200, value: { snapshot } };
  if (!snapshot || (intent && !dreameShortcutActions(snapshot).includes(intent.kind))) {
    return { status: 409, value: { error: 'shortcutUnavailable' } };
  }
  const headers = { 'sec-fetch-site': 'same-origin', ...(token && { cookie: token }),
    ...(intent && { origin: upstream, 'content-type': 'application/json', 'x-dreame-csrf': dreameCsrf(session) }) };
  signal.throwIfAborted();
  const response = await fetch(upstream + '/api/v1/commands' + (receiptId ? '/' + receiptId : ''), {
    method: intent ? 'POST' : 'GET', headers, redirect: 'error', signal,
    body: intent ? JSON.stringify(dreameCommandBody(id, intent)) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status >= 400 && response.status <= 599 ? response.status : 502, value: { error: 'upstreamRejected' } };
  }
  const value = decodeDreameShortcutReceipt(intent?.id ?? receiptId, await upstreamJson(response));
  return { status: 200, value };
}

export async function handleShortcut(req, res, url, origin, ports, json, { mock = false } = {}) {
  const match = /^\/api\/v1\/shortcuts\/([a-z]+)\/([A-Za-z0-9_:-]{1,96})(?:\/receipts\/([a-f0-9-]{36}))?$/.exec(url.pathname);
  if (!match || url.search || !Object.hasOwn(ports, match[1])) return json(res, 404, { error: 'notFound' });
  const [, app, id, receiptId] = match;
  const dreame = app === 'dreame';
  const camera = app === 'camera';
  if (!(camera ? cameraShortcutIdentity(id) : dreame ? dreameIdentity(id) : validTarget(app, id)) ||
      (receiptId && (!dreame || !dreameIdentity(receiptId) || req.method !== 'GET'))) return json(res, 404, { error: 'notFound' });
  if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) || !['GET','POST'].includes(req.method) || req.headers['x-homehub-client'] !== 'shortcut' || (req.method === 'POST' && req.headers.origin !== origin) || ![undefined,'same-origin','none'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'forbidden' });
  const target = { app: match[1], id: match[2] };
  const port = ports[target.app];
  if (!validPort(port, origin)) return json(res, 503, { error: 'unavailable' });
  let plan, intent;
  try {
    if (camera) {
      if (req.method === 'POST') intent = cameraControlIntent(await incoming(req));
    } else if (dreame) {
      if (req.method === 'POST') intent = readDreameIntent(await incoming(req));
    } else plan = req.method === 'GET' ? { path: readPath(target), method: 'GET' } : commandPlan(target, await incoming(req));
  }
  catch { return json(res, 400, { error: 'invalidRequest' }); }
  if (res.destroyed || req.aborted) return;
  const upstream = 'http://127.0.0.1:' + port;
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once('close', close);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(req.method === 'GET' ? 7000 : 40000)]);
  try {
    if (camera) {
      const { status, value } = await cameraExchange(upstream, id, intent, signal);
      signal.throwIfAborted();
      return json(res, status, value);
    }
    if (dreame) {
      const { status, value } = await dreameExchange(upstream, id, intent, receiptId, signal, mock);
      signal.throwIfAborted();
      return json(res, status, value);
    }
    const headers = { [clientHeader(target.app)]: 'web', 'sec-fetch-site': 'same-origin' };
    const cookie = cookieNames[target.app];
    if (cookie) {
      const page = await fetch(upstream + '/', { redirect: 'error', signal });
      const token = page.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value.startsWith(cookie + '='));
      await page.body?.cancel();
      if (!page.ok || (token ? !/^[A-Za-z0-9_-]{1,128}$/.test(token.slice(cookie.length + 1)) : !mock)) throw new Error('Session unavailable');
      if (token) headers.cookie = token;
    }
    signal.throwIfAborted();
    const response = await fetch(upstream + plan.path, { method: plan.method, redirect: 'error', signal,
      headers: { ...headers, ...(plan.body && { origin: upstream, 'content-type': 'application/json' }) },
      body: plan.body ? JSON.stringify(plan.body) : undefined });
    if (!response.ok) { await response.body?.cancel(); return json(res, response.status >= 400 && response.status <= 599 ? response.status : 502, { error: 'upstreamRejected' }); }
    const value = await upstreamJson(response);
    signal.throwIfAborted();
    return json(res, 200, value);
  } catch { if (!res.destroyed) return json(res, 503, { error: 'unavailable' }); }
  finally { res.removeListener('close', close); }
}
