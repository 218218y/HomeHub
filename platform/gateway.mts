import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import type { ServerOptions } from 'node:https';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Account, GatewayTarget, LanApp } from './gateway-policy.mts';
import { gatewayTls, sessionCookie, sessionAge } from './gateway-access.mts';
import { gatewayBinding, gatewayPath } from './gateway-network.mts';
import type { GatewayScope } from './gateway-network.mts';
import {
  appPolicy,
  canonicalAppPage,
  managementPage,
  managementPolicy,
  homeRulesPolicy,
  mayManage,
  refusalReason,
} from './gateway-policy.mts';
import { browserPreferences } from './gateway-preferences.mts';
import { portalPage, style, script } from './gateway-page.mts';
import { gatewayDashboardApi } from './web-ui-release.mts';
import { cloudFramePolicy } from './cloud-origin.mts';
import { forwardHttp, forwardSocket } from './gateway-proxy.mts';
import type { Activity } from './activity-log.mts';
import { newRequestId, routeName, statusLevel } from './request-log.mts';

interface Settings {
  /** The listener name; a configuration without one is the single legacy listener, "local". */
  id?: string | undefined;
  address: string;
  hostname: string;
  port: number;
  origin: string;
  homeOrigin: string;
  cloudOrigin?: string | undefined;
  tlsSource?: string | undefined;
  scope?: GatewayScope | undefined;
  interfaceName?: string | undefined;
  subnets?: readonly string[] | undefined;
  accepts(peer: string | undefined): boolean;
}
type Session = { id: string; epoch: number; account: Account & { apps: readonly LanApp[] } };
interface Access {
  current(req: IncomingMessage, binding: string): Session | null;
  login(
    name: string | undefined,
    key: string | undefined,
    peer: string | undefined,
    binding: string,
    remember: boolean,
    replace?: string,
    userAgent?: string,
  ): Promise<string | null>;
  renew(req: IncomingMessage, id: string): string | null;
  end(id: string | undefined): Promise<void>;
  track(session: Session, stream: ServerResponse | Duplex, close: () => void): boolean;
}
interface Resources {
  target(id: GatewayTarget): string | null | Promise<string | null>;
  status(ids: readonly LanApp[]): unknown;
  /** Whether the other devices of the home connect to this computer over Tailscale. */
  homeComputer?(): boolean;
  /** The Windows account that runs HomeHub on this computer. */
  windowsUser?: string;
  webUi?: {
    selection(): Promise<string | undefined>;
    asset(id: string, name: string): Promise<Buffer | undefined>;
  };
  activity?: (activity: Activity) => void;
}

const portalPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; media-src 'self' blob:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const errors = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  413: 'Payload Too Large',
  429: 'Too Many Requests',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};
const assets = new Map<string, [string, string]>([
  ['/portal.css', ['text/css', style]],
  ['/browser-preferences.js', ['text/javascript', browserPreferences]],
  ['/portal.js', ['text/javascript', script]],
]);
const dashboardAssets = new Map<string, [string, string, string?]>([
  ['/assets/gateway-home.js', ['gateway-home.js', 'text/javascript']],
  ['/assets/base.css', ['gateway-base.css', 'text/css', '../shared/ui/base.css']],
  ['/assets/style.css', ['gateway-style.css', 'text/css', '../hub/frontend/style.css']],
  ['/assets/icons.svg', ['gateway-icons.svg', 'image/svg+xml', '../shared/ui/icons.svg']],
  ['/assets/presentation.css', ['gateway-presentation.css', 'text/css', '../shared/ui/presentation.css']],
]);
const versionedAssets = new Map([...dashboardAssets.values()].map(([name, type]) => [name, type]));
const safe = (method: IncomingMessage['method']) => method === 'GET' || method === 'HEAD';

type FailureCode = keyof typeof errors;
function send(
  res: ServerResponse,
  code: number,
  type = 'application/json',
  body = JSON.stringify({ error: errors[code as FailureCode] }),
  extra: OutgoingHttpHeaders = {},
) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', ...extra }).end(body);
}

// The cloud site asks each listener, before framing it, whether it answers here. Nothing is
// disclosed but the path the listener serves; the site already knows its own configuration.
// Only the configured site may read the answer (CORS, never credentials), and only from a
// permitted peer; everything else receives the same 403 as any other refused request.
const probePath = '/homehub-probe';
/** The home computer offers its screen to other devices, not to itself, and names the account to open it with. */
function remoteScreen(account: Session['account'], settings: Settings, resources: Resources) {
  const home = resources.homeComputer?.();
  const remoteDesktop = mayManage(account) && !(settings.scope === 'this-pc' && home);
  return { remoteDesktop, ...(remoteDesktop && home && { remoteUser: resources.windowsUser }) };
}

function probe(req: IncomingMessage, res: ServerResponse, settings: Settings) {
  const preflight = req.method === 'OPTIONS';
  if (
    (req.method !== 'GET' && !preflight) ||
    !settings.cloudOrigin ||
    req.headers.origin !== settings.cloudOrigin ||
    !settings.accepts(req.socket.remoteAddress) ||
    req.headers.host?.toLowerCase() !== new URL(settings.origin).host ||
    Number(req.headers['content-length'] || 0) !== 0 ||
    req.headers['transfer-encoding'] ||
    (preflight &&
      (req.headers['access-control-request-method'] !== 'GET' || req.headers['access-control-request-headers']))
  )
    return false;
  const cors = { 'Access-Control-Allow-Origin': settings.cloudOrigin, Vary: 'Origin' };
  if (preflight) {
    // Browsers that still send a Private Network Access preflight require the explicit opt-in.
    res
      .writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Max-Age': '600',
        ...(req.headers['access-control-request-private-network'] === 'true' && {
          'Access-Control-Allow-Private-Network': 'true',
        }),
      })
      .end();
  } else send(res, 200, 'application/json', JSON.stringify({ homehub: 1, path: gatewayPath(settings.scope) }), cors);
  return true;
}

function route(req: IncomingMessage, settings: Settings, requireOrigin = false) {
  // Only the initial, read-only frame or direct navigation may cross from the configured cloud site.
  // API requests, mutations and WebSockets still require the original same-origin checks.
  const cloudEntry =
    !requireOrigin &&
    req.method === 'GET' &&
    req.url === '/' &&
    settings.cloudOrigin &&
    req.headers['sec-fetch-site'] === 'same-site' &&
    req.headers['sec-fetch-mode'] === 'navigate' &&
    ['iframe', 'document'].includes(String(req.headers['sec-fetch-dest'] ?? '')) &&
    req.headers.referer === settings.cloudOrigin + '/' &&
    !req.headers.origin;
  if (
    !settings.accepts(req.socket.remoteAddress) ||
    req.headers.host?.toLowerCase() !== new URL(settings.origin).host ||
    (req.headers.origin && req.headers.origin !== settings.origin) ||
    ((requireOrigin || !safe(req.method)) && req.headers.origin !== settings.origin) ||
    (!cloudEntry && ['cross-site', 'same-site'].includes(String(req.headers['sec-fetch-site'] ?? '')))
  )
    return null;
  const request = req.url;
  const raw = request?.split('?', 1)[0];
  if (!request || !raw || !/^\/(?!\/)/.test(raw) || raw.length > 1024 || request.length > 4096) return null;
  const url = new URL(request, settings.origin);
  if (url.origin !== settings.origin || url.pathname !== raw || request.includes('#')) return null;
  for (const part of raw.split('/')) {
    const decoded = decodeURIComponent(part);
    if (decoded === '.' || decoded === '..' || /[/\\%?#\x00-\x20\x7f]/.test(decoded)) return null;
  }
  return url;
}

async function loginBody(req: IncomingMessage) {
  const size = Number(req.headers['content-length']);
  if (
    !Number.isInteger(size) ||
    size < 2 ||
    size > 512 ||
    req.headers['transfer-encoding'] ||
    req.headers['content-type'] !== 'application/json'
  )
    throw new Error('Invalid login request');
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (
    input === null ||
    typeof input !== 'object' ||
    !('name' in input) ||
    typeof input.name !== 'string' ||
    input.name.length > 32 ||
    !('key' in input) ||
    typeof input.key !== 'string' ||
    input.key.length !== 43 ||
    ('remember' in input && typeof input.remember !== 'boolean')
  ) {
    throw new Error('Invalid login request');
  }
  return { name: input.name, key: input.key, remember: 'remember' in input && input.remember === true };
}

/** How long a request without a file may take to arrive. */
const arrivalTimeout = 15000;

export async function listenGateway(
  settings: Settings,
  directory: string,
  access: Access,
  resources: Resources,
  tls?: ServerOptions,
) {
  tls ??= (await gatewayTls(directory, settings.hostname, settings.tlsSource)).options;
  const favicon = await readFile(new URL('./favicon.svg', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readFile(new URL('../shared/ui/favicon.svg', import.meta.url), 'utf8');
  });
  const installAssets = new Map<string, { type: string; body: Buffer }>();
  for (const [name, type] of [
    ['homehub.webmanifest', 'application/manifest+json'],
    ['homehub-192.png', 'image/png'],
    ['homehub-512.png', 'image/png'],
    ['heebo-hebrew.woff2', 'font/woff2'],
    ['heebo-latin.woff2', 'font/woff2'],
  ] as const) {
    const body = await readFile(new URL('./' + name, import.meta.url)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return readFile(new URL('../shared/ui/' + name, import.meta.url));
    });
    installAssets.set('/' + name, { type, body });
  }
  const presentation = await readFile(new URL('./presentation.js', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readFile(new URL('../shared/ui/presentation.js', import.meta.url), 'utf8');
  });
  const reader = await readFile(new URL('./bounded-json.js', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readFile(new URL('../shared/ui/bounded-json.js', import.meta.url), 'utf8');
  });
  const portalSession = await readFile(new URL('./portal-session.mjs', import.meta.url), 'utf8');
  const pageModules = new Map([
    ['/portal-json.js', reader],
    ['/portal-session.js', portalSession],
    ['/remote-desktop.js', await readFile(new URL('./remote-desktop.mjs', import.meta.url), 'utf8')],
    ['/portal-presentation.js', presentation],
  ]);
  const binding = () => gatewayBinding(settings);
  // An asynchronous health/target lookup must never outlive its authorization.
  const stillCurrent = (req: IncomingMessage, session: Session) => {
    const current = access.current(req, binding());
    return current?.id === session.id && current.epoch === session.epoch;
  };
  const attempts = new Map<string | undefined, { count: number; until: number }>();
  /** The cookie of a new session, or why there is none. */
  async function signIn(req: IncomingMessage, replaced: string | undefined): Promise<string | 401 | 429 | 503> {
    const peer = req.socket.remoteAddress;
    const now = Date.now();
    for (const [address, value] of attempts) if (value.until <= now) attempts.delete(address);
    const entry = attempts.get(peer) || { count: 0, until: now + 60000 };
    if (entry.count >= 10 || (!attempts.has(peer) && attempts.size >= 512)) return 429;
    entry.count++;
    attempts.set(peer, entry);
    const credentials = await loginBody(req).catch(() => undefined);
    const remember = credentials?.remember === true;
    const token = await access
      .login(credentials?.name, credentials?.key, peer, binding(), remember, replaced, req.headers['user-agent'])
      .catch(() => undefined);
    if (token === undefined) return 503;
    return token ? sessionCookie(token, sessionAge(remember)) : 401;
  }
  const server = createServer(
    {
      ...tls,
      // Of a whole upload. Any other request has arrivalTimeout, below.
      requestTimeout: 120000,
      headersTimeout: 10000,
      handshakeTimeout: 10000,
      maxHeaderSize: 8192,
      keepAliveTimeout: 5000,
    },
    async (req, res) => {
      let upload = false;
      setTimeout(() => {
        if (!req.complete && !upload) req.destroy();
      }, arrivalTimeout).unref();
      // Until a request is handed to an application, every refusal here also says
      // that nothing was sent to one. After that, only the application may say it.
      let forwarding = false;
      const refusal = () => (forwarding ? {} : { 'X-HomeHub-Dispatch': 'none' });
      const fail = (code: FailureCode) => send(res, code, undefined, undefined, refusal());
      // The ID is always issued here: a remote page cannot choose what the applications will log.
      const request = safe(req.method) || req.method === 'OPTIONS' ? undefined : newRequestId();
      if (request) {
        const started = performance.now();
        res.setHeader('X-HomeHub-Request', request);
        res.once('close', () =>
          resources.activity?.({
            request,
            action: req.method + ' ' + routeName(req.url ?? ''),
            ms: Math.round(performance.now() - started),
            ...(res.writableFinished
              ? { level: statusLevel(res.statusCode), code: 'http' + res.statusCode }
              : { level: 'warn', code: 'aborted' }),
          }),
        );
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', cloudFramePolicy(portalPolicy, settings.cloudOrigin));
      if (!settings.cloudOrigin) res.setHeader('X-Frame-Options', 'DENY');
      try {
        if (req.url === probePath) return probe(req, res, settings) ? undefined : fail(403);
        const url = route(req, settings);
        if (!url) return fail(403);
        if (safe(req.method) && url.pathname === '/') {
          const id = await resources.webUi?.selection().catch(() => undefined);
          return send(
            res,
            200,
            'text/html',
            req.method === 'HEAD' ? '' : portalPage(settings.cloudOrigin, id, settings.scope),
          );
        }
        const asset = assets.get(url.pathname);
        if (safe(req.method) && asset) return send(res, 200, asset[0], req.method === 'HEAD' ? '' : asset[1]);
        const module = pageModules.get(url.pathname);
        if (safe(req.method) && module !== undefined)
          return send(res, 200, 'text/javascript', req.method === 'HEAD' ? '' : module);
        if (safe(req.method) && url.pathname === '/favicon.svg')
          return send(res, 200, 'image/svg+xml', req.method === 'HEAD' ? '' : favicon);
        // The typeface lies beside the style sheet that names it, whichever release that came from.
        const installAsset = installAssets.get(
          url.pathname.replace(/^\/(?:assets|ui\/[a-f0-9]{64})(?=\/heebo-[a-z]+\.woff2$)/, ''),
        );
        if (safe(req.method) && installAsset) {
          res.writeHead(200, {
            'Content-Type': installAsset.type,
            'Content-Length': installAsset.body.length,
            ...(installAsset.type.startsWith('font/') && { 'Cache-Control': 'max-age=604800' }),
          });
          return res.end(req.method === 'HEAD' ? undefined : installAsset.body);
        }
        const session = access.current(req, binding());
        const renewed = session && access.renew(req, session.id);
        if (renewed) res.setHeader('Set-Cookie', renewed);
        if (url.pathname.startsWith('/ui/')) {
          const match = /^\/ui\/([a-f0-9]{64})\/([a-z.-]+)$/.exec(url.pathname);
          const name = match?.[2];
          const type = name && versionedAssets.get(name);
          if (!safe(req.method) || url.search || !match?.[1] || !name || !type || !resources.webUi) return fail(404);
          if (name === 'gateway-home.js' && !session) return fail(401);
          const body = await resources.webUi.asset(match[1], name).catch(() => undefined);
          if (name === 'gateway-home.js' && session && !stillCurrent(req, session)) return fail(401);
          if (!body) return fail(404);
          res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Content-Length': body.length });
          return res.end(req.method === 'HEAD' ? undefined : body);
        }
        const dashboard = dashboardAssets.get(url.pathname);
        if (safe(req.method) && dashboard) {
          const [name, type, source] = dashboard;
          if (name === 'gateway-home.js' && !session) return fail(401);
          const body = await readFile(new URL('./' + name, import.meta.url))
            .catch(async error => {
              if (error.code !== 'ENOENT' || !source) throw error;
              if (name === 'gateway-style.css') {
                const styles = await Promise.all([
                  readFile(new URL('../shared/ui/camera-archive.css', import.meta.url), 'utf8'),
                  readFile(new URL(source, import.meta.url), 'utf8'),
                ]);
                return Buffer.from(styles.join('\n'));
              }
              return readFile(new URL(source, import.meta.url));
            })
            .catch(() => null);
          if (!body) return fail(503);
          res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Content-Length': body.length });
          return res.end(req.method === 'HEAD' ? undefined : body);
        }
        if (req.method === 'POST' && url.pathname === '/session' && req.headers['x-homehub-lan'] === 'portal') {
          const cookie = await signIn(req, session?.id);
          return typeof cookie === 'number'
            ? fail(cookie)
            : send(res, 200, 'application/json', '{"ok":true}', { 'Set-Cookie': cookie });
        }
        // After a sign-out this address, unlike an application, is what the browser reloads: show the login.
        if (!session && safe(req.method) && url.pathname === managementPage)
          return send(res, 302, 'text/plain', '', { Location: '/' });
        if (!session) return fail(401);
        if (req.method === 'POST' && url.pathname === '/logout' && req.headers['x-homehub-lan'] === 'portal') {
          try {
            await access.end(session.id);
          } catch {
            return fail(503);
          }
          return send(res, 200, 'application/json', '{"ok":true}', { 'Set-Cookie': sessionCookie('', 0) });
        }
        if (safe(req.method) && url.pathname === '/api/v1/status') {
          const apps = await resources.status(session.account.apps);
          if (!stillCurrent(req, session)) return fail(401);
          const body = JSON.stringify({
            apiVersion: gatewayDashboardApi,
            role: session.account.role,
            manage: mayManage(session.account),
            ...remoteScreen(session.account, settings, resources),
            apps,
          });
          return send(res, 200, 'application/json', req.method === 'HEAD' ? '' : body);
        }
        const canonical = safe(req.method) ? canonicalAppPage(url.pathname, session.account) : null;
        if (canonical) return send(res, 302, 'text/plain', '', { Location: canonical + url.search });
        const match =
          appPolicy(url.pathname, req.method, session.account) ??
          managementPolicy(url.pathname, req.method, session.account) ??
          homeRulesPolicy(url.pathname, req.method, session.account);
        if (!match) {
          const reason = refusalReason(url.pathname, req.method, session.account);
          return reason
            ? send(res, 403, 'application/json', JSON.stringify({ error: errors[403], reason }), refusal())
            : fail(403);
        }
        const length = Number(req.headers['content-length'] || 0);
        upload = match.spec.upload?.path.test(match.upstream) === true;
        if (
          req.headers['transfer-encoding'] ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > ((upload && match.spec.upload?.limit) || 512 * 1024) ||
          (safe(req.method) && length)
        )
          return fail(413);
        // Reserve the request before any asynchronous target lookup. Revocation
        // and listener shutdown must own pending work as well as active streams.
        if (!access.track(session, res, () => res.destroy())) return fail(429);
        const origin = await resources.target(match.id);
        if (res.destroyed) return;
        if (!stillCurrent(req, session)) return fail(401);
        if (!origin) return fail(503);
        forwarding = true;
        await forwardHttp(
          req,
          res,
          { ...match, origin, search: url.search, ...(request && { request }) },
          settings,
          session,
          fail,
          () => stillCurrent(req, session),
        );
      } catch {
        fail(400);
      }
    },
  );
  server.maxConnections = 320;
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const fail = (code: FailureCode) => {
      if (!socket.destroyed)
        socket.end('HTTP/1.1 ' + code + ' ' + errors[code] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    };
    try {
      const url = route(req, settings, true);
      if (!url) return fail(403);
      const session = access.current(req, binding());
      if (!session) return fail(401);
      const match = appPolicy(url.pathname, req.method, session.account, true);
      if (!match) return fail(403);
      // Node's HTTP closeAllConnections does not close upgraded sockets.
      // Register ownership immediately, even before the upstream is known.
      if (!access.track(session, socket, () => socket.destroy())) return fail(429);
      const origin = await resources.target(match.id);
      if (socket.destroyed) return;
      if (!stillCurrent(req, session)) return fail(401);
      if (!origin) return fail(503);
      forwardSocket(req, socket, head, { ...match, origin, search: url.search }, fail);
    } catch {
      fail(400);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(settings.port, settings.address, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return server;
}
