import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { presentationAssets } from '../shared/ui/vite-presentation.mts';
import { renderWeb } from './render-web.mts';

const [app, output] = process.argv.slice(2);
if (!app || !['camera', 'lighting', 'switcher', 'aircare'].includes(app) || !output)
  throw new Error('Select a device application and output directory.');
const root = fileURLToPath(new URL('../apps/' + app + '/web/', import.meta.url));
const outDir = resolve(output);
// apps/camera/web/shell.tsx, built and loaded by renderWeb.
type CameraRenderer = { renderPage(page: string): string };
const config = {
  root,
  configFile: false as const,
  base: './',
  build: { target: 'es2023', outDir, emptyOutDir: app !== 'camera', modulePreload: false, assetsInlineLimit: 0 },
};
if (app !== 'camera') {
  await build({ ...config, plugins: [presentationAssets({ brandIcon: app === 'switcher', relative: true })] });
} else {
  await build({
    ...config,
    build: {
      ...config.build,
      rollupOptions: {
        input: join(root, 'client.tsx'),
        preserveEntrySignatures: 'strict',
        output: { entryFileNames: 'camera-shell.js', assetFileNames: 'camera-shell[extname]', codeSplitting: false },
      },
    },
  });
  await renderWeb(config, join(root, 'shell.tsx'), async ({ renderPage }: CameraRenderer) => {
    await Promise.all(['cameras', 'recordings'].map(page => writeFile(join(outDir, page + '.html'), renderPage(page))));
  });
}
