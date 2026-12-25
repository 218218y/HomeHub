import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { readFactoryWebUi, webUiPreviewAssets } from './web-ui-preview.mts';
import type { openWebUiPreviewCache } from './web-ui-preview-cache.mts';

type Factory = Awaited<ReturnType<typeof readFactoryWebUi>>;
type Generation = Pick<Factory, 'id' | 'files'>;
type PreviewOrigin = {
  cache: Pick<Awaited<ReturnType<typeof openWebUiPreviewCache>>, 'snapshot'>;
  factory: string;
  port?: number;
};

const assetNames = new Set(webUiPreviewAssets);
const page =
  '<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>תצוגה מקדימה · מרכז הבית</title>' +
  '<link rel="stylesheet" href="./gateway-presentation.css"><link rel="stylesheet" href="./gateway-base.css">' +
  '<link rel="stylesheet" href="./gateway-style.css"><script type="module" src="./preview.js"></script></head>' +
  '<body class="home-page"><main class="home-main"><header class="home-heading"><h1>תצוגה מקדימה · מרכז הבית</h1></header>' +
  '<div id="apps" class="apps" aria-label="אפליקציות"></div><section id="home-shortcuts" hidden></section></main></body></html>';
const bootstrap =
  "import { renderDashboard } from './gateway-home.js';\n" +
  "renderDashboard(['camera','climate','lighting','aircare','switcher','dreame'].map(id => ({id,status:'stopped',available:false,url:''})), " +
  "'view', new URL('./gateway-icons.svg', import.meta.url).pathname);\n";
const types: Record<string, string> = {
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  svg: 'image/svg+xml',
};

export async function startWebUiPreviewOrigin({ cache, factory, port = 0 }: PreviewOrigin) {
  const fallback = await readFactoryWebUi(factory);
  // A browser document receives one generation. Keep the most recently
  // opened preview documents usable across activation and rollback.
  const pinned = new Map<string, Generation>();
  const retain = 3;
  function pin(generation: Generation) {
    pinned.delete(generation.id);
    pinned.set(generation.id, generation);
    if (pinned.size > retain) pinned.delete(pinned.keys().next().value ?? '');
  }
  let origin = '';
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    const send = (status: number, type: string, content: string | Uint8Array) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) });
      res.end(req.method === 'HEAD' ? undefined : content);
    };
    void (async () => {
      if ('http://' + req.headers.host !== origin) return send(403, 'text/plain', 'Forbidden');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'Method not allowed');
      if (req.url === '/') {
        const selection = (await cache.snapshot()) ?? fallback;
        pin(selection);
        res.writeHead(302, { Location: '/ui/' + selection.id + '/' }).end();
        return;
      }
      const match = /^\/ui\/([a-f0-9]{64})\/([a-z0-9.-]*)$/.exec(req.url ?? '');
      const generation = match?.[1] && pinned.get(match[1]);
      if (!generation) return send(404, 'text/plain', 'Not found');
      const file = match[2];
      if (!file) return send(200, 'text/html; charset=utf-8', page);
      if (file === 'preview.js') return send(200, 'text/javascript; charset=utf-8', bootstrap);
      if (/^heebo-(?:hebrew|latin)\.woff2$/.test(file))
        return send(200, 'font/woff2', await readFile(new URL('../shared/ui/' + file, import.meta.url)));
      if (assetNames.has(file)) {
        const content = generation.files.get(file);
        if (content) return send(200, types[file.split('.').at(-1) ?? ''] ?? 'application/octet-stream', content);
      }
      return send(404, 'text/plain', 'Not found');
    })().catch(() => send(503, 'text/plain', 'Preview unavailable'));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The preview has no TCP address');
  origin = 'http://127.0.0.1:' + address.port;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
