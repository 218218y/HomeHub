import { createRoot } from 'react-dom/client';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { labels, readStatus, refreshTime } from './system-client.ts';
import registry from '../../config/apps.json';

type HomeApp = { label: string; page: string; home?: { summary: string; icon: string; art?: string; ltr?: boolean } };
const components: Record<string, HomeApp> = registry.apps;
const cards = Object.entries(components).flatMap(([id, app]) => app.home ?
  [{ id, label: app.label, path: id === 'camera' ? app.page : '/apps/' + id, ...app.home }] : []);

function Home() {
  const state = usePolling(readStatus, refreshTime, 4000);
  const status = state.freshness === 'current' && new Map(state.value.apps.map(app => [app.id, labels[app.status]]));
  return cards.map(card => (
    <a key={card.id} href={card.path} data-app={card.id} className={'app-card' + (card.art ? ' app-' + card.art : '')}>
      {card.art && <div className="app-art" aria-hidden="true">
        <div className={card.art + '-scene'}>
          <div className={card.art + '-body'}><i />{card.id !== 'lighting' && <b />}</div>
        </div>
      </div>}
      <div className="app-content">
        <span className="app-icon">{card.icon === 'aircare' ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true"><rect x="5.5" y="2.5" width="13" height="19" rx="3"/><path d="M8 6h8M8 16h8M8 18.5h8"/><circle cx="12" cy="11" r="2.5"/></svg> : <Icon name={card.icon} />}</span>
        <div className="app-copy">
          <h2 dir={card.ltr ? 'ltr' : undefined}>{card.label}</h2>
          <p>{card.summary}</p>
          <span className="home-status">{status ? status.get(card.id) ?? 'מצב לא ידוע' :
            state.freshness === 'loading' ? '' : 'מצב לא זמין'}</span>
        </div>
        <span className="app-arrow"><Icon name={card.id === 'camera' ? 'arrow' : 'external'} /></span>
      </div>
    </a>
  ));
}

const mount = document.getElementById('home-apps');
if (mount) createRoot(mount).render(<Home />);
