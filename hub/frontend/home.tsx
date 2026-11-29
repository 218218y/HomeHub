import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { api, labels, refreshTime } from './system-client.ts';

const cards = [
  { id: 'camera', label: 'מצלמות', summary: 'צפייה ישירה', path: '/cameras/', icon: 'camera', art: 'camera' },
  { id: 'dreame', label: 'Dreame', summary: 'שליטה בשואב הרובוטי', path: '/apps/dreame',
    icon: 'robot', art: 'vacuum', ltr: true },
  { id: 'climate', label: 'מזגנים', summary: 'שליטה ותזמונים למזגני תדיראן', path: '/apps/climate',
    icon: 'climate', art: 'climate' },
  { id: 'lighting', label: 'תאורה', summary: 'שליטה, פרופילים ותזמונים', path: '/apps/lighting',
    icon: 'lighting', art: 'lighting' },
  { id: 'switcher', label: 'Switcher', summary: 'מתגים חכמים ותזמונים', path: '/apps/switcher',
    icon: 'switcher', art: 'switcher', ltr: true },
] as const;

interface ServiceStatus {
  apps: { id: string; status: string }[];
}

function useServiceStatus() {
  const [service, setService] = useState<ReadonlyMap<string, string> | null>();
  useEffect(() => {
    const stop = new AbortController();
    let nextCheck: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const { apps } = await api<ServiceStatus>('status', {
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
        });
        if (!stop.signal.aborted) setService(new Map(apps.map(app => [app.id, labels[app.status] ?? 'מצב לא ידוע'])));
      } catch {
        if (!stop.signal.aborted) setService(null);
      } finally {
        if (!stop.signal.aborted) nextCheck = setTimeout(refresh, refreshTime);
      }
    }
    void refresh();
    return () => {
      stop.abort();
      clearTimeout(nextCheck);
    };
  }, []);
  return service;
}

function Home() {
  const status = useServiceStatus();
  return cards.map(card => (
    <a key={card.id} href={card.path} data-app={card.id} className={'app-card app-' + card.art}>
      <div className="app-art" aria-hidden="true">
        <div className={card.art + '-scene'}>
          <div className={card.art + '-body'}><i />{card.id !== 'lighting' && <b />}</div>
        </div>
      </div>
      <div className="app-content">
        <span className="app-icon"><Icon name={card.icon} /></span>
        <div className="app-copy">
          <h2 dir={'ltr' in card ? 'ltr' : undefined}>{card.label}</h2>
          <p>{card.summary}</p>
          <span className="home-status">{status === null ? 'מצב לא זמין' : status?.get(card.id) ?? (status && 'מצב לא ידוע')}</span>
        </div>
        <span className="app-arrow"><Icon name={card.id === 'camera' ? 'arrow' : 'external'} /></span>
      </div>
    </a>
  ));
}

const mount = document.getElementById('home-apps');
if (mount) createRoot(mount).render(<Home />);
