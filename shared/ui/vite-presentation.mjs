import { readFileSync } from 'node:fs';

const assets = {
  'presentation.css': 'text/css',
  'presentation.js': 'text/javascript',
};
const source = name => readFileSync(new URL(name, import.meta.url), 'utf8');

export function presentationAssets({ brandIcon = false } = {}) {
  const files = brandIcon ? { ...assets, 'favicon.svg': 'image/svg+xml' } : assets;
  return {
    name: 'homehub-presentation-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = req.url?.startsWith('/assets/') && req.url.slice(8);
        if (!Object.hasOwn(files, name)) return next();
        res.setHeader('Content-Type', files[name] + '; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(source(name));
      });
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return html.replace('<!-- homehub-presentation -->',
          '<link rel="stylesheet" href="/assets/presentation.css">\n' +
          '<script src="/assets/presentation.js" blocking="render"></script>');
      },
    },
    generateBundle: {
      order: 'pre',
      handler() {
        for (const name of Object.keys(files)) {
          this.emitFile({ type: 'asset', fileName: 'assets/' + name, source: source(name) });
        }
      },
    },
  };
}
