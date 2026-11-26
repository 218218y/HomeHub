import { defineConfig } from 'vite';
import manifest from './package.json' with { type: 'json' };

export default defineConfig({
  root: 'apps/web',
  build: { outDir: '../../dist', emptyOutDir: true },
  server: { host: '127.0.0.1', strictPort: true },
  plugins: [{
    name: 'dreame-release-manifest',
    generateBundle(_, bundle) {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({
        version: manifest.version, apiVersion: 1, files: Object.keys(bundle).sort(),
      }) });
    },
  }],
});
