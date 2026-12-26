import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { HomeDevices } from './home-devices.tsx';
import { HomeCardGrid } from './home-grid.tsx';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { readStatus, refreshTime } from './system-client.ts';

export function Home() {
  const [shortcutMount, setShortcutMount] = useState<HTMLElement | null>(null);
  useEffect(() => setShortcutMount(document.getElementById('home-shortcuts')), []);
  const state = usePolling(readStatus, refreshTime, 4000);
  const status = state.value && new Map(state.value.apps.map(app => [app.id, app.status]));
  const fallback = state.freshness === 'loading' ? undefined : 'מצב לא זמין';
  return (
    <>
      <HomeCardGrid
        status={status}
        fallback={fallback}
        stale={state.freshness === 'stale' || state.freshness === 'refreshing'}
      />
      {shortcutMount &&
        createPortal(
          <HomeDevices statuses={state.value?.apps} current={state.freshness === 'current'} />,
          shortcutMount,
        )}
    </>
  );
}
