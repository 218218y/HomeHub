import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { presentationAssets } from '../../shared/ui/vite-presentation.mjs';

export default defineConfig({
  root: fileURLToPath(new URL('./frontend', import.meta.url)),
  base: './', // Both local root and gateway-mounted pages resolve fonts and chunks within this app.
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [presentationAssets({ relative: true })],
  build: { outDir: '../dist/web', emptyOutDir: true },
});
