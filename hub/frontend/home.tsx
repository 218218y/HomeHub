import { useEffect, useState } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { HomeCardGrid } from './home-grid.tsx';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { subscribePresentation } from '../../shared/ui/react/presentation.ts';
import { labels, readStatus, refreshTime } from './system-client.ts';

function Home() {
  const [cameraTheme, setCameraTheme] = useState<'light' | 'dark'>();
  useEffect(() => {
    const handoff = () => {
      try {
        const saved = localStorage.getItem('camera-hub.theme');
        setCameraTheme(saved === 'light' || saved === 'dark' ? saved : undefined);
      } catch { /* The regular link still works. */ }
    };
    handoff();
    return subscribePresentation(handoff);
  }, []);
  const state = usePolling(readStatus, refreshTime, 4000);
  const status = state.value && new Map(state.value.apps.map(app => [app.id, labels[app.status]]));
  const fallback = state.freshness === 'loading' ? undefined : 'מצב לא זמין';
  return <HomeCardGrid status={status} fallback={fallback} stale={state.freshness === 'stale'} cameraTheme={cameraTheme} />;
}

const mount = document.getElementById('home-apps');
if (mount?.firstElementChild) hydrateRoot(mount, <Home />);
else if (mount) createRoot(mount).render(<Home />);
