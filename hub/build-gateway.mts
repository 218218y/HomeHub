import { build } from 'vite';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
const destination = process.argv[2];
if (!destination) throw new Error('Pass the gateway UI output directory or --check');
const outDir = destination === '--check' ? null : resolve(destination);
const source = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const result = await build({
  configFile: false,
  publicDir: false,
  build: {
    target: 'es2023',
    ...(outDir ? { outDir } : { write: false }),
    emptyOutDir: false,
    modulePreload: false,
    rolldownOptions: {
      input: source('./frontend/gateway-home.tsx'),
      output: {
        entryFileNames: 'gateway-home.js',
        format: 'es',
        codeSplitting: false,
        exports: 'named',
      },
      preserveEntrySignatures: 'strict',
    },
  },
});
const outputs = [result].flat().flatMap(item => ('output' in item ? item.output : []));
const [module] = outputs;
if (
  outputs.length !== 1 ||
  module?.type !== 'chunk' ||
  module.fileName !== 'gateway-home.js' ||
  !module.exports.includes('renderDashboard') ||
  module.imports.length ||
  module.dynamicImports.length
) {
  throw new Error('Gateway dashboard must be a single self-contained module exporting renderDashboard');
}
if (outDir) {
  await mkdir(outDir, { recursive: true });
  const styles = await Promise.all(
    ['../shared/ui/camera-archive.css', './frontend/style.css'].map(file => readFile(source(file), 'utf8')),
  );
  await writeFile(join(outDir, 'gateway-style.css'), styles.join('\n'));
  for (const [file, path] of [
    ['base.css', '../shared/ui/base.css'],
    ['icons.svg', '../shared/ui/icons.svg'],
    ['presentation.css', '../shared/ui/presentation.css'],
  ] as const) {
    await copyFile(source(path), join(outDir, 'gateway-' + file));
  }
}
