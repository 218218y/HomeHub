import { build } from 'vite';
import { fileURLToPath } from 'node:url';

const destination = process.argv[2];
if (!destination) throw new Error('Pass a Hub asset output directory or --check');
const source = file => fileURLToPath(new URL('./frontend/' + file, import.meta.url));
await build({
  configFile: false,
  publicDir: false,
  build: {
    target: 'es2023',
    outDir: destination === '--check' ? undefined : destination,
    write: destination !== '--check',
    emptyOutDir: false,
    modulePreload: false,
    rolldownOptions: {
      input: { home: source('home.tsx'), manage: source('manage.tsx') },
      output: { entryFileNames: '[name].js', chunkFileNames: 'hub-[hash].js', format: 'es' },
    },
  },
});
