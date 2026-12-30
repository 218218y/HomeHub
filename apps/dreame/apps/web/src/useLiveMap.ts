import { useEffect, useSyncExternalStore } from 'react';
import { MapRepository, mapResource } from './map-repository';

export function useLiveMap(
  repository: MapRepository,
  device: string | undefined,
  id: string,
  revision: string,
  overlayRevision?: string,
) {
  const state = useSyncExternalStore(repository.subscribe, repository.getSnapshot);
  useEffect(() => {
    if (!device || !id || !revision) return;
    return repository.watch({ device, id, revision, overlayRevision });
  }, [repository, device, id, revision, overlayRevision, state.generation]);

  return {
    ...mapResource(state, device, id, revision, overlayRevision),
    retry: () => {
      if (device && id && revision) repository.retry({ device, id, revision, overlayRevision });
    },
  };
}
