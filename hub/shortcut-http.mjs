import { clientHeader, cookieNames, commandPlan, readPath, validTarget } from './frontend/native-shortcut-contract.mts';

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
export async function handleShortcut(req, res, url, origin, ports, json, { mock = false } = {}) {
  const match = /^\/api\/v1\/shortcuts\/([a-z]+)\/([A-Za-z0-9_:-]{1,96})$/.exec(url.pathname);
  if (!match || url.search || !validTarget(match[1], match[2]) || !Object.hasOwn(ports, match[1])) return json(res, 404, { error: 'notFound' });
  if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) || !['GET','POST'].includes(req.method) || req.headers['x-homehub-client'] !== 'shortcut' || (req.method === 'POST' && req.headers.origin !== origin) || ![undefined,'same-origin','none'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'forbidden' });
  const target = { app: match[1], id: match[2] };
  const port = ports[target.app];
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || origin === 'http://127.0.0.1:' + port) return json(res, 503, { error: 'unavailable' });
  let plan;
  try { plan = req.method === 'GET' ? { path: readPath(target), method: 'GET' } : commandPlan(target, await incoming(req)); }
  catch { return json(res, 400, { error: 'invalidRequest' }); }
  if (res.destroyed || req.aborted) return;
  const upstream = 'http://127.0.0.1:' + port;
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once('close', close);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(req.method === 'GET' ? 7000 : 40000)]);
  try {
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
    if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) { await response.body?.cancel(); throw new Error('Invalid response'); }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBody(response, MAX_RESPONSE)));
    signal.throwIfAborted();
    return json(res, 200, value);
  } catch { if (!res.destroyed) return json(res, 503, { error: 'unavailable' }); }
  finally { res.removeListener('close', close); }
}
