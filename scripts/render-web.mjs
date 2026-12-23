import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

export async function renderWeb(config, entry, render) {
  const stage = fileURLToPath(new URL('../.test-state/', import.meta.url));
  await mkdir(stage, { recursive: true });
  const directory = await mkdtemp(join(stage, 'web-render-'));
  try {
    const result = await build({
      ...config,
      publicDir: false,
      build: {
        target: 'es2023',
        ssr: entry,
        write: false,
      },
    });
    const chunk = result.output.find(item => item.type === 'chunk' && item.isEntry);
    if (!chunk) throw new Error('Web HTML renderer is missing.');
    const module = join(directory, 'pages.mjs');
    await writeFile(module, chunk.code);
    await render(await import(pathToFileURL(module)));
  } finally {
    await rm(join(directory, 'pages.mjs'), { force: true });
    await rmdir(directory);
  }
}
