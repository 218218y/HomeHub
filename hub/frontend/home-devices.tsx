import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type KeyboardEvent } from 'react';
import {
  readShortcuts,
  setShortcut,
  readShortcutFrameHeight,
  subscribeShortcutChanges,
} from '../../shared/ui/home-shortcuts.js';
import { bindPointerReorder } from '../../shared/ui/pointer-reorder.js';
import {
  completeOrder,
  moveShortcut,
  orderShortcuts,
  orderStorageKey,
  readShortcutOrder,
  shortcutKey,
  shortcutRows,
  writeShortcutOrder,
  type ShortcutEntry,
} from './home-shortcut-order.mjs';
import { labels } from './system-client.ts';
import registry from '../../config/apps.json';
import {
  parseShortcutPorts,
  scopedShortcuts,
  shortcutAvailable,
  type ShortcutPorts,
  type ShortcutStatus,
} from './home-shortcut-source.mts';

import { DreameShortcut } from './dreame-shortcut.tsx';
import { CameraShortcutView } from './camera-shortcut.tsx';
import { cameraMediaSource } from './camera-shortcut-stream.ts';
import { createCameraGroups } from './camera-shortcut-power.tsx';
import { cameraShortcutIdentity } from './camera-shortcut-contract.mts';
import { NativeShortcut } from './native-shortcut.tsx';
import { nativeApp } from './native-shortcut-contract.mts';
import { Icon } from '../../shared/ui/react/Icon.tsx';

const apps: Record<string, { label: string; page: string; home?: { icon: string; art: string } }> = registry.apps;
const localPorts = () => parseShortcutPorts(document.documentElement.dataset.shortcutPorts ?? '');
const entries = (ports: ShortcutPorts, gateway: boolean) =>
  Object.entries(ports).flatMap(([app, port]) => readShortcuts(gateway ? app : port).map(id => ({ app, port, id })));
type Entry = ShortcutEntry;
function storedOrder() {
  try {
    return readShortcutOrder(window.localStorage);
  } catch {
    return undefined;
  }
}
function saveOrder(order: string[]) {
  try {
    return writeShortcutOrder(window.localStorage, order);
  } catch {
    return false;
  }
}
function currentItems(ports: ShortcutPorts, gateway: boolean, fallback: string[] = []) {
  return orderShortcuts(entries(ports, gateway), storedOrder() ?? fallback);
}

function DeviceFrame({ url, item, label }: { url: URL; item: Entry; label: string }) {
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
  return (
    <iframe
      ref={frame}
      loading="lazy"
      title={'שליטה מהירה · ' + label}
      src={url.href}
      style={height === undefined ? undefined : { height }}
      referrerPolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin"
    />
  );
}

function CameraTile({
  url,
  item,
  label,
  gateway,
  control,
  groups,
}: {
  url: URL;
  item: Entry;
  label: string;
  gateway: boolean;
  control: boolean;
  groups: ReturnType<typeof createCameraGroups>;
}) {
  const [useFrame, setUseFrame] = useState(false);
  if (useFrame) return <DeviceFrame url={url} item={item} label={label} />;
  const legacy = !cameraShortcutIdentity(item.id);
  if (legacy || !cameraMediaSource())
    return (
      <div className="home-shortcut-unavailable">
        <p role="status">{legacy ? 'הקיצור הזה דורש תצוגת תאימות.' : 'הדפדפן הזה דורש תצוגת תאימות לצפייה בקיצור.'}</p>
        <button className="button" type="button" onClick={() => setUseFrame(true)}>
          פתיחת תצוגת תאימות
        </button>
      </div>
    );
  return (
    <CameraShortcutView
      id={item.id}
      gateway={gateway}
      control={control}
      groups={groups}
      fallback={() => setUseFrame(true)}
    />
  );
}

function ShortcutTile({
  item,
  label,
  art,
  children,
}: {
  item: Entry;
  label: string;
  art?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const tile = ref.current;
    if (!tile) return;
    let frame: number | undefined;
    const measure = () => {
      const value = String(shortcutRows(tile.getBoundingClientRect().height));
      if (tile.style.getPropertyValue('--shortcut-rows') !== value) tile.style.setProperty('--shortcut-rows', value);
    };
    measure();
    // Changing a span can resize another tile in this grid. Commit after
    // observer delivery so those changes belong to the next layout pass.
    const observer = new ResizeObserver(() => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        measure();
      });
    });
    observer.observe(tile);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <article
      ref={ref}
      className={'home-shortcut' + (art ? ' app-' + art : '')}
      data-app={item.app}
      data-id={shortcutKey(item)}
      aria-label={'קיצור · ' + label}
    >
      {children}
    </article>
  );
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

export function HomeDevices({
  statuses,
  ports: providedPorts,
  current = true,
  control = true,
}: {
  statuses?: readonly ShortcutStatus[];
  ports?: ShortcutPorts;
  current?: boolean;
  control?: boolean;
}) {
  const gateway = providedPorts !== undefined;
  const [cameraGroups] = useState(createCameraGroups);
  const [initialPorts] = useState(localPorts);
  const ports = providedPorts ?? initialPorts;
  const [savedItems, setItems] = useState(() => currentItems(ports, gateway));
  // A permission or target change applies immediately, before effects run.
  const items = scopedShortcuts(savedItems, ports);
  const [error, setError] = useState('');
  const sortable = items.length > 1;
  const grid = useRef<HTMLDivElement>(null);
  const keyboardFocus = useRef<string | undefined>(undefined);
  const signature = JSON.stringify(items.map(shortcutKey));
  useLayoutEffect(() => {
    const key = keyboardFocus.current;
    if (!key) return;
    keyboardFocus.current = undefined;
    const tile = [...(grid.current?.children ?? [])].find(child => (child as HTMLElement).dataset.id === key);
    tile?.querySelector<HTMLElement>('header > span')?.focus({ preventScroll: true });
  }, [signature]);
  const sync = useCallback(
    () =>
      setItems(old => {
        const next = currentItems(ports, gateway, old.map(shortcutKey));
        return JSON.stringify(old) === JSON.stringify(next) ? old : next;
      }),
    [ports, gateway],
  );
  useEffect(() => {
    sync();
    const storage = (event: StorageEvent) => {
      if (event.key === orderStorageKey || event.key === null) sync();
    };
    window.addEventListener('pageshow', sync);
    window.addEventListener('focus', sync);
    window.addEventListener('storage', storage);
    const unsubscribe = subscribeShortcutChanges(sync);
    // Loopback cookies do not generate storage events across ports. HTTPS
    // selections use localStorage and are event-driven instead.
    const timer = gateway ? undefined : window.setInterval(sync, 2000);
    return () => {
      clearInterval(timer);
      unsubscribe();
      window.removeEventListener('pageshow', sync);
      window.removeEventListener('focus', sync);
      window.removeEventListener('storage', storage);
    };
  }, [sync, gateway]);
  const applyOrder = useCallback(
    (order: string[]) => {
      const fresh = entries(ports, gateway);
      if (!completeOrder(fresh, order)) {
        sync();
        setError('רשימת המכשירים השתנתה. נסו לסדר שוב.');
        return false;
      }
      if (!saveOrder(order)) {
        setError('לא ניתן לשמור את סדר הקיצורים. בדקו את הגדרות האחסון.');
        return false;
      }
      setError('');
      setItems(orderShortcuts(fresh, order));
      return true;
    },
    [sync, ports, gateway],
  );
  useEffect(() => {
    if (!sortable || !grid.current) return;
    // Defer changes until drop; never clone or manipulate the actual iframe.
    const binding = bindPointerReorder(grid.current, {
      cardSelector: '.home-shortcut',
      // The shared engine excludes interactive controls. A normal press in an
      // embedded frame belongs to that device, not to the parent dashboard.
      enabled: (_card, origin) =>
        !origin.closest('iframe, .viewer-fullscreen') &&
        !(origin.closest('.camera-shortcut-stage') && (window.visualViewport?.scale ?? 1) > 1.001),
      floatingPreview,
      deferPreview: true,
      commit: order => applyOrder(order),
    });
    return () => binding.dispose();
  }, [sortable, signature, applyOrder]);
  function keyboardOrder(event: KeyboardEvent<HTMLSpanElement>, key: string) {
    if (
      !sortable ||
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
    )
      return;
    event.preventDefault();
    const order = items.map(shortcutKey);
    const next = moveShortcut(order, key, event.key === 'ArrowUp' ? -1 : 1);
    if (next !== order) {
      keyboardFocus.current = key;
      if (!applyOrder(next)) keyboardFocus.current = undefined;
    }
  }
  function remove(item: Entry) {
    if (!setShortcut(gateway ? item.app : item.port, item.id, false)) {
      setError('לא ניתן להסיר את הקיצור. בדקו את הגדרות האחסון.');
      return;
    }
    const next = orderShortcuts(entries(ports, gateway), items.map(shortcutKey));
    setItems(next);
    setError(saveOrder(next.map(shortcutKey)) ? '' : 'הקיצור הוסר, אך לא ניתן לעדכן את הסדר השמור.');
  }
  return (
    <>
      <div className="home-shortcut-heading">
        <div>
          <h2>המכשירים שלי</h2>
          {sortable && <p>לחיצה ארוכה על הכותרת לסידור</p>}
        </div>
      </div>
      {!items.length && (
        <div className="home-shortcut-empty">
          <strong>הבית שלכם, בלחיצה אחת</strong>
          <p>פתחו אפליקציה ובחרו בהגדרות שלה את המכשירים שיופיעו כאן.</p>
        </div>
      )}
      <div ref={grid} className="home-shortcut-grid" data-packed="true" data-sortable={sortable || undefined}>
        {items.map(item => {
          const app = apps[item.app];
          if (!app) return null;
          const key = shortcutKey(item);
          const path = gateway ? '/apps/' + item.app + app.page : app.page;
          const url = new URL(path, gateway ? location.origin : `http://127.0.0.1:${item.port}`);
          url.searchParams.set('homeShortcut', item.id);
          url.searchParams.set('shortcutParent', location.origin);
          const status = statuses?.find(row => row.id === item.app);
          const available = shortcutAvailable(item, status, gateway, current);
          return (
            <ShortcutTile item={item} label={app.label} art={app.home?.art} key={key}>
              <header title={sortable ? 'לחיצה ארוכה וגרירה לסידור' : undefined}>
                <span
                  role={sortable ? 'group' : undefined}
                  tabIndex={sortable ? 0 : undefined}
                  aria-keyshortcuts={sortable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                  aria-label={sortable ? app.label + ' · לסידור באמצעות המקלדת: Alt וחץ למעלה או למטה' : undefined}
                  onKeyDown={event => keyboardOrder(event, key)}
                >
                  {app.home && (
                    <span className="shortcut-app-icon" aria-hidden="true">
                      <Icon name={app.home.icon} />
                    </span>
                  )}
                  <bdi>{app.label}</bdi>
                </span>
                <div>
                  <a
                    href={
                      gateway
                        ? status?.available
                          ? path
                          : undefined
                        : item.app === 'camera'
                          ? app.page
                          : '/apps/' + item.app
                    }
                    aria-label={'פתיחת ' + app.label}
                    title="פתיחת האפליקציה"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 5H19V16M19 5 5 19" />
                    </svg>
                  </a>
                  <button
                    type="button"
                    onClick={() => remove(item)}
                    aria-label={'הסרת קיצור של ' + app.label}
                    title="הסרת הקיצור בלבד"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="m6 6 12 12M18 6 6 18" />
                    </svg>
                  </button>
                </div>
              </header>
              {available ? (
                item.app === 'camera' ? (
                  <CameraTile
                    url={url}
                    item={item}
                    label={app.label}
                    gateway={gateway}
                    control={control}
                    groups={cameraGroups}
                  />
                ) : item.app === 'dreame' ? (
                  <DreameShortcut id={item.id} gateway={gateway} control={control} />
                ) : nativeApp(item.app) ? (
                  <NativeShortcut target={{ app: item.app, id: item.id }} gateway={gateway} control={control} />
                ) : (
                  <DeviceFrame url={url} item={item} label={app.label} />
                )
              ) : (
                <p className="home-shortcut-unavailable" role="status">
                  {!current
                    ? 'ממתין למצב שירות עדכני…'
                    : status
                      ? (labels[status.status] ?? 'מצב לא ידוע')
                      : 'בודק זמינות השירות…'}
                </p>
              )}
            </ShortcutTile>
          );
        })}
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
