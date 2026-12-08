import { useEffect, useState } from 'react';
import { readShortcuts, setShortcut, shortcutApps } from '../../shared/ui/home-shortcuts.js';
import { labels, type AppStatus } from './system-client.ts';
import registry from '../../config/apps.json';

const apps = registry.apps as Record<string, { label: string; page: string }>;
function readPorts(): Record<string, number> {
  const result: Record<string, number> = {};
  for (const entry of (document.documentElement.dataset.shortcutPorts ?? '').split(',')) {
    const [id, raw] = entry.split(':');
    const port = Number(raw);
    if (id && shortcutApps.includes(id) && Number.isInteger(port) && port >= 1024 && port <= 65535) result[id] = port;
  }
  return result;
}
const entries = () => Object.entries(readPorts()).flatMap(([app, port]) =>
  readShortcuts(port).map(id => ({ app, port, id })));
type Entry = ReturnType<typeof entries>[number];
export function HomeDevices({ statuses }: { statuses?: readonly AppStatus[] }) {
  const [items, setItems] = useState(entries);
  const [error, setError] = useState(false);
  useEffect(() => {
    const sync = () => setItems(old => { const next = entries(); return JSON.stringify(old) === JSON.stringify(next) ? old : next; });
    window.addEventListener('pageshow', sync);
    window.addEventListener('focus', sync);
    const timer = window.setInterval(sync, 2000);
    return () => { clearInterval(timer); window.removeEventListener('pageshow', sync); window.removeEventListener('focus', sync); };
  }, []);
  function remove(item: Entry) {
    setError(!setShortcut(item.port, item.id, false));
    setItems(entries());
  }
  return <><div className="home-shortcut-heading"><div><h2>המכשירים שלי</h2><p>שליטה מהירה · בלי לעבור בין אפליקציות</p></div><span>{items.length > 0 ? items.length + ' קיצורים' : ''}</span></div>
    {!items.length && <div className="home-shortcut-empty"><strong>הבית שלכם, בלחיצה אחת</strong><p>פתחו אפליקציה ובחרו בהגדרות שלה את המכשירים שיופיעו כאן.</p></div>}
    <div className="home-shortcut-grid">{items.map(item => {
      const app = apps[item.app];
      if (!app) return null;
      const url = new URL(app.page, `http://127.0.0.1:${item.port}`);
      url.searchParams.set('homeShortcut', item.id);
      const status = statuses?.find(row => row.id === item.app);
      const available = status && ['ready', 'degraded'].includes(status.status) && status.port === item.port;
      return <article className="home-shortcut" data-app={item.app} key={item.app + ':' + item.port + ':' + item.id}>
        <header><span>{app.label}</span><div><a href={item.app === 'camera' ? app.page : '/apps/' + item.app} aria-label={'פתיחת ' + app.label}>פתיחה</a>
          <button type="button" onClick={() => remove(item)} aria-label={'הסרת קיצור של ' + app.label} title="הסרת הקיצור בלבד">×</button></div></header>
        {available ? <iframe loading="lazy" title={'שליטה מהירה · ' + app.label} src={url.href} referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin" /> :
          <p className="home-shortcut-unavailable" role="status">{status ? labels[status.status] : 'בודק זמינות השירות…'}</p>}
      </article>;
    })}</div>{error && <p role="alert">לא ניתן לשמור את השינוי. בדקו את הגדרות האחסון.</p>}</>;
}
