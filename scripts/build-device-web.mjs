import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'vite';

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
  await build(config);
} else {
  await build({ ...config, build: { ...config.build, rollupOptions: {
    input: join(root, 'client.tsx'), output: { entryFileNames: 'camera-shell.js', codeSplitting: false },
  } } });
  const stage = new URL('../.test-state/', import.meta.url);
  await mkdir(stage, { recursive: true });
  const directory = await mkdtemp(fileURLToPath(new URL('camera-shell-', stage)));
  const module = join(directory, 'pages.mjs');
  try {
    const result = await build({ ...config, publicDir: false, build: { ...config.build, write: false, ssr: join(root, 'shell.tsx') } });
    const chunk = result.output.find(item => item.type === 'chunk' && item.isEntry);
    if (!chunk) throw new Error('Camera HTML renderer is missing.');
    await writeFile(module, chunk.code);
    const { renderPage } = await import(pathToFileURL(module));
    await Promise.all(['cameras', 'recordings'].map(page => writeFile(join(outDir, page + '.html'), renderPage(page))));
  } finally {
    await unlink(module).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
}
