import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { readShortcuts, setShortcut, shortcutApps, readShortcutFrameHeight } from '../../shared/ui/home-shortcuts.js';
import { bindPointerReorder } from '../../shared/ui/pointer-reorder.js';
import { completeOrder, moveShortcut, orderShortcuts, orderStorageKey, readShortcutOrder, shortcutKey, shortcutRows, writeShortcutOrder, type ShortcutEntry } from './home-shortcut-order.mjs';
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
type Entry = ShortcutEntry;
function storedOrder() {
  try { return readShortcutOrder(window.localStorage); } catch { return undefined; }
}
function saveOrder(order: string[]) {
  try { return writeShortcutOrder(window.localStorage, order); } catch { return false; }
}
function currentItems(fallback: string[] = []) {
  return orderShortcuts(entries(), storedOrder() ?? fallback);
}

function DeviceFrame({ url, item, label, editing }: { url: URL; item: Entry; label: string; editing: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    const receive = (event: MessageEvent) => {
      const next = readShortcutFrameHeight(event, frame.current?.contentWindow, url.origin, item.id);
      if (next !== undefined) setHeight(next);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [url.origin, item.id]);
  return <iframe ref={frame} loading="lazy" title={'שליטה מהירה · ' + label} src={url.href}
    inert={editing} tabIndex={editing ? -1 : undefined}
    style={height === undefined ? undefined : { height }} referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin" />;
}

function ShortcutTile({ item, label, children }: { item: Entry; label: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const tile = ref.current;
    if (!tile) return;
    const measure = () => {
      const value = String(shortcutRows(tile.getBoundingClientRect().height));
      if (tile.style.getPropertyValue('--shortcut-rows') !== value) tile.style.setProperty('--shortcut-rows', value);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tile);
    return () => observer.disconnect();
  }, []);
  return <article ref={ref} className="home-shortcut" data-app={item.app} data-id={shortcutKey(item)} aria-label={'קיצור · ' + label}>{children}</article>;
}

function floatingPreview(card: HTMLElement) {
  const bounds = card.getBoundingClientRect();
  const preview = document.createElement('div');
  preview.className = 'home-shortcut-drag-preview';
  preview.setAttribute('aria-hidden', 'true');
  preview.textContent = card.getAttribute('aria-label');
  preview.style.width = `${bounds.width}px`;
  preview.style.height = `${bounds.height}px`;
  const targetIndicator = document.createElement('div');
  targetIndicator.className = 'home-shortcut-indicator';
  targetIndicator.setAttribute('aria-hidden', 'true');
  targetIndicator.hidden = true;
  document.body.append(preview, targetIndicator);
  return { preview, bounds, targetIndicator };
}

export function HomeDevices({ statuses }: { statuses?: readonly AppStatus[] }) {
  const [items, setItems] = useState(() => currentItems());
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  const signature = JSON.stringify(items.map(shortcutKey));
  const sync = useCallback(() => setItems(old => {
    const next = currentItems(old.map(shortcutKey));
    return JSON.stringify(old) === JSON.stringify(next) ? old : next;
  }), []);
  useEffect(() => {
    const storage = (event: StorageEvent) => { if (event.key === orderStorageKey || event.key === null) sync(); };
    window.addEventListener('pageshow', sync);
    window.addEventListener('focus', sync);
    window.addEventListener('storage', storage);
    const timer = window.setInterval(sync, 2000);
    return () => { clearInterval(timer); window.removeEventListener('pageshow', sync); window.removeEventListener('focus', sync); window.removeEventListener('storage', storage); };
  }, [sync]);
  const applyOrder = useCallback((order: string[]) => {
    const fresh = entries();
    if (!completeOrder(fresh, order)) {
      sync();
      setError('רשימת המכשירים השתנתה. נסו לסדר שוב.');
      return;
    }
    if (!saveOrder(order)) {
      setError('לא ניתן לשמור את סדר הקיצורים. בדקו את הגדרות האחסון.');
      return;
    }
    setError('');
    setItems(orderShortcuts(fresh, order));
  }, [sync]);
  useEffect(() => {
    if (!editing || !grid.current) return;
    // Defer changes until drop; never clone or manipulate the actual iframe.
    const binding = bindPointerReorder(grid.current, {
      cardSelector: '.home-shortcut',
      enabled: (_card, origin) => !!origin.closest('.home-shortcut-grip'),
      floatingPreview,
      deferPreview: true,
      commit: order => applyOrder(order),
    });
    return () => binding.dispose();
  }, [editing, signature, applyOrder]);
  useEffect(() => { if (items.length < 2) setEditing(false); }, [items.length]);
  function remove(item: Entry) {
    if (!setShortcut(item.port, item.id, false)) {
      setError('לא ניתן להסיר את הקיצור. בדקו את הגדרות האחסון.');
      return;
    }
    const next = orderShortcuts(entries(), items.map(shortcutKey));
    setItems(next);
    setError(saveOrder(next.map(shortcutKey)) ? '' : 'הקיצור הוסר, אך לא ניתן לעדכן את הסדר השמור.');
  }
  return <><div className="home-shortcut-heading"><div><h2>המכשירים שלי</h2><p>שליטה מהירה · בלי לעבור בין אפליקציות</p></div>
      <div className="home-shortcut-actions">{items.length > 0 && <span className="home-shortcut-count">{items.length} קיצורים</span>}
        {items.length > 1 && <button type="button" className="button" aria-pressed={editing} onClick={() => setEditing(value => !value)}>{editing ? 'סיום סידור' : 'סידור קיצורים'}</button>}</div></div>
    {editing && <p className="home-shortcut-hint">לחצו והחזיקו בידית, וגררו לכרטיס אחר. ניתן גם להשתמש בחיצי הסידור. הסדר נשמר אוטומטית.</p>}
    {!items.length && <div className="home-shortcut-empty"><strong>הבית שלכם, בלחיצה אחת</strong><p>פתחו אפליקציה ובחרו בהגדרות שלה את המכשירים שיופיעו כאן.</p></div>}
    <div ref={grid} className="home-shortcut-grid" data-packed="true" data-editing={editing ? 'true' : undefined}>{items.map((item, index) => {
      const app = apps[item.app];
      if (!app) return null;
      const key = shortcutKey(item);
      const url = new URL(app.page, `http://127.0.0.1:${item.port}`);
      url.searchParams.set('homeShortcut', item.id);
      url.searchParams.set('shortcutParent', location.origin);
      const status = statuses?.find(row => row.id === item.app);
      const available = status && ['ready', 'degraded'].includes(status.status) && status.port === item.port;
      return <ShortcutTile item={item} label={app.label} key={key}>
        <header><span>{app.label}</span><div>{editing ? <>
          <span className="home-shortcut-grip" aria-hidden="true" title="לחיצה ממושכת וגרירה"><svg viewBox="0 0 24 24"><path d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01" strokeWidth="3"/></svg></span>
          <button type="button" disabled={index === 0} onClick={() => applyOrder(moveShortcut(items.map(shortcutKey), key, -1))} aria-label={'הקדמת קיצור של ' + app.label} title="הקדמת הקיצור"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg></button>
          <button type="button" disabled={index === items.length - 1} onClick={() => applyOrder(moveShortcut(items.map(shortcutKey), key, 1))} aria-label={'דחיית קיצור של ' + app.label} title="העברת הקיצור בהמשך"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
        </> : <><a href={item.app === 'camera' ? app.page : '/apps/' + item.app} aria-label={'פתיחת ' + app.label} title="פתיחת האפליקציה"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5H19V16M19 5 5 19"/></svg></a>
          <button type="button" onClick={() => remove(item)} aria-label={'הסרת קיצור של ' + app.label} title="הסרת הקיצור בלבד"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></>}</div></header>
        {available ? <DeviceFrame url={url} item={item} label={app.label} editing={editing} /> :
          <p className="home-shortcut-unavailable" role="status">{status ? labels[status.status] : 'בודק זמינות השירות…'}</p>}
      </ShortcutTile>;
    })}</div>{error && <p role="alert">{error}</p>}</>;
}
