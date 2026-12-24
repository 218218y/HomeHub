import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer, normalizePath } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { viteCache } from './control.mts';
import { componentOf, components, root } from './config.mts';
import type { DevComponent } from './config.mts';
import { handleShortcut } from '../../hub/shortcut-http.mts';
import { createFixtures } from './fixtures.mts';
import type { CameraFixture } from './fixtures.mts';
import type { LightingSandbox } from './lighting.mts';
import type { Resource } from './resources.mts';
import { eventTransport } from './events.mts';
import { usesServerRenderedPages, sourcePresentationPlugins } from './presentation.mts';
import { catalogShell } from '../../apps/camera/catalog-html.mts';
import { cameraPublicAssets } from '../../apps/camera/camera-public-assets.mts';
import { cameraLayoutId } from '../../apps/camera/public/camera-inventory.js';

const ui = join(root, 'shared/ui');
const cameraPublic = join(root, 'apps/camera/public');
const sharedAssets = [
  'bounded-json.js',
  'base.css',
  'theme.js',
  'icons.svg',
  'favicon.svg',
  'presentation.css',
  'presentation.js',
  'pointer-reorder.js',
  'home-shortcuts.js',
  'floating-notice.css',
];
const hubInstallAssets = ['homehub.webmanifest', 'homehub-192.png', 'homehub-512.png'];
type StartOptions = {
  sharedDirectory?: string;
  cacheDirectory?: string;
  sandbox?: Pick<LightingSandbox, 'accepts' | 'bootstrap' | 'proxy'>;
  register?: (resource: Resource) => void;
  reportStatus?: (id: string) => string;
};
const types: Record<string, string> = {
  webmanifest: 'application/manifest+json',
  png: 'image/png',
  css: 'text/css',
  js: 'text/javascript',
  svg: 'image/svg+xml',
  html: 'text/html',
};
function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(status === 204 ? undefined : type === 'application/json' ? JSON.stringify(body) : body);
}
function redirect(res: ServerResponse, target: string) {
  res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
  res.end();
}
function validRequest(req: IncomingMessage, c: DevComponent) {
  const site = req.headers['sec-fetch-site'];
  return (
    req.headers.host === `127.0.0.1:${c.port}` &&
    (!req.headers.origin || req.headers.origin === c.origin) &&
    (req.method === 'GET' || req.method === 'HEAD' || req.headers.origin === c.origin) &&
    ((site !== 'cross-site' && site !== 'same-site') ||
      (req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate'))
  );
}
async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error('Request too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new Error('JSON required');
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON object required');
  return value;
}
function staticFile(c: DevComponent, path: string, sharedDirectory: string) {
  if (c.id !== 'hub' && c.id !== 'camera') return null;
  const name = path.startsWith('/assets/') ? path.slice(8) : path.slice(1);
  if (c.id === 'hub' && hubInstallAssets.includes(name)) return join(sharedDirectory, name);
  if (sharedAssets.includes(name)) return join(sharedDirectory, name);
  if (c.id === 'camera' && cameraPublicAssets.includes(name)) return join(cameraPublic, name);
  if (c.id === 'hub' && name === 'talk-capture.js') return join(cameraPublic, name);
  if (c.id === 'hub' && ['style.css', 'manage.css', 'camera-browser-state.js'].includes(name))
    return join(c.source, name);
  return null;
}
export async function startComponent(
  c: DevComponent,
  selected: string[],
  map = components,
  { sharedDirectory = ui, cacheDirectory, sandbox, register, reportStatus }: StartOptions = {},
) {
  const fixture = sandbox ? null : createFixtures(c.id, selected, map, reportStatus);
  const hub = componentOf(map, 'hub');
  const shortcutComponents = selected.filter(id => id !== 'hub').map(id => componentOf(map, id));
  const nonce = randomBytes(18).toString('base64');
  const csp = [
    "default-src 'none'",
    "script-src 'self' 'nonce-" + nonce + "'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws://" + new URL(c.origin).host,
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    ...(c.id === 'camera'
      ? ['frame-src ' + hub.origin]
      : c.id === 'hub' && shortcutComponents.length
        ? ['frame-src ' + shortcutComponents.map(app => app.origin).join(' ')]
        : []),
  ].join('; ');
  function useViteCss(html: string, page: string) {
    return html.replace(/href="((?:\/|(?:\.\.\/)+)assets\/[^"]+\.css)"/g, (match, href: string) => {
      const file = staticFile(c, new URL(href, c.origin + page).pathname, sharedDirectory);
      return file ? 'href="/@fs/' + normalizePath(file) + '"' : match;
    });
  }
  let events: ReturnType<typeof eventTransport> | undefined;
  const plugin: Plugin = {
    name: 'homehub-source-preview',
    transformIndexHtml: {
      order: 'post',
      handler() {
        return [
          {
            tag: 'div',
            attrs: {
              role: 'note',
              dir: 'rtl',
              style:
                'position:fixed;bottom:6px;left:6px;z-index:2147483647;padding:5px 10px;background:#8c3909;color:white;border:1px solid #ffce91;border-radius:6px;font:600 12px system-ui;pointer-events:none',
            },
            children: sandbox ? 'DEV SANDBOX · חומרה מדומה' : 'DEV MOCK · הדמיה בלבד',
            injectTo: 'body',
          },
        ];
      },
    },
    configureServer(server) {
      // The development server speaks plain HTTP/1.1.
      if (fixture) events = eventTransport(server.httpServer as Server, c, fixture.eventSnapshot);
      server.watcher.add([sharedDirectory, ...(c.id === 'camera' ? [cameraPublic] : [])]);
      const standalone = new Set(
        sharedAssets.filter(file => !file.endsWith('.css')).map(file => join(sharedDirectory, file)),
      );
      if (c.id === 'camera') {
        standalone.add(join(c.source, 'shell.tsx'));
        for (const asset of cameraPublicAssets.filter(file => !file.endsWith('.css')))
          standalone.add(join(cameraPublic, asset));
      }
      if (c.id === 'hub') {
        for (const asset of ['index.html', 'manage.html', 'home-render.tsx', 'camera-browser-state.js'])
          standalone.add(join(c.source, asset));
      }
      function reloadStatic(file: string) {
        if (standalone.has(join(file))) (server.hot ?? server.ws).send({ type: 'full-reload', path: '*' });
      }
      for (const event of ['add', 'change', 'unlink']) server.watcher.on(event, reloadStatic);
      server.middlewares.use(async (req, res, next) => {
        try {
          res.setHeader('Content-Security-Policy', csp);
          if (!validRequest(req, c)) return send(res, 403, { detail: 'devForbidden' });
          const url = new URL(req.url ?? '/', c.origin);
          const path = url.pathname;
          const ids = url.searchParams.getAll('homeShortcut');
          const [chosen = ''] = ids;
          if (
            c.id !== 'hub' &&
            path === c.page &&
            req.method === 'GET' &&
            req.headers['sec-fetch-dest'] === 'iframe' &&
            req.headers['sec-fetch-site'] === 'same-site' &&
            ids.length === 1 &&
            /^[A-Za-z0-9_:-]{1,96}$/.test(chosen)
          ) {
            res.setHeader(
              'Content-Security-Policy',
              csp.replace("frame-ancestors 'none'", 'frame-ancestors ' + hub.origin),
            );
          }
          if (path === '/home' || (c.id === 'camera' && path === '/')) return redirect(res, hub.origin + '/');
          if (c.id === 'hub') {
            if (path.startsWith('/api/v1/shortcuts/'))
              return await handleShortcut(
                req,
                res,
                url,
                c.origin,
                Object.fromEntries(shortcutComponents.map(app => [app.id, app.port])),
                send,
                { mock: true },
              );
            const app = /^\/apps\/([a-z]+)\/?$/.exec(path)?.[1] ?? (path.startsWith('/cameras') ? 'camera' : null);
            const known = app && Object.hasOwn(map, app) ? map[app] : undefined;
            if (app && known) {
              if (!selected.includes(app))
                return send(
                  res,
                  503,
                  `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><title>DEV</title><h1>הרכיב לא הופעל בסביבת הפיתוח</h1><p>הפעל Dev.cmd ${app} לאחר עצירת ההפעלה הנוכחית.</p><a href="/">חזרה</a></html>`,
                  'text/html',
                );
              return redirect(
                res,
                known.origin +
                  (app === 'camera' && path.includes('/recordings') ? '/cameras/recordings/' : known.page) +
                  url.search,
              );
            }
          }
          if (sandbox && path === '/' && req.method === 'GET') {
            const cookie = await sandbox.bootstrap();
            if (!cookie) return send(res, 503, { detail: 'sandboxUnavailable' });
            res.setHeader('Set-Cookie', cookie);
            return next();
          }
          if (sandbox?.accepts(req.url ?? '/')) return next();
          if (
            path === '/api' ||
            path.startsWith('/api/') ||
            path === '/health' ||
            path.startsWith('/health/') ||
            path === '/stream'
          ) {
            if (!fixture) return send(res, 404, { detail: 'notFound' });
            if (path === '/api/events' && c.id === 'switcher' && req.method === 'GET') return events?.sse(req, res);
            let body: Record<string, unknown>;
            try {
              body = await jsonBody(req);
            } catch {
              return send(res, 400, { detail: 'invalidInput' });
            }
            const result = fixture.handle(req.method ?? 'GET', url, body);
            send(res, result.status, result.body);
            if (req.method !== 'GET' && result.status < 300 && fixture.eventSnapshot()) events?.send();
            return;
          }
          if (c.id === 'camera' && ['/assets/runtime.js', '/runtime.js'].includes(path)) {
            return send(
              res,
              200,
              `export const mount = ''; export const home = ${JSON.stringify(hub.origin)}; export const nativeArchive = null;`,
              'text/javascript',
            );
          }
          if (c.id === 'camera' && path === '/assets/camera-shell.js') {
            req.url = '/client.tsx' + url.search;
            return next();
          }
          const file = staticFile(c, path, sharedDirectory);
          if (file && (req.method === 'GET' || req.method === 'HEAD'))
            return send(
              res,
              200,
              req.method === 'HEAD' ? '' : await readFile(file),
              types[file.split('.').at(-1) ?? ''],
            );
          if (c.id === 'hub' && ['/', '/manage', '/manage/', '/manage.html', '/camera-browser-state'].includes(path)) {
            const name = path === '/' ? 'index' : path === '/camera-browser-state' ? 'camera-browser-state' : 'manage';
            let html = await readFile(join(c.source, name + '.html'), 'utf8');
            html = html
              .replace('/assets/home.js', '/home-client.tsx')
              .replace('/assets/manage.js', '/manage-client.tsx');
            if (name === 'camera-browser-state') {
              const ancestor = selected.includes('camera') ? componentOf(map, 'camera').origin : "'none'";
              res.setHeader(
                'Content-Security-Policy',
                csp.replace("frame-ancestors 'none'", 'frame-ancestors ' + ancestor),
              );
              return send(res, 200, html, 'text/html');
            }
            const { renderHubPage } = await server.ssrLoadModule('/home-render.tsx');
            html = renderHubPage(name, html).replace(
              'data-presentation="hub"',
              `data-presentation="hub" data-shortcut-ports="${shortcutComponents.map(app => app.id + ':' + app.port).join(',')}" data-theme-ports="${Object.values(
                map,
              )
                .map(app => app.port)
                .join(',')}"`,
            );
            return send(res, 200, await server.transformIndexHtml(path, useViteCss(html, path)), 'text/html');
          }
          if (c.id === 'camera' && ['/cameras', '/cameras/recordings'].includes(path))
            return redirect(res, path + '/' + url.search);
          if (c.id === 'camera' && ['/cameras/', '/cameras/recordings/'].includes(path)) {
            const { renderPage } = await server.ssrLoadModule('/shell.tsx');
            const live = !path.includes('recordings');
            const choices = ids;
            const shortcut =
              live &&
              req.headers['sec-fetch-dest'] === 'iframe' &&
              req.headers['sec-fetch-site'] === 'same-site' &&
              choices.length === 1 &&
              cameraLayoutId(chosen) &&
              url.searchParams.get('shortcutParent') === hub.origin
                ? chosen
                : undefined;
            let html = renderPage(live ? 'cameras' : 'recordings');
            if (live && fixture) {
              const { cameras } = fixture.handle('GET', new URL('/api/cameras', c.origin)).body as {
                cameras: CameraFixture[];
              };
              html = catalogShell(
                html,
                { cameras: new Map(cameras.map(row => [row.id, row])) },
                new Map(cameras.map(({ layoutId, alias, room }) => [layoutId, { alias, room }])),
                shortcut,
              );
            }
            // Keep the production camera scripts' relative imports intact.
            const name = live ? 'cameras.js' : 'recordings.js';
            const tag = '<script type="module" src="' + (live ? '../' : '../../') + 'assets/' + name + '"></script>';
            html = await server.transformIndexHtml(path, useViteCss(html.replace(tag, '<!-- camera-entry -->'), path));
            return send(res, 200, html.replace('<!-- camera-entry -->', tag), 'text/html');
          }
          return next();
        } catch (error) {
          server.config.logger.error(`[${c.id}] ${(error instanceof Error && error.stack) || error}`);
          if (!res.headersSent) send(res, 500, { detail: 'devServerError' });
          else res.end();
        }
      });
    },
  };
  const server = await createServer({
    root: c.source,
    configFile: false,
    base: '/',
    ...(usesServerRenderedPages(c.id) ? { publicDir: false as const } : {}),
    cacheDir: cacheDirectory ?? (await viteCache(c.id)),
    clearScreen: false,
    html: { cspNonce: nonce },
    resolve: { dedupe: ['react', 'react-dom'] },
    optimizeDeps: {
      entries:
        c.id === 'hub'
          ? ['home-client.tsx', 'manage-client.tsx']
          : c.id === 'camera'
            ? ['client.tsx', 'shell.tsx']
            : ['index.html'],
    },
    plugins: [plugin, react(), ...sourcePresentationPlugins(c.id)],
    server: {
      host: '127.0.0.1',
      port: c.port,
      strictPort: true,
      cors: false,
      open: false,
      ...(sandbox ? { proxy: sandbox.proxy } : {}),
      watch: { awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 30 } },
      fs: {
        strict: true,
        allow: [
          c.source,
          sharedDirectory,
          ...(c.id === 'camera' ? [cameraPublic] : []),
          ...(c.id === 'hub'
            ? [
                join(root, 'hub/camera-inventory.js'),
                join(root, 'apps/camera/web/live-quality.tsx'),
                join(root, 'apps/camera/web/movement-pad.tsx'),
                ...[
                  'archive-contracts.js',
                  'archive-coverage.js',
                  'archive-media-lifecycle.js',
                  'archive-scan-buffer.js',
                  'archive-stream.js',
                  'archive-neighbours.js',
                  'archive-timeline-model.js',
                  'archive-window.js',
                  'camera-http.js',
                  'camera-inventory.js',
                  'fullscreen.js',
                  'layout-preference.js',
                  'live-talk.js',
                  'live-recording.js',
                  'live-quality-preference.js',
                  'live-session.js',
                  'mse-player.js',
                  'playback-controls.js',
                  'recording-capture.js',
                  'recording-player.js',
                  'recording-recovery.js',
                  'recording-source.js',
                  'recording-speed.js',
                  'recording-state.js',
                  'video-zoom.js',
                ].map(file => join(cameraPublic, file)),
              ]
            : []),
          join(root, 'node_modules'),
          join(root, 'config/apps.json'),
          ...(c.id === 'dreame' ? [join(root, 'apps/dreame/packages')] : []),
        ],
      },
    },
  });
  const resource = {
    async close() {
      events?.close();
      await server.close();
    },
  };
  register?.(resource);
  try {
    await server.listen();
  } catch (error) {
    if (!register) await resource.close();
    throw error;
  }
  return resource;
}
