import { cloudFramePolicy } from './cloud-origin.mjs';
import { request } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { cookieValue } from './gateway-access.mjs';
import { lanPath } from './gateway-policy.mts';
import { relayWebSocket } from './upstream-websocket.mjs';

const inbound = ['accept', 'content-type', 'content-length', 'range', 'if-range'];
const outbound = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition',
  'retry-after', 'x-camera-download', 'x-camera-start-offset', 'x-camera-video-type',
  'x-camera-media-speed', 'x-camera-rate-mode', 'x-camera-run-end', 'server-timing', 'content-security-policy', 'x-frame-options'];
const sessionValue = /^[A-Za-z0-9_-]{1,128}$/;

function upstreamHeaders(req, target) {
  const headers = { host: new URL(target.origin).host, 'sec-fetch-site': 'same-origin' };
  if (req.headers.origin || req.headers.upgrade) headers.origin = target.origin;
  for (const name of [...inbound, ...target.spec.headers]) {
    if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
  }
  if (target.spec.cookie) {
    const value = cookieValue(req.headers, '__Secure-hh-' + target.spec.cookie);
    if (value && sessionValue.test(value)) headers.cookie = target.spec.cookie + '=' + value;
  }
  return headers;
}

function responseHeaders(source, target, settings) {
  const headers = {};
  for (const name of outbound) if (typeof source[name] === 'string') headers[name] = source[name];
  if (source.location) {
    const destination = new URL(source.location, target.origin);
    if (destination.origin === settings.homeOrigin) headers.location = '/';
    else if (destination.origin === target.origin && destination.pathname.startsWith('/')) {
      headers.location = lanPath(target.id) + destination.pathname + destination.search + destination.hash;
    } else throw new Error('Unexpected upstream redirect');
  }
  for (const item of source['set-cookie'] || []) {
    const equal = item.indexOf('=');
    const name = item.slice(0, equal);
    const value = item.slice(equal + 1).split(';')[0];
    if (name === target.spec.cookie && sessionValue.test(value)) {
      headers['set-cookie'] = '__Secure-hh-' + name + '=' + value +
        '; Path=' + lanPath(target.id) + '/; Secure; HttpOnly; SameSite=Strict';
    }
  }
  if (headers['content-security-policy']) {
    headers['content-security-policy'] = headers['content-security-policy'].split(';').map(directive => {
      const pieces = directive.trim().split(/\s+/).map(value =>
        value === settings.homeOrigin ? "'self'" : value === target.origin.replace(/^http:/, 'ws:') ?
          settings.origin.replace(/^https:/, 'wss:') : value);
      return pieces.join(' ');
    }).join('; ');
  }
  return headers;
}

export function mountedHtml(html, id, homeOrigin) {
  // The containing HomeHub portal owns the install manifest. A nested app's
  // manifest fetch omits session cookies by default and its start_url is local.
  const page = html.replace(/<link\b[^>]*\srel\s*=\s*(["'])manifest\1[^>]*>/gi, '');
  // Marked shells resolve their assets from either canonical entry.
  // Older independently installed packages still need the legacy transform.
  if (page.includes('<meta name="homehub-asset-paths" content="relative-v1">')) return page;
  return page.replace(/\b(href|src)=(["'])([^"']*)\2/gi, (original, attribute, quote, value) => {
    if (attribute.toLowerCase() === 'href' && (value === '/home' || value === homeOrigin + '/' || value === 'http://127.0.0.1:38732/')) {
      return attribute + '=' + quote + '/' + quote;
    }
    if (value === '/' || !/^\/(?!\/)/.test(value)) return original;
    return attribute + '=' + quote + lanPath(id) + value + quote;
  });
}

// Vite-generated styles can retain root-relative asset URLs. Resolve those
// against the application's mount, never grant an unscoped root asset route.
export function mountedCss(css, id) {
  return css.replace(/(\burl\(\s*)(["']?)(\/assets\/[A-Za-z0-9_.-]+(?:[?#][A-Za-z0-9_.%=&-]+)?)(\2\s*\))/gi,
    (_match, opening, quote, path, closing) => opening + quote + lanPath(id) + path + closing);
}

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
export function forwardHttp(req, res, target, settings, session, fail) {
  const upstream = request(target.origin + target.upstream + target.search, {
    method: req.method, headers: upstreamHeaders(req, target),
  });
  res.once('close', () => upstream.destroy());
  upstream.setTimeout(65000, () => upstream.destroy(new Error('Upstream timed out')));
  upstream.on('error', () => fail(502));
  upstream.on('response', async response => {
    try {
      const headers = responseHeaders(response.headers, target, settings);
      const html = /^text\/html\b/i.test(headers['content-type'] || '');
      const query = new URLSearchParams(target.search);
      const compact = html && req.headers['sec-fetch-dest'] === 'iframe' && req.headers['sec-fetch-site'] === 'same-origin' &&
        query.getAll('homeShortcut').length === 1 && /^[A-Za-z0-9_:-]{1,96}$/.test(query.get('homeShortcut') || '') &&
        query.getAll('shortcutParent').length === 1 && query.get('shortcutParent') === settings.origin;
      if (html && (settings.cloudOrigin || compact)) {
        delete headers['x-frame-options'];
        if (headers['content-security-policy']) headers['content-security-policy'] =
          cloudFramePolicy(headers['content-security-policy'], settings.cloudOrigin, compact);
        else if (compact && !settings.cloudOrigin) res.setHeader('Content-Security-Policy', cloudFramePolicy(String(res.getHeader('Content-Security-Policy')), undefined, true));
        res.removeHeader('X-Frame-Options');
        // If upstream has no CSP, retain the gateway's already-set policy.
      }
      const css = response.statusCode === 200 && /^text\/css\b/i.test(headers['content-type'] || '') &&
        /^\/assets\/[A-Za-z0-9_.-]+\.css$/.test(target.upstream);
      delete headers['content-length'];
      if (!html && !css && response.headers['content-length']) headers['content-length'] = response.headers['content-length'];
      if (html && req.method !== 'HEAD') {
        let body = mountedHtml(await readText(response, 384 * 1024), target.id, settings.homeOrigin);
        // Mounted controls receive a non-secret role hint. The server-side
        // allowlist remains the security boundary for every request.
        if (target.id === 'aircare' || target.id === 'camera') body = body.replace('</head>', '<meta name="homehub-gateway-role" content="' +
          (session.account.role === 'control' ? 'control' : 'view') + '"></head>');
        res.writeHead(response.statusCode, headers).end(body);
      } else if (css && req.method !== 'HEAD') {
        const body = mountedCss(await readText(response, 2 * 1024 * 1024), target.id);
        res.writeHead(response.statusCode, headers).end(body);
      } else {
        res.writeHead(response.statusCode, headers);
        // Archive sessions can acknowledge control ownership before sending
        // any body bytes. Send that acknowledgement without waiting for media.
        res.flushHeaders();
        await pipeline(response, res);
      }
    } catch { fail(502); }
  });
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

export function forwardSocket(req, socket, head, target, fail) {
  return relayWebSocket(req, socket, head, target.origin + target.upstream + target.search, upstreamHeaders(req, target), fail);
}
