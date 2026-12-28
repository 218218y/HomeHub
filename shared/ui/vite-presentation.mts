import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

const assets: Record<string, string> = {
  'presentation.css': 'text/css',
  'presentation.js': 'text/javascript',
  'heebo-hebrew.woff2': 'font/woff2',
  'heebo-latin.woff2': 'font/woff2',
};
const source = (name: string) => readFileSync(new URL(name, import.meta.url));

export function presentationAssets({ brandIcon = false, versioned = false, relative = false } = {}): Plugin {
  const files: Record<string, string> = brandIcon ? { ...assets, 'favicon.svg': 'image/svg+xml' } : assets;
  // Stable asset paths are part of the gateway contract. Version the URL rather
  // than reusing a browser's previously immutable copy after an update.
  const url = (name: string) =>
    (relative ? './assets/' : '/assets/') +
    name +
    (versioned ? '?v=' + createHash('sha256').update(source(name)).digest('hex').slice(0, 24) : '');
  return {
    name: 'homehub-presentation-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?', 1)[0];
        const name = path?.startsWith('/assets/') ? path.slice(8) : '';
        const type = Object.hasOwn(files, name) ? files[name] : undefined;
        if (!type) return next();
        const font = type.startsWith('font/');
        res.setHeader('Content-Type', font ? type : type + '; charset=utf-8');
        res.setHeader('Cache-Control', font ? 'max-age=604800' : 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(source(name));
      });
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const marker = '<!-- homehub-presentation -->';
        if (html.split(marker).length !== 2)
          throw new Error('Expected exactly one HomeHub presentation bootstrap marker');
        return html.replace(
          marker,
          // Under the name that the style sheet gives them, so that the letters are there for the first paint.
          Object.keys(files)
            .filter(name => name.endsWith('.woff2'))
            .map(
              name =>
                `<link rel="preload" href="${relative ? './assets/' : '/assets/'}${name}" as="font" type="font/woff2" crossorigin>\n`,
            )
            .join('') +
            `<link rel="stylesheet" href="${url('presentation.css')}">\n` +
            `<script src="${url('presentation.js')}" blocking="render"></script>`,
        );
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
    // The build turns light-dark() into two values that a color-scheme rule of the same build sets. The palette is
    // not part of that build, so without the rule in app-header.css every such colour is dropped, and nobody is told.
    writeBundle(_, bundle) {
      const css = Object.values(bundle)
        .filter(({ fileName, type }) => type === 'asset' && fileName.endsWith('.css'))
        .map(file => ('source' in file ? String(file.source) : ''))
        .join('\n');
      if (css.includes('var(--lightningcss-light') && !/--lightningcss-light:\s*initial/.test(css))
        throw new Error('light-dark() is used without a color-scheme rule in the same build');
    },
  };
}
