import { clientHeader, cookieNames, commandPlan, readPath, validTarget } from './frontend/native-shortcut-contract.mts';
import { decodeDreameShortcut, decodeDreameShortcutReceipt, dreameCommandBody, dreameCsrf, dreameIdentity,
  dreameSessionPath, dreameShortcutActions, readDreameIntent } from './frontend/dreame-shortcut-contract.mts';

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
  if (!(dreame ? dreameIdentity(id) : validTarget(app, id)) ||
      (receiptId && (!dreame || !dreameIdentity(receiptId) || req.method !== 'GET'))) return json(res, 404, { error: 'notFound' });
  if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) || !['GET','POST'].includes(req.method) || req.headers['x-homehub-client'] !== 'shortcut' || (req.method === 'POST' && req.headers.origin !== origin) || ![undefined,'same-origin','none'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'forbidden' });
  const target = { app: match[1], id: match[2] };
  const port = ports[target.app];
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || origin === 'http://127.0.0.1:' + port) return json(res, 503, { error: 'unavailable' });
  let plan, intent;
  try {
    if (dreame) {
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
