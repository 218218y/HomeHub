import { createServer } from 'node:http';
import { readFactoryWebUi, webUiPreviewAssets } from './web-ui-preview.mjs';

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
const types = { css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml' };

export async function startWebUiPreviewOrigin({ cache, factory, port = 0 }) {
  const fallback = await readFactoryWebUi(factory);
  // A browser document receives one generation. Keep the most recently
  // opened preview documents usable across activation and rollback.
  const pinned = new Map();
  const retain = 3;
  function pin(generation) {
    pinned.delete(generation.id);
    pinned.set(generation.id, generation);
    if (pinned.size > retain) pinned.delete(pinned.keys().next().value);
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    const send = (status, type, content) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) });
      res.end(req.method === 'HEAD' ? undefined : content);
    };
    void (async () => {
      if (req.headers.host !== '127.0.0.1:' + server.address().port) return send(403, 'text/plain', 'Forbidden');
      if (!['GET', 'HEAD'].includes(req.method)) return send(405, 'text/plain', 'Method not allowed');
      if (req.url === '/') {
        const selection = (await cache.snapshot()) ?? fallback;
        pin(selection);
        res.writeHead(302, { Location: '/ui/' + selection.id + '/' }).end();
        return;
      }
      const match = /^\/ui\/([a-f0-9]{64})\/([a-z.-]*)$/.exec(req.url);
      const generation = match && pinned.get(match[1]);
      if (!generation) return send(404, 'text/plain', 'Not found');
      const file = match[2];
      if (!file) return send(200, 'text/html; charset=utf-8', page);
      if (file === 'preview.js') return send(200, types.js, bootstrap);
      if (assetNames.has(file)) {
        const content = generation.files.get(file);
        if (content) return send(200, types[file.split('.').at(-1)], content);
      }
      return send(404, 'text/plain', 'Not found');
    })().catch(() => send(503, 'text/plain', 'Preview unavailable'));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
