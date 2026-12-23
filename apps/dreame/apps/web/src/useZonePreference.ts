import { useCallback, useEffect, useState } from 'react';
import { readZonePreference, writeZonePreference, type ZonePreference } from './nativeShortcutZone';

const changed = 'dreame.zone-preference';
type Change = { device: string; preference: ZonePreference };

/** The chosen temporary zone, shared by the zone row and the cleaning shortcuts. */
export function useZonePreference(device: string): [ZonePreference, (next: ZonePreference) => void] {
  const [preference, setPreference] = useState(() => readZonePreference(device));
  useEffect(() => {
    // The event carries the value, so the choice holds even where storage is unavailable.
    const sync = (event: Event) => {
      const { detail } = event as CustomEvent<Change>;
      if (detail.device === device) setPreference(detail.preference);
    };
    setPreference(readZonePreference(device));
    window.addEventListener(changed, sync);
    return () => window.removeEventListener(changed, sync);
  }, [device]);
  const change = useCallback(
    (next: ZonePreference) => {
      writeZonePreference(device, next);
      window.dispatchEvent(new CustomEvent<Change>(changed, { detail: { device, preference: next } }));
    },
    [device],
  );
  return [preference, change];
}
