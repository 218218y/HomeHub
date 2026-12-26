import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const defaultCameraPort = 38737;
export const brokerPort = 40945;
export const cameraOrigin = 'http://127.0.0.1:' + defaultCameraPort;

export function companionEndpoints(camera?: string, broker?: string) {
  if (camera === undefined && broker === undefined)
    return { origin: cameraOrigin, cameraPort: defaultCameraPort, brokerPort };
  const valid = (value: string | undefined): value is string =>
    value !== undefined && /^[1-9]\d{3,4}$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535;
  const reserved = [defaultCameraPort, brokerPort];
  if (
    !valid(camera) ||
    !valid(broker) ||
    camera === broker ||
    [camera, broker].some(value => reserved.includes(Number(value)))
  ) {
    throw new Error('An isolated companion needs distinct --camera-port and --broker-port values outside the defaults');
  }
  return { origin: 'http://127.0.0.1:' + camera, cameraPort: Number(camera), brokerPort: Number(broker) };
}
const cameraId = /^device-[a-f0-9]{24}$/;
const ticket = /^[a-f0-9]{48}$/;
const operationId = /^[a-f0-9]{32}$/;
const operationLifetime = 120000;
const finishStates = new Map([
  ['source-and-player-ended', 'ended'],
  ['window-closed', 'closed'],
  ['budget-exhausted', 'time-limit'],
]);

interface Session {
  id: string;
  state: string;
  touched: number;
  stop: AbortController;
  done?: Promise<void>;
  recoveryAt?: number;
}
/** One request of the page, kept so that a repeated request never opens a second player. */
interface Operation {
  touched: number;
  cancelled?: boolean;
  camera?: string;
  at?: number;
  session?: Session;
}
/** What the page may ask to play. The time is in milliseconds. */
export interface PlaybackRequest {
  camera: string;
  at: number;
  signal: AbortSignal;
}
export interface PlaybackResult {
  reports: { status: string; nextWindowOffered: boolean; nextWindow: string }[];
  failure: string | null;
  nativeExit: number | string | null;
  recoveryAt?: number;
}

export function archiveBroker({
  origin = cameraOrigin,
  secret,
  launch,
  allowedCamera,
  now = Date.now,
}: {
  origin?: string;
  secret: string;
  launch: (request: PlaybackRequest) => Promise<PlaybackResult>;
  allowedCamera: (camera: string, signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
}) {
  if (!ticket.test(secret)) throw new Error('Missing local pairing key');
  let current: Session | undefined;
  let stopping: Promise<void> | undefined;
  const operations = new Map<string, Operation>();
  const active = (session: Session | undefined) => ['opening', 'opened'].includes(session?.state ?? '');
  function remember(id: string, entry: Omit<Operation, 'touched'>) {
    const time = performance.now();
    for (const [key, prior] of operations) {
      if (!active(prior.session) && time - prior.touched > operationLifetime) operations.delete(key);
    }
    if (operations.size >= 64) return false;
    operations.set(id, { ...entry, touched: time });
    return true;
  }
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000 }, async (req, res) => {
    if (stopping) return respond(res, 503);
    const host = '127.0.0.1:' + (server.address() as AddressInfo | null)?.port;
    if (req.headers.host !== host || req.headers.origin !== origin) return respond(res, 403);
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, x-homehub-archive-pair');
      return respond(res, 204);
    }
    const pair = req.headers['x-homehub-archive-pair'];
    if (
      typeof pair !== 'string' ||
      !ticket.test(pair) ||
      !timingSafeEqual(Buffer.from(pair, 'hex'), Buffer.from(secret, 'hex'))
    )
      return respond(res, 403);
    if (req.method === 'GET') {
      const heartbeat = /^\/status\?id=([a-f0-9]{32})$/.exec(req.url ?? '');
      if (heartbeat) {
        if (!current || current.id !== heartbeat[1]) return respond(res, 200, { state: 'ended', pilot: true });
        current.touched = performance.now();
      } else if (req.url === '/status?handoff=1') {
        return respond(res, 200, { state: current?.state ?? 'ready', handoff: 1 });
      } else if (req.url !== '/status') return respond(res, 404);
      return respond(res, 200, {
        state: current?.state ?? 'ready',
        pilot: true,
        ...(heartbeat && current?.recoveryAt !== undefined && { recoveryAt: current.recoveryAt }),
      });
    }
    if (req.method !== 'POST' || !['/open', '/stop'].includes(req.url ?? '')) return respond(res, 404);
    const length = Number(req.headers['content-length']);
    if (
      req.headers['content-type'] !== 'application/json' ||
      !Number.isInteger(length) ||
      length < 2 ||
      length > 192 ||
      req.headers['transfer-encoding']
    )
      return respond(res, 400);
    try {
      const chunks: Buffer[] = [];
      let read = 0;
      for await (const chunk of req) {
        read += chunk.length;
        if (read > length) return respond(res, 400);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (stopping) return respond(res, 503);
      if (req.url === '/stop') {
        if (Object.keys(body ?? {}).length !== 1) return respond(res, 404);
        let target: Session | undefined;
        if (typeof body?.operation === 'string' && operationId.test(body.operation)) {
          const entry = operations.get(body.operation);
          if (!entry) {
            if (!remember(body.operation, { cancelled: true })) return respond(res, 503);
          } else {
            entry.cancelled = true;
            entry.touched = performance.now();
            target = entry.session;
          }
        } else {
          if (!current || body?.id !== current.id) return respond(res, 404);
          target = current;
        }
        target?.stop.abort();
        await target?.done;
        return respond(res, 200, { state: 'ready' });
      }
      const { camera, at, operation } = body ?? {};
      if (
        Object.keys(body ?? {}).length !== (operation === undefined ? 2 : 3) ||
        (operation !== undefined && (typeof operation !== 'string' || !operationId.test(operation))) ||
        typeof camera !== 'string' ||
        !cameraId.test(camera) ||
        !Number.isSafeInteger(at) ||
        at < 1577836800 ||
        at * 1000 > now() - 15 * 60000
      )
        return respond(res, 400);
      const prior = operations.get(operation);
      if (prior) {
        if (
          prior.cancelled ||
          prior.camera !== camera ||
          prior.at !== at ||
          !prior.session ||
          prior.session !== current ||
          prior.session.stop.signal.aborted
        )
          return respond(res, 409);
        return respond(res, 202, { id: prior.session.id });
      }
      if (active(current)) return respond(res, 409);
      const session: Session = {
        id: randomBytes(16).toString('hex'),
        state: 'opening',
        touched: performance.now(),
        stop: new AbortController(),
      };
      if (operation !== undefined && !remember(operation, { camera, at, session })) return respond(res, 503);
      current = session;
      session.done = (async () => {
        try {
          if (!(await allowedCamera(camera, session.stop.signal))) {
            session.state = session.stop.signal.aborted ? 'closed' : 'open-failed';
            return;
          }
          session.stop.signal.throwIfAborted();
          session.state = 'opened';
          const result = await launch({ camera, at: at * 1000, signal: session.stop.signal });
          const last = result.reports.at(-1);
          const terminal = last?.status;
          if (session.stop.signal.aborted) session.state = 'closed';
          else if (!result.failure && result.nativeExit === 0)
            session.state = finishStates.get(terminal ?? '') ?? 'error';
          else session.state = 'error';
          if (session.state === 'ended' && last?.nextWindowOffered && last.nextWindow !== 'not-offered') {
            session.state = 'continuation-unverified';
          }
          if (
            session.state === 'error' &&
            result.recoveryAt !== undefined &&
            Number.isSafeInteger(result.recoveryAt) &&
            result.recoveryAt > at &&
            result.recoveryAt * 1000 < now() &&
            ['producer-error', 'partial-coverage', 'unexpected-source-boundary'].includes(terminal ?? '')
          ) {
            session.recoveryAt = result.recoveryAt;
          }
        } catch {
          session.state = session.stop.signal.aborted ? 'closed' : 'open-failed';
        } finally {
          const entry = operations.get(operation);
          if (entry) entry.touched = performance.now();
        }
      })();
      return respond(res, 202, { id: session.id });
    } catch {
      return respond(res, 400);
    }
  });
  // Chromium may run a hidden tab's chained timers only once a minute.
  const expiry = setInterval(() => {
    if (current && ['opening', 'opened'].includes(current.state) && performance.now() - current.touched > 90000)
      current.stop.abort();
  }, 2500).unref();
  return {
    server,
    stop() {
      return (stopping ??= Promise.resolve().then(async () => {
        clearInterval(expiry);
        current?.stop.abort();
        const closed = new Promise<void>((resolve, reject) =>
          server.close(error =>
            error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve(),
          ),
        );
        server.closeAllConnections();
        await Promise.all([closed, current?.done]);
      }));
    },
  };
}

function respond(res: ServerResponse, status: number, result?: unknown) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  res.end(result === undefined ? undefined : JSON.stringify(result));
}
