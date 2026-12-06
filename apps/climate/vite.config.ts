import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { presentationAssets } from '../../shared/ui/vite-presentation.mjs';

export default defineConfig({
  root: fileURLToPath(new URL('./frontend', import.meta.url)),
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [presentationAssets()],
  build: { outDir: '../dist/web', emptyOutDir: true },
});
