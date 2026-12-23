// @ts-check
import { cloudFramePolicy } from './cloud-origin.mjs';
import { request } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { cookieValue } from './gateway-access.mjs';
import { lanPath } from './gateway-policy.mts';
import { requestHeader } from './request-log.mjs';
import { relayWebSocket } from './upstream-websocket.mjs';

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

/**
 * @typedef {import('./gateway-policy.mts').LanApp} LanApp
 * @typedef {NonNullable<ReturnType<typeof import('./gateway-policy.mts').appPolicy>> & { origin: string, search: string, request?: string }} Target
 * @typedef {{ origin: string, homeOrigin: string, cloudOrigin?: string | undefined }} ProxySettings
 * @typedef {(status: 400 | 502) => void} Fail
 */

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {Target} target
 */
function upstreamHeaders(req, target) {
  /** @type {Record<string, string>} */
  const headers = { host: new URL(target.origin).host, 'sec-fetch-site': 'same-origin' };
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

/** @param {import('node:http').IncomingHttpHeaders} source @param {string | undefined} name */
function applicationCookie(source, name) {
  for (const item of source['set-cookie'] || []) {
    const equal = item.indexOf('=');
    const value = item.slice(equal + 1).split(';')[0] ?? '';
    if (equal > 0 && item.slice(0, equal) === name && sessionValue.test(value)) return name + '=' + value;
  }
}

/** @param {string} cookie @param {Target} target */
function scopedCookie(cookie, target) {
  return '__Secure-hh-' + cookie + '; Path=' + lanPath(target.id) + '/; Secure; HttpOnly; SameSite=Strict';
}

/** @param {Target} target @param {AbortSignal} signal */
function openApplicationSession(target, signal) {
  return new Promise(
    /** @param {(value: string | undefined) => void} resolve */ resolve => {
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
    },
  );
}

/**
 * @param {import('node:http').IncomingHttpHeaders} source
 * @param {Target} target
 * @param {ProxySettings} settings
 */
function responseHeaders(source, target, settings) {
  /** @type {Record<string, string>} */
  const headers = {};
  for (const name of outbound) {
    const value = source[name];
    if (typeof value === 'string') headers[name] = value;
  }
  // An application's statement that it refused a request before acting on it.
  if (source['x-homehub-dispatch'] === 'none') headers['x-homehub-dispatch'] = 'none';
  if (source.location) {
    const destination = new URL(source.location, target.origin);
    if (destination.origin === settings.homeOrigin) headers.location = '/';
    else if (destination.origin === target.origin && destination.pathname.startsWith('/')) {
      headers.location = lanPath(target.id) + destination.pathname + destination.search + destination.hash;
    } else throw new Error('Unexpected upstream redirect');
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

/**
 * @param {string} html
 * @param {LanApp} id
 * @param {string} homeOrigin
 */
export function mountedHtml(html, id, homeOrigin) {
  // The containing HomeHub portal owns the install manifest. A nested app's
  // manifest fetch omits session cookies by default and its start_url is local.
  const page = html.replace(/<link\b[^>]*\srel\s*=\s*(["'])manifest\1[^>]*>/gi, '');
  // Marked shells resolve their assets from either canonical entry.
  // Older independently installed packages still need the legacy transform.
  if (page.includes('<meta name="homehub-asset-paths" content="relative-v1">')) return page;
  return page.replace(
    /\b(href|src)=(["'])([^"']*)\2/gi,
    (
      /** @type {string} */ original,
      /** @type {string} */ attribute,
      /** @type {string} */ quote,
      /** @type {string} */ value,
    ) => {
      if (
        attribute.toLowerCase() === 'href' &&
        (value === '/home' || value === homeOrigin + '/' || value === 'http://127.0.0.1:38732/')
      ) {
        return attribute + '=' + quote + '/' + quote;
      }
      if (value === '/' || !/^\/(?!\/)/.test(value)) return original;
      return attribute + '=' + quote + lanPath(id) + value + quote;
    },
  );
}

// Vite-generated styles can retain root-relative asset URLs. Resolve those
// against the application's mount, never grant an unscoped root asset route.
/**
 * @param {string} css
 * @param {LanApp} id
 */
export function mountedCss(css, id) {
  return css.replace(
    /(\burl\(\s*)(["']?)(\/assets\/[A-Za-z0-9_.-]+(?:[?#][A-Za-z0-9_.%=&-]+)?)(\2\s*\))/gi,
    (
      /** @type {string} */ _match,
      /** @type {string} */ opening,
      /** @type {string} */ quote,
      /** @type {string} */ path,
      /** @type {string} */ closing,
    ) => opening + quote + lanPath(id) + path + closing,
  );
}

/**
 * @param {import('node:http').IncomingMessage} response
 * @param {number} limit
 */
async function readText(response, limit) {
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
/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {Target} target
 * @param {ProxySettings} settings
 * @param {{ account: { role: string } }} session
 * @param {(status: 401 | 502) => void} fail
 * @param {() => boolean} stillCurrent
 */
export async function forwardHttp(req, res, target, settings, session, fail, stillCurrent) {
  const forwardedHeaders = upstreamHeaders(req, target);
  const read = req.method === 'GET' || req.method === 'HEAD';
  const renew = read && (target.id === 'climate' || target.id === 'lighting') && target.upstream.startsWith('/api/');
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  /** @type {string | undefined} */
  let cookie;
  if (renew && !forwardedHeaders.cookie) {
    cookie = await openApplicationSession(target, controller.signal);
    if (cookie) forwardedHeaders.cookie = cookie;
  }

  /** @param {boolean} mayRenew */
  function send(mayRenew) {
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
        const css =
          response.statusCode === 200 &&
          /^text\/css\b/i.test(headers['content-type'] || '') &&
          /^\/assets\/[A-Za-z0-9_.-]+\.css$/.test(target.upstream);
        delete headers['content-length'];
        if (!html && !css && response.headers['content-length'])
          headers['content-length'] = response.headers['content-length'];
        if (html && req.method !== 'HEAD') {
          let body = mountedHtml(await readText(response, 384 * 1024), target.id, settings.homeOrigin);
          // Mounted controls receive a non-secret role hint. The server-side
          // allowlist remains the security boundary for every request.
          body = body.replace(
            '</head>',
            '<meta name="homehub-gateway-role" content="' +
              (session.account.role === 'control' ? 'control' : 'view') +
              '"></head>',
          );
          res.writeHead(response.statusCode ?? 502, headers).end(body);
        } else if (css && req.method !== 'HEAD') {
          const body = mountedCss(await readText(response, 2 * 1024 * 1024), target.id);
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

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {Target} target
 * @param {Fail} fail
 */
export function forwardSocket(req, socket, head, target, fail) {
  return relayWebSocket(
    req,
    socket,
    head,
    target.origin + target.upstream + target.search,
    upstreamHeaders(req, target),
    fail,
  );
}
