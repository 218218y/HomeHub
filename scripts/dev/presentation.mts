import { presentationAssets } from '../../shared/ui/vite-presentation.mts';

// Hub and Camera render complete production HTML and serve shared assets via
// DEV's staticFile route. The other apps own marker-based Vite HTML templates.
export function usesServerRenderedPages(id: string) {
  return id === 'hub' || id === 'camera';
}

export function sourcePresentationPlugins(id: string) {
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
