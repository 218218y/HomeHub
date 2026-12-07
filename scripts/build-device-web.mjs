import { fileURLToPath } from 'node:url';
import { copyFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import { presentationAssets } from '../shared/ui/vite-presentation.mjs';
import { renderWeb } from './render-web.mjs';

const [app, output] = process.argv.slice(2);
if (!['camera', 'lighting', 'switcher', 'aircare'].includes(app) || !output) throw new Error('Select a device application and output directory.');
const root = fileURLToPath(new URL('../apps/' + app + '/web/', import.meta.url));
const outDir = resolve(output);
const config = {
  root,
  configFile: false,
  base: './',
  build: { target: 'es2023', outDir, emptyOutDir: app !== 'camera', modulePreload: false, assetsInlineLimit: 0 },
};
if (app !== 'camera') {
  await build({ ...config, plugins: [presentationAssets({ brandIcon: app === 'switcher' })] });
} else {
  await build({ ...config, build: { ...config.build, rollupOptions: {
    input: join(root, 'client.tsx'), output: { entryFileNames: 'camera-shell.js', codeSplitting: false },
  } } });
  const voice = dirname(fileURLToPath(import.meta.resolve('@fluidinference/fluidvad/dist/fluidvad.js')));
  await Promise.all([
    copyFile(join(voice, 'fluidvad.js'), join(outDir, 'fluidvad.js')),
    copyFile(join(voice, 'fluidvad_bg.wasm'), join(outDir, 'fluidvad_bg.wasm')),
    copyFile(join(voice, '..', 'LICENSE'), join(outDir, 'FluidVad-LICENSE.txt')),
    copyFile(join(voice, '..', 'SILERO_LICENSE'), join(outDir, 'SileroVAD-LICENSE.txt')),
  ]);
  await renderWeb(config, join(root, 'shell.tsx'), async ({ renderPage }) => {
    await Promise.all(['cameras', 'recordings'].map(page => writeFile(join(outDir, page + '.html'), renderPage(page))));
  });
}
