import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderWeb } from '../scripts/render-web.mjs';

// frontend/home-render.tsx, built and loaded by renderWeb.
type HubRenderer = { renderHubPage(page: 'index' | 'manage', html: string): string };

const destination = process.argv[2];
if (!destination) throw new Error('Pass a Hub asset output directory or --check');
const source = (file: string) => fileURLToPath(new URL('./frontend/' + file, import.meta.url));
await build({
  configFile: false,
  publicDir: false,
  build: {
    target: 'es2023',
    ...(destination === '--check' ? { write: false } : { outDir: destination }),
    emptyOutDir: false,
    modulePreload: false,
    rolldownOptions: {
      input: { home: source('home-client.tsx'), manage: source('manage-client.tsx') },
      output: { entryFileNames: '[name].js', chunkFileNames: 'hub-[hash].js', format: 'es' },
    },
  },
});
await renderWeb({ configFile: false }, source('home-render.tsx'), async ({ renderHubPage }: HubRenderer) => {
  for (const page of ['index', 'manage'] as const) {
    const file = page + '.html';
    const html = renderHubPage(page, await readFile(source(file), 'utf8'));
    if (destination !== '--check') await writeFile(join(destination, file), html);
  }
});
