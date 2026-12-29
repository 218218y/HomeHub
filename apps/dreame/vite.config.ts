import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import manifest from './package.json' with { type: 'json' };
import { presentationAssets } from '../../shared/ui/vite-presentation.mts';

export default defineConfig({
  root: 'apps/web',
  base: './', // Keep generated JS, CSS and font URLs inside the gateway mount as well as standalone.
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    outDir: '../../dist',
    emptyOutDir: true,
    // React changes far less often than the app. A separate, content-hashed file
    // stays in the browser cache across releases; screens split in the sources.
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ }] },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    strictPort: true,
    // The workspace root also holds data and backups, so name what the page may read.
    fs: {
      allow: ['./', '../../node_modules/', '../../shared/ui/'].map(path =>
        fileURLToPath(new URL(path, import.meta.url)),
      ),
    },
  },
  preview: { host: '127.0.0.1', strictPort: true },
  plugins: [
    presentationAssets({ versioned: true, relative: true }),
    {
      name: 'dreame-release-manifest',
      generateBundle(_, bundle) {
        this.emitFile({
          type: 'asset',
          fileName: 'version.json',
          source: JSON.stringify({
            version: manifest.version,
            apiVersion: 1,
            files: Object.keys(bundle).sort(),
          }),
        });
      },
    },
  ],
});
