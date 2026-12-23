import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { HomeDevices } from './home-devices.tsx';
import { HomeCardGrid } from './home-grid.tsx';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { subscribePresentation } from '../../shared/ui/react/presentation.ts';
import { readStatus, refreshTime } from './system-client.ts';

export function Home() {
  const [shortcutMount, setShortcutMount] = useState<HTMLElement | null>(null);
  useEffect(() => setShortcutMount(document.getElementById('home-shortcuts')), []);
  const [cameraTheme, setCameraTheme] = useState<'light' | 'dark'>();
  useEffect(() => {
    const handoff = () => {
      try {
        const saved = localStorage.getItem('camera-hub.theme');
        setCameraTheme(saved === 'light' || saved === 'dark' ? saved : undefined);
      } catch {
        /* The regular link still works. */
      }
    };
    handoff();
    return subscribePresentation(handoff);
  }, []);
  const state = usePolling(readStatus, refreshTime, 4000);
  const status = state.value && new Map(state.value.apps.map(app => [app.id, app.status]));
  const fallback = state.freshness === 'loading' ? undefined : 'מצב לא זמין';
  return (
    <>
      <HomeCardGrid
        status={status}
        fallback={fallback}
        stale={state.freshness === 'stale' || state.freshness === 'refreshing'}
        cameraTheme={cameraTheme}
      />
      {shortcutMount &&
        createPortal(
          <HomeDevices statuses={state.value?.apps} current={state.freshness === 'current'} />,
          shortcutMount,
        )}
    </>
  );
}
