import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'vite';

const [app, output] = process.argv.slice(2);
if (!['lighting', 'switcher'].includes(app) || !output) throw new Error('Select a device application and output directory.');
const source = new URL('../apps/' + app + '/web/', import.meta.url);
await build({
  root: fileURLToPath(source),
  configFile: false,
  base: './',
  build: { target: 'es2023', outDir: resolve(output), emptyOutDir: true, modulePreload: false, assetsInlineLimit: 0 },
});
