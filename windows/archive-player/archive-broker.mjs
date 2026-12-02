import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const brokerPort = 40945;
export const cameraOrigin = 'http://127.0.0.1:38737';
const cameraId = /^device-[a-f0-9]{24}$/;
const ticket = /^[a-f0-9]{48}$/;
const finishStates = new Map([
  ['source-and-player-ended', 'ended'],
  ['window-closed', 'closed'],
  ['budget-exhausted', 'time-limit'],
]);

export function archiveBroker({ origin = cameraOrigin, secret, launch, allowedCamera, now = Date.now }) {
  if (!ticket.test(secret)) throw new Error('Missing local pairing key');
  let current;
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000 }, async (req, res) => {
    const host = '127.0.0.1:' + server.address()?.port;
    if (req.headers.host !== host || req.headers.origin !== origin) return respond(res, 403);
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, x-homehub-archive-pair');
      return respond(res, 204);
    }
    const pair = req.headers['x-homehub-archive-pair'];
    if (typeof pair !== 'string' || !ticket.test(pair) ||
        !timingSafeEqual(Buffer.from(pair, 'hex'), Buffer.from(secret, 'hex'))) return respond(res, 403);
    if (req.method === 'GET') {
      const heartbeat = /^\/status\?id=([a-f0-9]{32})$/.exec(req.url);
      if (heartbeat) {
        if (current?.id !== heartbeat[1]) return respond(res, 200, { state: 'ended', pilot: true });
        current.touched = performance.now();
      } else if (req.url !== '/status') return respond(res, 404);
      return respond(res, 200, { state: current?.state ?? 'ready', pilot: true,
        ...(heartbeat && Number.isSafeInteger(current?.recoveryAt) && { recoveryAt: current.recoveryAt }) });
    }
    if (req.method !== 'POST' || !['/open', '/stop'].includes(req.url)) return respond(res, 404);
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || !Number.isInteger(length) || length < 2 || length > 192 ||
        req.headers['transfer-encoding']) return respond(res, 400);
    try {
      const chunks = [];
      let read = 0;
      for await (const chunk of req) {
        read += chunk.length;
        if (read > length) return respond(res, 400);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      if (req.url === '/stop') {
        if (Object.keys(body ?? {}).length !== 1 || !current || body?.id !== current.id) return respond(res, 404);
        current.stop.abort();
        await current.done;
        return respond(res, 200, { state: 'ready' });
      }
      const { camera, at } = body ?? {};
      if (Object.keys(body ?? {}).length !== 2 || typeof camera !== 'string' || !cameraId.test(camera) ||
          !Number.isSafeInteger(at) || at < 1577836800 || at * 1000 > now() - 15 * 60000) return respond(res, 400);
      if (current && ['opening', 'opened'].includes(current.state)) return respond(res, 409);
      const session = { id: randomBytes(16).toString('hex'), state: 'opening', touched: performance.now(), stop: new AbortController() };
      current = session;
      session.done = (async () => {
        try {
          if (!await allowedCamera(camera, session.stop.signal)) {
            session.state = 'error';
            return;
          }
          session.stop.signal.throwIfAborted();
          session.state = 'opened';
          const result = await launch({ camera, at: at * 1000, signal: session.stop.signal });
          const terminal = result.reports.at(-1)?.status;
          if (session.stop.signal.aborted) session.state = 'closed';
          else if (!result.failure && result.nativeExit === 0) session.state = finishStates.get(terminal) ?? 'error';
          else session.state = 'error';
          if (session.state === 'error' && Number.isSafeInteger(result.recoveryAt) && result.recoveryAt > at &&
              result.recoveryAt * 1000 < now() && ['producer-error', 'partial-coverage', 'unexpected-source-boundary'].includes(terminal)) {
            session.recoveryAt = result.recoveryAt;
          }
        } catch {
          session.state = session.stop.signal.aborted ? 'closed' : 'error';
        }
      })();
      return respond(res, 202, { id: session.id });
    } catch { return respond(res, 400); }
  });
  // Chromium may run a hidden tab's chained timers only once a minute.
  const expiry = setInterval(() => {
    if (current && ['opening', 'opened'].includes(current.state) && performance.now() - current.touched > 90000) current.stop.abort();
  }, 2500).unref();
  return { server, async stop() {
    clearInterval(expiry);
    current?.stop.abort();
    server.close();
    server.closeAllConnections();
    await current?.done;
  } };
}

function respond(res, status, result) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', Connection: 'close' });
  res.end(result === undefined ? undefined : JSON.stringify(result));
}
