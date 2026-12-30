import { useSyncExternalStore } from 'react';
import { viewKeys } from './savedView';

const event = 'dreame:furniture';
const session = new Map<string, boolean>();

function subscribe(refresh: () => void) {
  window.addEventListener(event, refresh);
  window.addEventListener('storage', refresh);
  return () => {
    window.removeEventListener(event, refresh);
    window.removeEventListener('storage', refresh);
  };
}

/** Separate display preference: changing a view or refreshing the map never resets the layer. */
export function useFurnitureLayer(deviceId: string, mapId?: string) {
  const key = viewKeys(deviceId, mapId).current + '.furniture';
  const visible = useSyncExternalStore(subscribe, () => {
    try {
      return session.get(key) ?? localStorage.getItem(key) !== 'hidden';
    } catch {
      return session.get(key) ?? true;
    }
  });
  function toggle() {
    try {
      if (visible) localStorage.setItem(key, 'hidden');
      else localStorage.removeItem(key);
      session.delete(key);
    } catch {
      session.set(key, !visible);
    }
    window.dispatchEvent(new Event(event));
  }
  return { visible, toggle };
}
