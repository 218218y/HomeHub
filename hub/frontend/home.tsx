import { createRoot, hydrateRoot } from 'react-dom/client';
import { HomeCardGrid } from './home-grid.tsx';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { labels, readStatus, refreshTime } from './system-client.ts';

function Home() {
  const state = usePolling(readStatus, refreshTime, 4000);
  const status = state.freshness === 'current' ? new Map(state.value.apps.map(app => [app.id, labels[app.status]])) : undefined;
  const fallback = state.freshness === 'loading' ? undefined : 'מצב לא זמין';
  return <HomeCardGrid status={status} fallback={fallback} />;
}

const mount = document.getElementById('home-apps');
if (mount?.firstElementChild) hydrateRoot(mount, <Home />);
else if (mount) createRoot(mount).render(<Home />);
