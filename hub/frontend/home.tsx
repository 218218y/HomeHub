import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { HomeDevices } from './home-devices.tsx';
import { Schedules } from './schedules.tsx';
import { HomeProblems } from './home-problems.tsx';
import { HomeCardGrid } from './home-grid.tsx';
import { usePageVisible, useSeenReading } from './shortcut-reading.ts';
import { readStatus, refreshTime } from './system-client.ts';

export function Home() {
  const [mounts, setMounts] = useState<Record<'shortcuts' | 'problems', HTMLElement | null>>();
  useEffect(
    () =>
      setMounts({
        shortcuts: document.getElementById('home-shortcuts'),
        problems: document.getElementById('home-problems'),
      }),
    [],
  );
  const state = useSeenReading(readStatus, refreshTime, 4000, 'system', usePageVisible());
  const status = state.value && new Map(state.value.apps.map(app => [app.id, app.status]));
  const fallback = state.shown === 'loading' ? undefined : 'מצב לא זמין';
  return (
    <>
      <HomeCardGrid
        status={status}
        fallback={fallback}
        stale={state.shown === 'stale' || state.shown === 'refreshing'}
      />
      {mounts?.problems && createPortal(<HomeProblems />, mounts.problems)}
      {mounts?.shortcuts &&
        createPortal(
          <>
            <HomeDevices statuses={state.value?.apps} />
            <Schedules />
          </>,
          mounts.shortcuts,
        )}
    </>
  );
}
