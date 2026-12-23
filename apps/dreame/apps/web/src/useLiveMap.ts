import { useEffect, useSyncExternalStore } from 'react';
import { MapRepository, mapResource } from './map-repository';

export function useLiveMap(repository: MapRepository, device: string | undefined, id: string, revision: string) {
  const state = useSyncExternalStore(repository.subscribe, repository.getSnapshot);
  useEffect(() => {
    if (!device || !id || !revision) return;
    return repository.watch({ device, id, revision });
  }, [repository, device, id, revision, state.generation]);

  return {
    ...mapResource(state, device, id, revision),
    retry: () => {
      if (device && id && revision) repository.retry({ device, id, revision });
    },
  };
}
