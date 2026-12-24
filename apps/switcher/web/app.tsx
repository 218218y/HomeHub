import { ShortcutCard, ShortcutSurface } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useEffect, useState } from 'react';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { jsonObject, viewOnlyPage } from '../../../shared/ui/react/device-client.ts';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import { freshnessLabel, useDeviceFeed, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { api, connect, mount, result, snapshot, type Device } from './contracts.ts';
import { DeviceCard, SwitchShortcut } from './DeviceCard.tsx';
import { endpoint, resultText, showState } from './format.ts';
import { PanelDialog, type Panel } from './PanelDialog.tsx';
import { useDeviceDetails } from './useDeviceDetails.ts';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const filters = { all: 'הכול', on: 'פעילים', favorite: 'מועדפים' };
type Filter = keyof typeof filters;
const filterOk = (value: unknown): value is Filter => typeof value === 'string' && Object.hasOwn(filters, value);
const noDevices: never[] = [];

export function App() {
  const shortcut = shortcutMode();
  const feed = useDeviceFeed(connect, snapshot, 16000);
  const connected = feed.freshness === 'current';
  const devices = feed.value?.devices ?? noDevices;
  const alerts = feed.value?.alerts ?? [];
  const operation = useOperation();
  const [filter, setFilter] = useState<Filter>(() => {
    try {
      const saved = localStorage.getItem('switcher-filter');
      return filterOk(saved) ? saved : 'all';
    } catch {
      return 'all';
    }
  });
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<Panel>();
  const { theme, setTheme } = useTheme();
  const readonly = Boolean(mount);
  usePageRole();
  const viewOnly = viewOnlyPage();
  const summaryFailed = useDeviceDetails(devices, connected, !shortcut);
  useEffect(() => {
    if (!shortcut)
      try {
        localStorage.setItem('switcher-filter', filter);
      } catch {
        /* The choice still applies in this page. */
      }
  }, [filter, shortcut]);
  const available = connected ? devices.filter(device => device.online) : [];
  const measured = available.filter(device => device.watts !== null);
  const term = query.trim().toLocaleLowerCase('he-IL');
  const shown = devices.filter(
    device =>
      [device.alias, device.name, device.room].some(item => item.toLocaleLowerCase('he-IL').includes(term)) &&
      (filter === 'all' ||
        (filter === 'on' && connected && device.online && device.state === 'on') ||
        (filter === 'favorite' && device.favorite)),
  );
  function power(device: Device, on: boolean, minutes?: number) {
    return operation.perform(
      () => api(endpoint(device, 'power'), result, 'POST', { on, minutes }),
      resultText,
      reply => (reply.outcome?.state ?? reply.result) !== 'verified',
    );
  }
  function refresh(id: string) {
    void operation.perform(
      () => api(`devices/${id}/state`, jsonObject),
      value => 'מצב שנקרא מהמכשיר · ' + showState(value.state),
    );
  }
  if (shortcut) {
    const device = devices.find(item => item.id === shortcut);
    if (!device) return <ShortcutCard name="Switcher" state={feed.value ? 'המכשיר אינו זמין' : 'טוען…'} />;
    return (
      <ShortcutSurface>
        <SwitchShortcut
          device={device}
          connected={connected}
          viewOnly={viewOnly}
          operation={operation}
          power={on => void power(device, on)}
        />
      </ShortcutSurface>
    );
  }
  return (
    <>
      <AppHeader
        title="Switcher"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        subtitle={
          <p className="service" data-connected={connected} role="status">
            {connected && feed.value?.discovery !== 'listening' ? 'ממתין לגילוי' : freshnessLabel(feed)}
          </p>
        }
      >
        <div className="header-tools" role="group" aria-label="חיפוש ופעולות מכשירים">
          <label className="header-search">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="m16 16 5 5" />
            </svg>
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              type="search"
              aria-label="חיפוש מכשיר או חדר"
              placeholder="חיפוש מכשיר או חדר"
            />
          </label>
          <button type="button" onClick={() => setPanel({ kind: 'calendar' })}>
            לוח תזמוני מכשירים
          </button>
          <button type="button" onClick={() => setPanel({ kind: 'alerts' })}>
            התראות{alerts.length ? ' (' + alerts.length + ')' : ''}
          </button>
        </div>
      </AppHeader>
      <main className="frame">
        <ViewOnlyNote />
        <div className="device-summary">
          <dl className="metrics">
            <div>
              <dt>מכשירים</dt>
              <dd>{connected ? devices.length : '—'}</dd>
            </div>
            <div>
              <dt>פעילים</dt>
              <dd>{connected ? available.filter(device => device.state === 'on').length : '—'}</dd>
            </div>
            <div>
              <dt>לא זמינים</dt>
              <dd>{connected ? devices.length - available.length : '—'}</dd>
            </div>
            <div>
              <dt>הספק מדווח</dt>
              <dd dir="ltr">
                {measured.length ? measured.reduce((sum, device) => sum + (device.watts ?? 0), 0) + ' W' : '—'}
              </dd>
            </div>
          </dl>
          <div className="filters" role="group" aria-label="סינון מכשירים">
            {(Object.keys(filters) as Filter[]).map(id => (
              <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
                {filters[id]}
              </button>
            ))}
          </div>
        </div>
        {summaryFailed && <p role="status">רענון פרטי המכשירים נכשל. ייתכן שנתוני התזמונים והכיבוי האוטומטי ישנים.</p>}
        <section className="work" aria-label="מכשירים">
          <div className="grid">
            {shown.map(device => (
              <DeviceCard
                key={device.id}
                device={device}
                connected={connected}
                busy={operation.busy}
                readonly={readonly}
                viewOnly={viewOnly}
                alert={alerts.some(event => event.device_id === device.id)}
                power={on => void power(device, on)}
                refresh={() => refresh(device.id)}
                favorite={() =>
                  void operation.perform(() =>
                    api(endpoint(device, 'preferences'), result, 'PATCH', { favorite: !device.favorite }),
                  )
                }
                open={kind => setPanel({ kind, id: device.id })}
              />
            ))}
          </div>
          {!shown.length && (
            <div className="empty">
              <h2>
                {!connected ? freshnessLabel(feed) : devices.length ? 'אין מכשירים בתצוגה זו' : 'ממתין לגילוי מכשירים'}
              </h2>
            </div>
          )}
        </section>
        <footer className="footer">
          <button onClick={() => setPanel({ kind: 'history' })}>יומן פעולות</button>
          <button disabled={readonly} onClick={() => setPanel({ kind: 'diagnostics' })}>
            אבחון חיבור
          </button>
          <button disabled={readonly} onClick={() => setPanel({ kind: 'backup' })}>
            גיבוי ושחזור
          </button>
        </footer>
      </main>
      {panel && (
        <PanelDialog
          panel={panel}
          show={setPanel}
          devices={devices}
          alerts={alerts}
          connected={connected}
          readonly={readonly}
          viewOnly={viewOnly}
          operation={operation}
          power={power}
          refresh={refresh}
          display={{ filter, theme }}
          restoreDisplay={display => {
            if (display.theme === 'light' || display.theme === 'dark') setTheme(display.theme);
            if (filterOk(display.filter)) setFilter(display.filter);
          }}
        />
      )}
      <NoticeStack dialog={Boolean(panel)}>
        <FloatingNotice
          kind="warning"
          message={feed.freshness === 'stale' || feed.freshness === 'unavailable' ? freshnessLabel(feed) : undefined}
        />
        <FloatingNotice kind="warning" message={feed.value?.storage_error ? 'נרשמה תקלה באחסון המקומי.' : undefined} />
        <FloatingNotice
          message={operation.notice}
          kind={operation.important ? 'warning' : 'success'}
          onDismiss={() => operation.setNotice('')}
        />
      </NoticeStack>
    </>
  );
}
