import { Icon } from '../../shared/ui/react/Icon.tsx';
import registry from '../../config/apps.json';
import { labels } from './system-client.ts';

type HomeApp = { label: string; page: string; home?: { summary: string; icon: string; art?: string; ltr?: boolean } };
const components: Record<string, HomeApp> = registry.apps;
const cards = Object.entries(components).flatMap(([id, app]) =>
  app.home ? [{ id, label: app.label, path: id === 'camera' ? app.page : '/apps/' + id, ...app.home }] : [],
);

export function AppArtwork({ art }: { art: string }) {
  return (
    <div className="app-art" aria-hidden="true">
      <div className={art + '-scene'}>
        {art === 'switcher' ? (
          <div className="switcher-body">
            <b className="switcher-power" />
            <i className="switcher-socket">
              <span />
              <span />
              <span />
            </i>
          </div>
        ) : (
          <div className={art + '-body'}>
            <i />
            {art !== 'lighting' && <b />}
          </div>
        )}
      </div>
    </div>
  );
}

export function HomeCardGrid({
  status,
  fallback = 'בודק מצב…',
  stale = false,
  cameraTheme,
  gateway,
}: {
  status?: ReadonlyMap<string, string | undefined>;
  fallback?: string;
  stale?: boolean;
  cameraTheme?: 'light' | 'dark';
  gateway?: ReadonlyMap<string, { url: string; available: boolean }>;
}) {
  return cards
    .filter(card => !gateway || gateway.has(card.id))
    .map(card => {
      const target = gateway?.get(card.id);
      const path = target ? target.url : card.path;
      const href =
        target && !target.available
          ? undefined
          : card.id === 'camera' && cameraTheme
            ? path + '#homehub-theme=' + cameraTheme
            : path;
      const state = status?.get(card.id);
      return (
        <a
          key={card.id}
          href={href}
          aria-disabled={target && !target.available ? true : undefined}
          data-app={card.id}
          data-state={state}
          data-stale={stale || undefined}
          className={'app-card' + (card.art ? ' app-' + card.art : '')}
        >
          <div className="app-visual" aria-hidden="true">
            {card.art && <AppArtwork art={card.art} />}
            <span className="app-icon">
              <Icon name={card.icon} />
            </span>
          </div>
          <div className="app-content">
            <div className="app-copy">
              <h2 dir={card.ltr ? 'ltr' : undefined}>{card.label}</h2>
              <p>{card.summary}</p>
              <span className="home-status">
                <span className="app-status-label">
                  {target && !target.available && state === 'ready'
                    ? 'נדרש עדכון רכיב'
                    : (state && labels[state]) || (status ? 'מצב לא ידוע' : fallback)}
                </span>
                {stale && <small>מצב אחרון</small>}
              </span>
            </div>
            <span className="app-arrow">
              <Icon name={card.id === 'camera' ? 'arrow' : 'external'} />
            </span>
          </div>
        </a>
      );
    });
}
