import { build } from 'vite';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
const destination = process.argv[2];
if (!destination) throw new Error('Pass the gateway UI output directory or --check');
const check = destination === '--check';
const outDir = check ? undefined : resolve(destination);
const source = name => fileURLToPath(new URL(name, import.meta.url));
const result = await build({
  configFile: false,
  publicDir: false,
  build: {
    target: 'es2023',
    outDir,
    write: !check,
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
const outputs = Array.isArray(result) ? result.flatMap(item => item.output) : result.output;
if (
  outputs.length !== 1 ||
  outputs[0].type !== 'chunk' ||
  outputs[0].fileName !== 'gateway-home.js' ||
  !outputs[0].exports.includes('renderDashboard') ||
  outputs[0].imports.length ||
  outputs[0].dynamicImports.length
) {
  throw new Error('Gateway dashboard must be a single self-contained module exporting renderDashboard');
}
if (!check) {
  await mkdir(outDir, { recursive: true });
  for (const [file, path] of [
    ['style.css', './frontend/style.css'],
    ['base.css', '../shared/ui/base.css'],
    ['icons.svg', '../shared/ui/icons.svg'],
    ['presentation.css', '../shared/ui/presentation.css'],
  ]) {
    await copyFile(source(path), join(outDir, 'gateway-' + file));
  }
}
