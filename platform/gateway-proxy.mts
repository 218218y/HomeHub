import { cloudFramePolicy } from './cloud-origin.mts';
import { request } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { cookieValue, sessionDevice } from './gateway-access.mts';
import { requestHeader } from './request-log.mts';
import { relayWebSocket } from './upstream-websocket.mts';

const inbound = ['accept', 'content-type', 'content-length', 'range', 'if-range'];
const outbound = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'content-disposition',
  'retry-after',
  'x-camera-download',
  'x-camera-start-offset',
  'x-camera-video-type',
  'x-camera-media-speed',
  'x-camera-rate-mode',
  'x-camera-run-end',
  'server-timing',
  'content-security-policy',
  'x-frame-options',
];
const sessionValue = /^[A-Za-z0-9_-]{1,128}$/;

type Target = NonNullable<ReturnType<typeof import('./gateway-policy.mts').appPolicy>> & {
  origin: string;
  search: string;
  request?: string;
};
type ProxySettings = { origin: string; homeOrigin: string; cloudOrigin?: string | undefined };
type Fail = (status: 400 | 502) => void;

function upstreamHeaders(req: import('node:http').IncomingMessage, target: Target) {
  const headers: Record<string, string> = { host: new URL(target.origin).host, 'sec-fetch-site': 'same-origin' };
  if (req.headers.origin || req.headers.upgrade) headers.origin = target.origin;
  for (const name of [...inbound, ...target.spec.headers]) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  if (target.request) headers[requestHeader] = target.request;
  if (target.spec.cookie) {
    const value = cookieValue(req.headers, '__Secure-hh-' + target.spec.cookie);
    if (value && sessionValue.test(value)) headers.cookie = target.spec.cookie + '=' + value;
  }
  return headers;
}

function applicationCookie(source: import('node:http').IncomingHttpHeaders, name: string | undefined) {
  for (const item of source['set-cookie'] || []) {
    const equal = item.indexOf('=');
    const value = item.slice(equal + 1).split(';')[0] ?? '';
    if (equal > 0 && item.slice(0, equal) === name && sessionValue.test(value)) return name + '=' + value;
  }
}

function scopedCookie(cookie: string, target: Target) {
  return '__Secure-hh-' + cookie + '; Path=' + target.mount + '/; Secure; HttpOnly; SameSite=Strict';
}

function openApplicationSession(target: Target, signal: AbortSignal) {
  return new Promise((resolve: (value: string | undefined) => void) => {
    const upstream = request(
      target.origin + '/',
      { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) },
      response => {
        const cookie =
          response.statusCode === 200 ? applicationCookie(response.headers, target.spec.cookie) : undefined;
        response.destroy();
        resolve(cookie);
      },
    );
    upstream.on('error', () => resolve(undefined));
    upstream.end();
  });
}

function responseHeaders(source: import('node:http').IncomingHttpHeaders, target: Target, settings: ProxySettings) {
  const headers: Record<string, string> = {};
  for (const name of outbound) {
    const value = source[name];
    if (typeof value === 'string') headers[name] = value;
  }
  // The typeface is the same for everyone. For any other answer the gateway's own "no-store" stands.
  if (/^font\//.test(headers['content-type'] ?? '') && source['cache-control'])
    headers['cache-control'] = source['cache-control'];
  // An application's statement that it refused a request before acting on it.
  if (source['x-homehub-dispatch'] === 'none') headers['x-homehub-dispatch'] = 'none';
  if (source.location) {
    const destination = new URL(source.location, target.origin);
    if (destination.origin === target.origin && destination.pathname.startsWith('/')) {
      headers.location = target.mount + destination.pathname + destination.search + destination.hash;
    } else if (destination.origin === settings.homeOrigin) headers.location = '/';
    else throw new Error('Unexpected upstream redirect');
  }
  const cookie = applicationCookie(source, target.spec.cookie);
  if (cookie) headers['set-cookie'] = scopedCookie(cookie, target);
  if (headers['content-security-policy']) {
    headers['content-security-policy'] = headers['content-security-policy']
      .split(';')
      .map(directive => {
        const pieces = directive
          .trim()
          .split(/\s+/)
          .map(value =>
            value === settings.homeOrigin
              ? "'self'"
              : value === target.origin.replace(/^http:/, 'ws:')
                ? settings.origin.replace(/^https:/, 'wss:')
                : value,
          );
        return pieces.join(' ');
      })
      .join('; ');
  }
  return headers;
}

// The containing HomeHub portal owns the install manifest. A nested app's
// manifest fetch omits session cookies by default and its start_url is local.
// Everything else in the page is already relative: seal-build.mts checks it.
export function withoutManifest(html: string) {
  return html.replace(/<link\b[^>]*\srel\s*=\s*(["'])manifest\1[^>]*>/gi, '');
}

async function readText(response: import('node:http').IncomingMessage, limit: number) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new Error('Unexpected application resource size');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The gateway owns and tracks the downstream connection before resolving the target.
export async function forwardHttp(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  target: Target,
  settings: ProxySettings,
  session: { id: string; account: { role: string } },
  fail: (status: 401 | 502) => void,
  stillCurrent: () => boolean,
) {
  const forwardedHeaders = upstreamHeaders(req, target);
  const read = req.method === 'GET' || req.method === 'HEAD';
  const renew = read && ['climate', 'lighting', 'aircare'].includes(target.id) && target.upstream.startsWith('/api/');
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  let cookie: string | undefined;
  if (renew && !forwardedHeaders.cookie) {
    cookie = await openApplicationSession(target, controller.signal);
    if (cookie) forwardedHeaders.cookie = cookie;
  }

  function send(mayRenew: boolean) {
    if (controller.signal.aborted) return;
    if (!stillCurrent()) return fail(401);
    const upstream = request(target.origin + target.upstream + target.search, {
      method: req.method,
      headers: forwardedHeaders,
      signal: controller.signal,
    });
    // A paused recording leaves the application waiting for this reader, which
    // is not a silent application. Such a pause is still limited to ten minutes.
    let pauses = 0;
    upstream.setTimeout(65000);
    upstream.on('timeout', () => {
      if (res.headersSent && res.writableNeedDrain && ++pauses < 10) upstream.setTimeout(65000);
      else upstream.destroy(new Error('Upstream timed out'));
    });
    upstream.on('error', () => {
      if (!controller.signal.aborted) fail(502);
    });
    upstream.on('response', async response => {
      try {
        if (response.statusCode === 401 && mayRenew) {
          cookie = await openApplicationSession(target, controller.signal);
          if (cookie) {
            response.resume();
            forwardedHeaders.cookie = cookie;
            return send(false);
          }
        }
        const headers = responseHeaders(response.headers, target, settings);
        if (cookie && !headers['set-cookie'] && response.statusCode !== 401)
          headers['set-cookie'] = scopedCookie(cookie, target);
        // Appended, because the same reply may already carry the renewed cookie of the gateway itself.
        if (headers['set-cookie']) res.appendHeader('Set-Cookie', headers['set-cookie']);
        delete headers['set-cookie'];
        const html = /^text\/html\b/i.test(headers['content-type'] || '');
        const query = new URLSearchParams(target.search);
        const compact =
          html &&
          req.headers['sec-fetch-dest'] === 'iframe' &&
          req.headers['sec-fetch-site'] === 'same-origin' &&
          query.getAll('homeShortcut').length === 1 &&
          /^[A-Za-z0-9_:-]{1,96}$/.test(query.get('homeShortcut') || '') &&
          query.getAll('shortcutParent').length === 1 &&
          query.get('shortcutParent') === settings.origin;
        if (html && (settings.cloudOrigin || compact)) {
          delete headers['x-frame-options'];
          if (headers['content-security-policy'])
            headers['content-security-policy'] = cloudFramePolicy(
              headers['content-security-policy'],
              settings.cloudOrigin,
              compact,
            );
          else if (compact && !settings.cloudOrigin)
            res.setHeader(
              'Content-Security-Policy',
              cloudFramePolicy(String(res.getHeader('Content-Security-Policy')), undefined, true),
            );
          res.removeHeader('X-Frame-Options');
          // If upstream has no CSP, retain the gateway's already-set policy.
        }
        delete headers['content-length'];
        if (!html && response.headers['content-length']) headers['content-length'] = response.headers['content-length'];
        if (html && req.method !== 'HEAD') {
          let body = withoutManifest(await readText(response, 384 * 1024));
          // Mounted controls receive a non-secret role hint. The server-side
          // allowlist remains the security boundary for every request.
          body = body.replace(
            '</head>',
            '<meta name="homehub-gateway-role" content="' +
              (session.account.role === 'control' ? 'control' : 'view') +
              '">' +
              // The name of this browser in the list of signed-in devices.
              (target.id === 'hub'
                ? '<meta name="homehub-gateway-device" content="' + sessionDevice(session.id) + '">'
                : '') +
              '</head>',
          );
          res.writeHead(response.statusCode ?? 502, headers).end(body);
        } else {
          res.writeHead(response.statusCode ?? 502, headers);
          // Archive sessions can acknowledge control ownership before sending
          // any body bytes. Send that acknowledgement without waiting for media.
          res.flushHeaders();
          await pipeline(response, res);
        }
      } catch {
        if (!controller.signal.aborted) fail(502);
      }
    });
    if (read) upstream.end();
    else {
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    }
  }
  send(renew && !cookie && Boolean(forwardedHeaders.cookie));
}

export function forwardSocket(
  req: import('node:http').IncomingMessage,
  socket: import('node:stream').Duplex,
  head: Buffer,
  target: Target,
  fail: Fail,
) {
  return relayWebSocket(
    req,
    socket,
    head,
    target.origin + target.upstream + target.search,
    upstreamHeaders(req, target),
    fail,
  );
}
