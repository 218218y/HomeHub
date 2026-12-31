import { useEffect, useState } from 'react';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { jsonObject, viewOnlyPage } from '../../../shared/ui/react/device-client.ts';
import {
  DeviceDialog,
  freshnessLabel,
  freshnessWarning,
  useDeviceFeed,
  useOperation,
  useTheme,
} from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote.tsx';
import { AutoShutdown, RunTime } from './AutoShutdown.tsx';
import { api, connect, mount, result, snapshot } from './contracts.ts';
import type { Device } from './contracts.ts';
import { Devices, filters, type Filter } from './Devices.tsx';
import { endpoint, heading, resultText, showState } from './format.ts';
import { Energy } from './Energy.tsx';
import { Icon } from './icons.tsx';
import { Log } from './Log.tsx';
import { Schedules } from './Schedules.tsx';
import { Settings } from './Settings.tsx';
import { useDeviceDetails } from './useDeviceDetails.ts';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const tabs = { devices: 'מכשירים', schedules: 'תזמונים', log: 'יומן', settings: 'הגדרות' };
type Tab = keyof typeof tabs;
const noDevices: never[] = [];
const filterOk = (value: unknown): value is Filter => typeof value === 'string' && Object.hasOwn(filters, value);

function useFilter() {
  const [filter, setFilter] = useState<Filter>(() => {
    try {
      const saved = localStorage.getItem('switcher-filter');
      return filterOk(saved) ? saved : 'all';
    } catch {
      return 'all';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('switcher-filter', filter);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
        window.dispatchEvent(new Event('homehub:preferences-changed'));
    } catch {
      /* The choice still applies in this page. */
    }
  }, [filter]);
  return { filter, setFilter };
}

export function App() {
  const feed = useDeviceFeed(connect, snapshot, 16000);
  const [tab, setTab] = useState<Tab>(() =>
    /^#schedules(?:\?|$)/.test(globalThis.location?.hash ?? '') ? 'schedules' : 'devices',
  );
  /** The device that a card sent to the schedules or to the settings. */
  const [chosen, choose] = useState<string | undefined>(
    () => globalThis.location?.hash.match(/^#schedules\?id=[^&]*&device=([A-Za-z0-9_-]{1,96})$/)?.[1],
  );
  const [dialog, setDialog] = useState<{ kind: 'timer' | 'auto' | 'energy'; id: string }>();
  const [asked, setAsked] = useState<{ id: string; on: boolean }>();
  const operation = useOperation();
  const { theme, setTheme } = useTheme();
  const { filter, setFilter } = useFilter();
  usePageRole();
  const viewOnly = viewOnlyPage();
  const devices = feed.value?.devices ?? noDevices;
  const alerts = feed.value?.alerts ?? [];
  const connected = feed.freshness === 'current';
  const summaryFailed = useDeviceDetails(devices, connected);

  function show(next: Tab, device?: string) {
    choose(device);
    setTab(next);
  }
  async function power(device: Device, on: boolean, minutes?: number) {
    setAsked({ id: device.id, on });
    await operation.perform(
      () => api(endpoint(device, 'power'), result, 'POST', { on, minutes }),
      resultText,
      reply => (reply.outcome?.state ?? reply.result) !== 'verified',
    );
    setAsked(undefined);
  }
  function refresh(id: string) {
    void operation.perform(
      () => api(`devices/${id}/state`, jsonObject),
      value => 'מצב שנקרא מהמכשיר · ' + showState(value.state),
    );
  }
  const discovering = connected && feed.value?.discovery !== 'listening';
  return (
    <>
      <AppHeader
        title="Switcher"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        subtitle={
          <span className="connection" data-online={connected} role="status">
            {discovering ? 'ממתין לגילוי' : freshnessLabel(feed)}
          </span>
        }
      >
        <nav className="app-header-tabs" aria-label="מסכי Switcher">
          {(Object.keys(tabs) as Tab[]).map(id => (
            <button type="button" key={id} aria-pressed={tab === id} onClick={() => show(id)}>
              <Icon name={id} />
              {tabs[id]}
              {id === 'log' && alerts.length > 0 && (
                <span className="waiting" aria-label={`${alerts.length} ממתינות לבדיקה`}>
                  {alerts.length}
                </span>
              )}
            </button>
          ))}
        </nav>
      </AppHeader>
      <main data-busy={connected && operation.busy}>
        <ViewOnlyNote />
        {summaryFailed && (
          <p className="old-details" role="status">
            רענון פרטי המכשירים נכשל. ייתכן שנתוני התזמונים והכיבוי האוטומטי ישנים.
          </p>
        )}
        {tab === 'devices' && (
          <Devices
            devices={devices}
            alerts={alerts}
            connected={connected}
            waiting={connected ? 'ממתין לגילוי מכשירים ברשת הביתית…' : freshnessLabel(feed)}
            busy={operation.busy}
            viewOnly={viewOnly}
            asked={asked}
            filter={filter}
            setFilter={setFilter}
            actions={{
              power: (device, on, minutes) => void power(device, on, minutes),
              refresh,
              favorite: device =>
                void operation.perform(() =>
                  api(endpoint(device, 'preferences'), result, 'PATCH', { favorite: !device.favorite }),
                ),
              open: (kind, id) =>
                kind === 'timer' || kind === 'auto' || kind === 'energy' ? setDialog({ kind, id }) : show(kind, id),
            }}
          />
        )}
        {tab === 'schedules' && (
          <Schedules
            devices={devices}
            shown={chosen}
            show={choose}
            connected={connected}
            viewOnly={viewOnly}
            operation={operation}
          />
        )}
        {tab === 'log' && (
          <Log alerts={alerts} connected={connected} viewOnly={viewOnly} operation={operation} refresh={refresh} />
        )}
        {tab === 'settings' && (
          <Settings
            devices={devices}
            named={chosen}
            connected={connected}
            viewOnly={viewOnly}
            operation={operation}
            display={{ filter, theme }}
            restoreDisplay={display => {
              if (display.theme === 'light' || display.theme === 'dark') setTheme(display.theme);
              if (filterOk(display.filter)) setFilter(display.filter);
            }}
          />
        )}
      </main>
      {dialog && (
        <TimeDialog
          kind={dialog.kind}
          device={devices.find(device => device.id === dialog.id)}
          connected={connected}
          viewOnly={viewOnly}
          operation={operation}
          start={async (device, minutes) => {
            setDialog(undefined);
            await power(device, true, minutes);
          }}
          close={() => setDialog(undefined)}
        />
      )}
      <NoticeStack dialog={Boolean(dialog)}>
        <FloatingNotice kind="warning" message={freshnessWarning(feed)} />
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

/** How long a device works: once, for a boiler that is turned on now, or after every start of a plug. */
function TimeDialog({
  kind,
  device,
  connected,
  viewOnly,
  operation,
  start,
  close,
}: {
  kind: 'timer' | 'auto' | 'energy';
  device: Device | undefined;
  connected: boolean;
  viewOnly: boolean;
  operation: ReturnType<typeof useOperation>;
  start: (device: Device, minutes: number) => Promise<void>;
  close: () => void;
}) {
  const { ask, confirmation } = useConfirmation();
  const [minutes, setMinutes] = useState(30);
  if (!device) return null;
  if (kind === 'energy') return <Energy key={device.id} device={device} close={close} />;
  const reachable = connected && device.online;
  return (
    <DeviceDialog
      title={(kind === 'auto' ? 'כיבוי אוטומטי' : 'הפעלה עם טיימר') + ' · ' + heading(device)}
      close={close}
    >
      {kind === 'auto' ? (
        <AutoShutdown device={device} connected={reachable} writable={!viewOnly} operation={operation} ask={ask} />
      ) : (
        <form
          className="run-time"
          onSubmit={event => {
            event.preventDefault();
            void start(device, minutes);
          }}
        >
          <p>המכשיר יופעל עכשיו, וייכבה בעצמו בסוף הזמן.</p>
          <RunTime
            name="משך ההפעלה בדקות"
            max={180}
            choices={[30, 60, 120, 180]}
            minutes={minutes}
            setMinutes={setMinutes}
            disabled={!reachable || viewOnly}
          />
          <button className="primary" disabled={viewOnly || !reachable || device.busy || operation.busy}>
            הפעלה עם טיימר
          </button>
        </form>
      )}
      {confirmation}
    </DeviceDialog>
  );
}
