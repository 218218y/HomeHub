import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { HomeDevices } from './home-devices.tsx';
import { ScheduleCenter } from './schedule-center.tsx';
import { HomeCardGrid } from './home-grid.tsx';
import { usePageVisible, useSeenReading } from './shortcut-reading.ts';
import { readStatus, refreshTime } from './system-client.ts';

export function Home() {
  const [shortcutMount, setShortcutMount] = useState<HTMLElement | null>(null);
  useEffect(() => setShortcutMount(document.getElementById('home-shortcuts')), []);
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
      {shortcutMount &&
        createPortal(
          <>
            <HomeDevices statuses={state.value?.apps} />
            <ScheduleCenter />
          </>,
          shortcutMount,
        )}
    </>
  );
}
