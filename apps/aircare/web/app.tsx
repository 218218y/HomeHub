import { useCallback, useEffect, useState } from 'react';
import type { Reading } from '../../../shared/ui/react/usePolling.ts';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { Sign } from '../../../shared/ui/react/device-screens.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import type { CommandOutcome } from '../../../shared/ui/react/device-client.ts';
import { freshnessLabel, freshnessWarning, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { api, availability, mount, outcome, overview, single, type Device } from './contracts.ts';
import { Control, type Panel } from './Control.tsx';
import { Enrollment } from './Enrollment.tsx';
import { Purifier, qualityLabels, qualityOf } from './Air.tsx';
import { Schedules } from './Schedules.tsx';
import { Settings } from './Settings.tsx';
import { signs } from './signs.ts';
import { XiaomiWizard } from './xiaomi-wizard.tsx';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const selectionKey = 'aircare.lastDevice';
const none = () => undefined;
const tabs = {
  control: ['שליטה', signs.air],
  schedules: ['תזמונים', signs.schedules],
  settings: ['הגדרות', signs.settings],
} as const;
type Tab = keyof typeof tabs;

function savedSelection() {
  try {
    return localStorage.getItem(selectionKey);
  } catch {
    return null;
  }
}

type NoticeTone = 'success' | 'info' | 'warning';
type Feedback = { message: string; tone: NoticeTone };
const pendingMessage = 'מבצע פעולה וממתין לאימות מהמטהר…';

const result = (reply: { outcome: CommandOutcome }): Feedback => ({
  tone:
    reply.outcome.state === 'verified'
      ? 'success'
      : ['uncertain', 'rejected', 'partial'].includes(reply.outcome.state)
        ? 'warning'
        : 'info',
  message: {
    verified: 'מצב המטהר אומת.',
    uncertain: 'התוצאה לא אומתה. קראו שוב את מצב המטהר.',
    rejected:
      reply.outcome.code === 'busy'
        ? 'המטהר עסוק בקריאה. נסו שוב בעוד רגע.'
        : 'הפקודה לא נשלחה. בדקו את הזמינות ואת היכולת.',
    sent: 'הפקודה נשלחה.',
    acknowledged: 'הפקודה אושרה וממתינה לאימות.',
    accepted: 'הפקודה התקבלה.',
    partial: 'הפעולה אומתה חלקית.',
  }[reply.outcome.state],
});

export function App() {
  const role = usePageRole();
  const control = role === 'control';
  const { theme, setTheme } = useTheme();
  const [epoch, setEpoch] = useState(0);
  const reload = () => setEpoch(value => value + 1);
  const [selection, setSelection] = useState(() => {
    const id = globalThis.location?.hash.match(/^#schedules\?id=[^&]*&device=([a-f0-9]{8})$/)?.[1];
    return id ?? savedSelection();
  });
  const select = useCallback((id: string | null) => {
    setSelection(id);
    try {
      if (id === null) localStorage.removeItem(selectionKey);
      else localStorage.setItem(selectionKey, id);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
        window.dispatchEvent(new Event('homehub:preferences-changed'));
    } catch {
      /* Selection still applies in this page. */
    }
  }, []);
  const [showXiaomi, setShowXiaomi] = useState(false);
  const [enroll, setEnroll] = useState<Device | 'new'>();
  const [tab, setTab] = useState<Tab>(() =>
    /^#schedules(?:\?|$)/.test(globalThis.location?.hash ?? '') ? 'schedules' : 'control',
  );
  const operation = useOperation();
  const [feedback, setFeedback] = useState<{ tone: NoticeTone; source?: string }>({ tone: 'warning' });
  const { setNotice: setOperationNotice } = operation;
  const dismissNotice = useCallback(() => setOperationNotice(''), [setOperationNotice]);
  // Keep the originating device attached to the message even if the user switches cards.
  function perform<T>(source: string | undefined, task: () => Promise<T>, describe: (value: T) => Feedback) {
    if (operation.busy) return;
    setFeedback({ tone: 'warning', source }); // Exceptions from useOperation are warnings by default.
    return operation.perform(task, value => {
      const result = describe(value);
      setFeedback({ tone: result.tone, source });
      return result.message;
    });
  }
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const changed = () => {
      setVisible(!document.hidden);
      if (!document.hidden) reload();
    };
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const path = '/devices' + (visible ? '?viewing=' + encodeURIComponent(selection ?? 'first') : '');
      const { devices } = await api(path, overview, 'GET', undefined, signal);
      return { devices, selection };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [epoch, selection, visible],
  );
  const stream = usePolling(load, 2500);
  const devices = stream.value?.devices ?? [];
  const device = devices.find(item => item.id === selection) ?? devices[0];
  const id = device?.id;
  useEffect(() => {
    // Follow the available device for polling without erasing the explicit choice on a partial list.
    if (stream.freshness === 'current' && stream.value.selection === selection && (id ?? null) !== selection) {
      setSelection(id ?? null);
    }
  }, [id, selection, stream]);
  const controllable = (field: string) =>
    control && stream.freshness === 'current' && device?.availability === 'online' && device.controls.includes(field);
  const online = stream.freshness === 'current' && device?.availability === 'online';
  function command(field: string, value: number | boolean) {
    if (!id || !controllable(field)) return;
    void perform(
      device?.name,
      async () => {
        const reply = await api('/devices/' + id + '/command', outcome, 'POST', { field, value });
        reload();
        return reply;
      },
      result,
    );
  }
  const disabled = (field: string) => operation.busy || !controllable(field);
  const panel: Panel | undefined = device && { device, stream, online, disabled, command };
  const refresh = () =>
    void perform(
      device?.name,
      async () => {
        const item = await api('/devices/' + id + '/refresh', single, 'POST');
        reload();
        return item;
      },
      item => ({
        message: availability[item.availability],
        tone: item.availability === 'online' ? 'success' : 'warning',
      }),
    );
  const remove = () =>
    void perform(
      device?.name,
      async () => {
        await api('/devices/' + id, none, 'DELETE');
        if (savedSelection() === id) select(devices.find(item => item.id !== id)?.id ?? null);
        setTab('control');
        reload();
      },
      () => ({ message: 'המטהר הוסר מ־HomeHub.', tone: 'success' }),
    );
  return (
    <>
      <AppHeader
        title="מטהר אוויר"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        subtitle={
          <span className="connection" data-online={online} role="status">
            {stream.freshness === 'current' && device ? availability[device.availability] : freshnessLabel(stream)}
          </span>
        }
      >
        <nav className="app-header-tabs" aria-label="מסכי מטהר האוויר">
          {Object.entries(tabs).map(([name, [label, sign]]) => (
            <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name as Tab)}>
              <Sign path={sign} />
              {label}
            </button>
          ))}
        </nav>
      </AppHeader>
      <main>
        {devices.length > 1 && (
          <Picker devices={devices} chosen={id} live={stream.freshness === 'current'} select={select} />
        )}
        {!device && tab !== 'settings' && (
          <NoDevice stream={stream} control={control} connect={() => setShowXiaomi(true)} />
        )}
        {panel && tab === 'control' && (
          <Control panel={panel} role={role} refresh={{ disabled: !control || operation.busy, run: refresh }} />
        )}
        {device && tab === 'schedules' && (
          <Schedules key={device.id} devices={devices} device={device} control={control} />
        )}
        {tab === 'settings' && (
          <Settings
            key={id}
            panel={panel}
            devices={devices}
            control={control}
            busy={operation.busy}
            add={() => setShowXiaomi(true)}
            reconnect={() => setShowXiaomi(true)}
            edit={() => setEnroll(device)}
            remove={remove}
          />
        )}
        {control && showXiaomi && (
          <XiaomiWizard
            close={() => setShowXiaomi(false)}
            manual={() => {
              setShowXiaomi(false);
              setEnroll('new');
            }}
            imported={deviceId => {
              if (deviceId) select(deviceId);
              setTab('control');
              reload();
            }}
          />
        )}
        {control && enroll && (
          <Enrollment
            existing={enroll === 'new' ? undefined : enroll}
            close={() => setEnroll(undefined)}
            saved={id => {
              select(id);
              setTab('control');
              setEnroll(undefined);
              setFeedback({ tone: 'success' });
              operation.setNotice('המטהר נוסף לאחר קריאה מאומתת.');
              reload();
            }}
          />
        )}
      </main>
      <NoticeStack>
        <FloatingNotice kind="warning" message={device && freshnessWarning(stream)} />
        <FloatingNotice
          message={operation.busy ? pendingMessage : operation.notice}
          kind={operation.busy ? 'pending' : feedback.tone}
          source={feedback.source}
          onDismiss={dismissNotice}
        />
      </NoticeStack>
    </>
  );
}

/** The purifiers of the house, each with the reading of its room. */
function Picker({
  devices,
  chosen,
  live,
  select,
}: {
  devices: Device[];
  chosen: string | undefined;
  live: boolean;
  select: (id: string) => void;
}) {
  return (
    <div className="picker" role="group" aria-label="בחירת מטהר">
      {devices.map(({ id, name, room, availability: reached, values }) => {
        const quality = qualityOf(values, live && reached === 'online');
        return (
          <button
            key={id}
            type="button"
            className="air"
            data-air-quality={quality}
            aria-pressed={id === chosen}
            onClick={() => select(id)}
          >
            <Purifier />
            <span>
              <bdi>{name}</bdi>
              <small>
                {room && room !== name && <bdi>{room} · </bdi>}
                {reached === 'online' ? qualityLabels[quality] : availability[reached]}
              </small>
            </span>
            <strong dir="ltr">{typeof values.pm25 === 'number' ? values.pm25 : '—'}</strong>
          </button>
        );
      })}
    </div>
  );
}

function NoDevice({
  stream,
  control,
  connect,
}: {
  stream: Reading<{ devices: Device[]; selection: string | null }>;
  control: boolean;
  connect: () => void;
}) {
  const { freshness } = stream;
  return (
    <section className="panel no-device">
      <Purifier />
      <h2>
        {freshness === 'loading'
          ? 'טוען את רשימת המטהרים…'
          : freshness === 'current'
            ? 'אין מטהרים ברשימה'
            : 'לא ניתן לקרוא את רשימת המטהרים'}
      </h2>
      {freshness === 'current' && (
        <>
          <p>יש לחבר מטהר שכבר מופיע באפליקציית Xiaomi Home.</p>
          {control && (
            <button className="primary" onClick={connect}>
              הוספת מטהר
            </button>
          )}
        </>
      )}
    </section>
  );
}
