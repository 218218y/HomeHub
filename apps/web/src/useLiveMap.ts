import { useEffect, useState } from 'react';
import type { MapData } from '../../../packages/api-contracts';

type LoadMap = (id: string, signal: AbortSignal) => Promise<MapData>;

export function useLiveMap(device: string | undefined, id: string, revision: string, load: LoadMap) {
  const key = device && id ? JSON.stringify([device, id]) : '';
  const [cache, setCache] = useState(new Map<string, MapData>());
  const [errorKey, setErrorKey] = useState('');
  const [retry, setRetry] = useState(0);
  const map = cache.get(key);
  const current = Boolean(map && (map.revision ?? '') === revision);

  useEffect(() => {
    if (!key || current) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function attempt() {
      try {
        const result = await load(id, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        if (controller.signal.aborted) return;
        if (result.id !== id || (result.revision ?? '') !== revision || !Array.isArray(result.rooms)
          || !Array.isArray(result.shapes) || !Array.isArray(result.bounds)) throw new Error('map revision mismatch');
        setErrorKey('');
        setCache(previous => {
          const next = new Map(previous);
          next.delete(key);
          next.set(key, result);
          if (next.size > 12) next.delete(next.keys().next().value!);
          return next;
        });
      } catch {
        if (controller.signal.aborted) return;
        setErrorKey(key);
        timer = setTimeout(attempt, Math.min(30_000, 2000 * 2 ** Math.min(failures++, 4)));
      }
    }
    void attempt();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, id, revision, current, retry, load]);

  return {
    map, current: Boolean(map && current), error: Boolean(key && errorKey === key),
    retry: () => { setErrorKey(''); setRetry(value => value + 1); },
    clear: () => { setCache(new Map()); setErrorKey(''); },
  };
}
