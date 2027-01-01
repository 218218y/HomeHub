import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { rpc } from './rpc.mts';
import { cameraShortcutStreams, handleShortcut } from './shortcut-http.mts';
import { rulesDoor } from './rules-http.mts';
import { managedShutdown, preflight } from './managed-http.mts';
import { logActivity, observeRequest } from './request-log.mts';

const port = Number(process.env.HOMEHUB_PORT || 38732);
const origin = 'http://127.0.0.1:' + port;
const registry = JSON.parse(
  await readFile(new URL('./apps.json', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readFile(new URL('../config/apps.json', import.meta.url), 'utf8');
  }),
);
const cameraOrigin = 'http://127.0.0.1:' + Number(process.env.HOMEHUB_CAMERA_PORT || registry.ports.camera);
const routes: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'],
  '/manage/': ['manage.html', 'text/html'],
  '/assets/style.css': ['style.css', 'text/css'],
  '/assets/camera-archive.css': ['camera-archive.css', 'text/css'],
  '/assets/base.css': ['base.css', 'text/css'],
  '/assets/presentation.css': ['presentation.css', 'text/css'],
  '/assets/heebo-hebrew.woff2': ['heebo-hebrew.woff2', 'font/woff2'],
  '/assets/heebo-latin.woff2': ['heebo-latin.woff2', 'font/woff2'],
  '/assets/presentation.js': ['presentation.js', 'text/javascript'],
  '/assets/manage.css': ['manage.css', 'text/css'],
  '/assets/floating-notice.css': ['floating-notice.css', 'text/css'],
  '/assets/icons.svg': ['icons.svg', 'image/svg+xml'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/homehub.webmanifest': ['homehub.webmanifest', 'application/manifest+json'],
  '/homehub-192.png': ['homehub-192.png', 'image/png'],
  '/homehub-512.png': ['homehub-512.png', 'image/png'],
  '/assets/theme.js': ['theme.js', 'text/javascript'],
  '/assets/home.js': ['home.js', 'text/javascript'],
  '/assets/manage.js': ['manage.js', 'text/javascript'],
  '/assets/talk-capture.js': ['talk-capture.js', 'text/javascript'],
};
const appPorts = { ...registry.ports, ...JSON.parse(process.env.HOMEHUB_APP_PORTS || '{}') };
const shortcutPorts = Object.fromEntries(
  ['camera', 'climate', 'lighting', 'switcher', 'aircare', 'dreame']
    .map(id => [id, Number(id === 'camera' ? new URL(cameraOrigin).port : appPorts[id])] as const)
    .filter(([, value]) => Number.isInteger(value) && value >= 1024 && value <= 65535 && value !== port),
);
const manageable = (id: string | undefined) => !!id && id !== 'hub' && Object.hasOwn(registry.apps, id);
const pageRequests = new Set(['/', '/manage/', '/cameras', '/cameras/', '/cameras/recordings', '/cameras/recordings/']);
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; manifest-src 'self'; " +
  `connect-src 'self' ws://127.0.0.1:${port}; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors `;
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': csp + "'none'",
};

function json(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
function redirect(res: ServerResponse, target: string) {
  res.writeHead(302, { ...headers, Location: target }).end();
}
function call(command: string, args: string[], timeout = 10000) {
  const { HOMEHUB_PIPE: pipe, HOMEHUB_WEB_TOKEN: token } = process.env;
  if (!pipe || !token) throw new Error('Missing supervisor configuration');
  return rpc(pipe, token, command, args, timeout);
}

/** Another page in this browser can send a request here, but not with this origin and header together. */
const fromManagement = (req: IncomingMessage) =>
  req.headers.origin === origin && req.headers['x-homehub-client'] === 'management';

const homeRules = rulesDoor(origin, shortcutPorts, call, json);

/** Starts, stops, restores or backs up, once the request proves that it came from the management page. */
async function runOperation(
  req: IncomingMessage,
  res: ServerResponse,
  action: RegExpExecArray | null,
  restore: RegExpExecArray | null,
) {
  if (!fromManagement(req)) return json(res, 403, { error: 'forbidden' });
  const command = action ? [action[2], action[1]] : restore ? ['restore', restore[2], restore[1]] : ['backup', 'all'];
  if (!command.every(value => typeof value === 'string') || !command[0])
    return json(res, 400, { error: 'invalidRequest' });
  const key = req.headers['idempotency-key'];
  if (
    key !== undefined &&
    (req.headers.prefer !== 'respond-async' || typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key))
  ) {
    return json(res, 400, { error: 'invalidRequestId' });
  }
  if (req.headers.prefer === 'respond-async') {
    const job = key ? await call('queue-operation-clock', [...command, key]) : await call('queue-operation', command);
    if (
      !job ||
      typeof job !== 'object' ||
      !('id' in job) ||
      typeof job.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(job.id)
    )
      throw new Error('Invalid operation receipt');
    logActivity({ action: 'operation', code: 'queued', run: job.id });
    res.setHeader('Location', '/api/v1/system/operations/' + job.id);
    return json(res, 202, job);
  }
  const result = await call(command[0], command.slice(1), 120000);
  return json(res, 200, result);
}

/** A page of the Hub, or a file it loads. */
async function serveFile(req: IncomingMessage, res: ServerResponse, path: string) {
  const get = req.method === 'GET' || req.method === 'HEAD';
  const chunk = /^\/assets\/(hub-[\w-]{8,32}\.js)$/.exec(path);
  const assetRoute = Object.hasOwn(routes, path) ? routes[path] : chunk && [chunk[1], 'text/javascript'];
  if (!get || !assetRoute) return json(res, 404, { error: 'notFound' });
  const [file, type] = assetRoute;
  if (!file || !type) return json(res, 404, { error: 'notFound' });
  const asset = await readFile(new URL('./frontend/' + file, import.meta.url)).catch(error => {
    if (
      error.code === 'ENOENT' &&
      [
        'base.css',
        'camera-archive.css',
        'talk-capture.js',
        'theme.js',
        'icons.svg',
        'favicon.svg',
        'homehub.webmanifest',
        'homehub-192.png',
        'homehub-512.png',
        'heebo-hebrew.woff2',
        'heebo-latin.woff2',
        'presentation.css',
        'presentation.js',
        'floating-notice.css',
      ].includes(file)
    ) {
      return readFile(new URL('../shared/ui/' + file, import.meta.url));
    }
    throw error;
  });
  res.writeHead(200, {
    ...headers,
    ...(path === '/' ? { 'Content-Security-Policy': csp + "'none'; frame-src " + cameraOrigin } : {}),
    ...(type.startsWith('font/') && { 'Cache-Control': 'max-age=604800' }),
    'Content-Type': /^(?:font|image)\//.test(type) ? type : type + '; charset=utf-8',
  });
  const body =
    path === '/' || path === '/manage/'
      ? asset.toString('utf8').replace(
          'data-presentation="hub"',
          `data-presentation="hub" data-shortcut-ports="${Object.entries(shortcutPorts)
            .map(([id, value]) => id + ':' + value)
            .join(',')}" data-theme-ports="${[
            port,
            ...Object.keys(registry.apps)
              .filter(id => id !== 'hub')
              .map(id => (id === 'camera' ? new URL(cameraOrigin).port : appPorts[id])),
          ]
            .map(Number)
            .filter(p => Number.isInteger(p) && p > 0 && p <= 65535)
            .join(',')}"`,
        )
      : asset;
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** A failure that the supervisor named is passed on with its name; any other is only "unavailable". */
function reportFailure(res: ServerResponse, error: unknown) {
  if (
    !error ||
    typeof error !== 'object' ||
    !('status' in error) ||
    !('errorCode' in error) ||
    typeof error.errorCode !== 'string'
  )
    return json(res, 503, { error: 'unavailable' });
  const reference =
    'errorId' in error && typeof error.errorId === 'string' && /^[a-f0-9]{32}$/.test(error.errorId)
      ? error.errorId
      : undefined;
  const outcomeUnavailable = ['responseUnavailable', 'diagnosticsUnavailable'].includes(error?.errorCode);
  if (error?.status === 409 && (outcomeUnavailable || (reference && /^[a-zA-Z]+$/.test(error.errorCode ?? '')))) {
    return json(res, 409, {
      error: 'operationFailed',
      errorCode: error.errorCode,
      ...(reference && { errorId: reference }),
    });
  }
  return json(res, 503, { error: 'unavailable' });
}

const server = createServer((req, res) =>
  observeRequest(req, res, async () => {
    const get = req.method === 'GET' || req.method === 'HEAD';
    let url;
    try {
      url = new URL(req.url ?? '', origin);
    } catch {
      return json(res, 400, { error: 'invalidUrl' });
    }
    const path = url.pathname;
    const appLink = /^\/apps\/([a-z][a-z0-9-]{0,31})$/.exec(path)?.[1];
    const linked = appLink && manageable(appLink);
    const foreign = ['cross-site', 'same-site'].includes(String(req.headers['sec-fetch-site']));
    if (
      req.headers.host !== '127.0.0.1:' + port ||
      (req.headers.origin && req.headers.origin !== origin) ||
      (foreign && !(get && req.headers['sec-fetch-mode'] === 'navigate' && (pageRequests.has(path) || linked)))
    ) {
      return json(res, 403, { error: 'forbidden' });
    }
    try {
      if (get && path === '/health') {
        return json(res, 200, {
          service: 'homehub',
          processId: process.pid,
          version: process.env.HOMEHUB_RELEASE_VERSION || '1.0.0',
          preflight,
        });
      }
      if (preflight) return json(res, 403, { error: 'preflight' });
      if (path.startsWith('/api/v1/shortcuts/'))
        return await handleShortcut(req, res, url, origin, shortcutPorts, json);
      if (path.startsWith('/api/v1/home-rules')) return await homeRules(req, res, url);
      if (get && path.startsWith('/cameras') && pageRequests.has(path)) {
        const destination = path.startsWith('/cameras/recordings') ? '/cameras/recordings/' : '/cameras/';
        return redirect(res, cameraOrigin + destination + url.search);
      }
      if (get && linked && appLink)
        return redirect(res, 'http://127.0.0.1:' + appPorts[appLink] + registry.apps[appLink].page);
      if (get && path === '/api/v1/system/status') return json(res, 200, await call('status', []));
      if (get && path === '/api/v1/system/cluster/configuration')
        return json(res, 200, await call('cluster-configuration', []));
      if (get && path === '/api/v1/system/apps') {
        const result = await call('status', []);
        if (!result || typeof result !== 'object' || !('apps' in result) || !Array.isArray(result.apps))
          throw new Error('Invalid supervisor status');
        const apps = result.apps.map(item => {
          if (!item || typeof item.id !== 'string' || typeof item.label !== 'string' || typeof item.url !== 'string')
            throw new Error('Invalid supervisor app');
          return { id: item.id, label: item.label, url: item.url };
        });
        return json(res, 200, { apiVersion: 1, apps });
      }
      if (get && path === '/api/v1/system/events') return json(res, 200, await call('events', []));
      if (get && path === '/api/v1/system/problems') return json(res, 200, await call('problems', []));
      const mark = /^\/api\/v1\/system\/problems\/seen\/(\d{1,15})$/.exec(path)?.[1];
      if (req.method === 'POST' && mark) {
        if (!fromManagement(req)) return json(res, 403, { error: 'forbidden' });
        return json(res, 200, await call('problems-seen', [mark]));
      }
      if (get && path === '/api/v1/system/support') return json(res, 200, await call('support', []));
      if (get && path === '/api/v1/system/backups') return json(res, 200, await call('backups', []));
      if (get && path === '/api/v1/system/devices') return json(res, 200, await call('lan-device', ['list']));
      const device = /^\/api\/v1\/system\/devices\/([a-f0-9]{32})\/remove$/.exec(path)?.[1];
      if (req.method === 'POST' && device) {
        if (!fromManagement(req)) return json(res, 403, { error: 'forbidden' });
        return json(res, 200, await call('lan-device', ['remove', device]));
      }
      const operation = /^\/api\/v1\/system\/operations(?:\/([a-f0-9]{32}))?$/.exec(path);
      if (get && operation) {
        const detail = await call('operations', operation[1] ? [operation[1]] : []);
        return json(res, detail ? 200 : 404, detail || { error: 'notFound' });
      }
      const action = /^\/api\/v1\/system\/apps\/([a-z][a-z0-9-]{0,31})\/(start|stop|restart|rollback)$/.exec(path);
      const restore = /^\/api\/v1\/system\/backups\/([a-f0-9]{32})\/([a-z][a-z0-9-]{0,31})\/restore$/.exec(path);
      if ((action && !manageable(action[1])) || (restore && !manageable(restore[2])))
        return json(res, 404, { error: 'notFound' });
      if (req.method === 'POST' && (action || restore || path === '/api/v1/system/backups')) {
        return await runOperation(req, res, action, restore);
      }
      return await serveFile(req, res, path);
    } catch (error) {
      return reportFailure(res, error);
    }
  }),
);
if (!preflight) server.on('upgrade', cameraShortcutStreams(origin, shortcutPorts.camera));
managedShutdown(server);
server.listen(port, '127.0.0.1');
