import { presentationAssets } from '../../shared/ui/vite-presentation.mjs';

// Hub and Camera render complete production HTML and serve shared assets via
// DEV's staticFile route. The other apps own marker-based Vite HTML templates.
export function usesServerRenderedPages(id) {
  return id === 'hub' || id === 'camera';
}

export function sourcePresentationPlugins(id) {
  return usesServerRenderedPages(id)
    ? []
    : [
        presentationAssets({
          brandIcon: id === 'switcher',
          versioned: id === 'dreame',
          relative: true,
        }),
      ];
}
