import { useEffect, useState } from 'react';
import type { Command, MapData, MapEdit } from '../../../../packages/api-contracts';
import { demoMaps, demoSnapshot, editDemoMap, runDemo } from '../demo';
import { readPreference, savePreference } from './preferences';

// The demonstration opens only when this browser chose it. A browser or origin
// without a saved choice (localStorage returns null) starts with the real vacuum.
const initialDemo = readPreference('dreame.mode') === 'demo';

/** The demonstration home: a vacuum that exists only in this page. */
export function useDemoHome(allowed: boolean) {
  const [demo, setDemo] = useState(() => allowed && initialDemo);
  const [snapshot, setSnapshot] = useState(demoSnapshot);
  const [maps, setMaps] = useState(demoMaps);
  useEffect(() => {
    if (!demo || snapshot.phase !== 'cleaning') return;
    const interval = window.setInterval(
      () =>
        setSnapshot(current => {
          const area = (current.area ?? 0) + 1;
          const robot = { x: 158 + (area % 13) * 18, y: 162 + (Math.floor(area / 13) % 5) * 32, angle: 0 };
          return {
            ...current,
            area,
            minutes: Math.ceil(area * 1.4),
            updatedAt: Date.now(),
            live: current.live && { ...current.live, robot },
          };
        }),
      2300,
    );
    return () => clearInterval(interval);
  }, [demo, snapshot.phase]);
  return {
    demo,
    snapshot,
    maps,
    choose(enabled: boolean) {
      savePreference('dreame.mode', enabled ? 'demo' : 'live');
      setDemo(enabled);
    },
    run(data: Command, interrupt: boolean) {
      setSnapshot(current => runDemo(interrupt ? runDemo(current, { kind: 'stop' }) : current, data));
    },
    editMap(id: string, shown: MapData, edit: MapEdit) {
      setMaps(current => ({ ...current, [id]: editDemoMap(current[id] ?? shown, edit) }));
    },
  };
}
