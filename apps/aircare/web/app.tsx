import { ShortcutCard, ShortcutSurface } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useCallback, useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { Reading } from '../../../shared/ui/react/usePolling.ts';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import type { CommandOutcome } from '../../../shared/ui/react/device-client.ts';
import { freshnessWarning, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { api, availability, mount, outcome, overview, single, type Device } from './contracts.ts';
import { DeviceSettings } from './DeviceSettings.tsx';
import { Enrollment } from './Enrollment.tsx';
import { History } from './History.tsx';
import { AirPanel, AirShortcut, ControlPanel, FilterPanel, QuickSettings } from './Panels.tsx';
import { Schedules } from './Schedules.tsx';
import { XiaomiWizard } from './xiaomi-wizard.tsx';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const selectionKey = 'aircare.lastDevice';
const none = () => undefined;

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
  const mountedRole = usePageRole();
  const mountedControl = !mount || mountedRole === 'control';
  const shortcut = shortcutMode();
  const { theme, setTheme } = useTheme();
  const [epoch, setEpoch] = useState(0);
  const reload = () => setEpoch(value => value + 1);
  const [selection, setSelection] = useState(() => shortcut ?? savedSelection());
  const select = useCallback((id: string | null) => {
    setSelection(id);
    try {
      if (id === null) localStorage.removeItem(selectionKey);
      else localStorage.setItem(selectionKey, id);
    } catch {
      /* Selection still applies in this page. */
    }
  }, []);
  const [showXiaomi, setShowXiaomi] = useState(false);
  const [enroll, setEnroll] = useState<Device | 'new'>();
  const [settings, setSettings] = useState(false);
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
  const device = shortcut
    ? devices.find(item => item.id === shortcut)
    : (devices.find(item => item.id === selection) ?? devices[0]);
  const id = device?.id;
  useEffect(() => {
    // Only a successful response for the current selection can replace it.
    if (
      !shortcut &&
      stream.freshness === 'current' &&
      stream.value.selection === selection &&
      (id ?? null) !== selection
    ) {
      select(id ?? null);
    }
  }, [id, select, selection, shortcut, stream]);
  useEffect(() => {
    setSettings(false);
  }, [id]);
  const controllable = (field: string) =>
    mountedControl &&
    stream.freshness === 'current' &&
    device?.availability === 'online' &&
    device.controls.includes(field);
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
  const panel = device && { device, stream, online, disabled, command };
  if (shortcut) {
    if (!panel) return <ShortcutCard name="מטהר אוויר" state={stream.value ? 'המכשיר אינו זמין' : 'טוען…'} />;
    return (
      <ShortcutSurface>
        <AirShortcut panel={panel}>
          {(operation.busy || operation.notice) && (
            <p className="shortcut-card-notice" role="status">
              {operation.busy ? 'מבצע…' : operation.notice}
            </p>
          )}
        </AirShortcut>
      </ShortcutSurface>
    );
  }
  return (
    <>
      <AppHeader
        title="מטהר אוויר"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        actions={
          !mount && (
            <button
              type="button"
              className="primary add-purifier"
              disabled={operation.busy}
              onClick={() => setShowXiaomi(true)}
            >
              ＋ הוספת מטהר
            </button>
          )
        }
      >
        <div
          className="purifier-picker"
          role={devices.length > 1 ? 'group' : undefined}
          aria-label={devices.length > 1 ? 'בחירת מטהר' : undefined}
        >
          {devices.length > 1 &&
            devices.map(item => (
              <button key={item.id} type="button" aria-pressed={item.id === id} onClick={() => select(item.id)}>
                <bdi>{item.name}</bdi>
                {item.room && (
                  <small>
                    <bdi>{item.room}</bdi>
                  </small>
                )}
              </button>
            ))}
        </div>
      </AppHeader>
      <main>
        {!device && <NoDevice stream={stream} setShowXiaomi={setShowXiaomi} />}
        {panel && device && (
          <>
            <div className="dashboard">
              <div className="readings-column">
                <AirPanel panel={panel} control={mountedControl} role={mountedRole} />
                <FilterPanel values={device.values} />
                <History id={device.id} key={device.id} />
              </div>
              <div className="controls">
                <ControlPanel key={id} panel={panel} />
                <QuickSettings key={'quick-' + id} panel={panel} />
                <Schedules key={'schedules-' + device.id} device={device} control={mountedControl} />
                <section className="panel actions">
                  <button
                    disabled={!mountedControl || operation.busy}
                    onClick={() =>
                      void perform(
                        device.name,
                        async () => {
                          const item = await api('/devices/' + id + '/refresh', single, 'POST');
                          reload();
                          return item;
                        },
                        item => ({
                          message: availability[item.availability],
                          tone: item.availability === 'online' ? 'success' : 'warning',
                        }),
                      )
                    }
                  >
                    רענון מצב
                  </button>
                  <button disabled={operation.busy} onClick={() => setSettings(true)}>
                    {mount ? 'קיצורים ופרטי המטהר' : 'ניהול חיבור המטהר'}
                  </button>
                </section>
              </div>
            </div>
          </>
        )}
        {settings && device && (
          <DeviceSettings
            device={device}
            devices={devices}
            busy={operation.busy}
            close={() => setSettings(false)}
            reconnect={() => setShowXiaomi(true)}
            edit={() => setEnroll(device)}
            remove={() =>
              void perform(
                device.name,
                async () => {
                  await api('/devices/' + id, none, 'DELETE');
                  setSettings(false);
                  reload();
                },
                () => ({ message: 'המטהר הוסר מ־HomeHub.', tone: 'success' }),
              )
            }
          />
        )}
        {!mount && showXiaomi && (
          <XiaomiWizard
            close={() => setShowXiaomi(false)}
            manual={() => {
              setShowXiaomi(false);
              setEnroll('new');
            }}
            imported={deviceId => {
              if (deviceId) select(deviceId);
              reload();
            }}
          />
        )}
        {!mount && enroll && (
          <Enrollment
            existing={enroll === 'new' ? undefined : enroll}
            close={() => setEnroll(undefined)}
            saved={id => {
              select(id);
              setEnroll(undefined);
              setFeedback({ tone: 'success' });
              operation.setNotice('המטהר נוסף לאחר קריאה מאומתת.');
              reload();
            }}
          />
        )}
        <footer>שליטה מקומית · הנתונים נקראים מהמטהר</footer>
      </main>
      <NoticeStack dialog={Boolean(settings && device)}>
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

function NoDevice({
  stream,
  setShowXiaomi,
}: {
  stream: Reading<{ devices: Device[]; selection: string | null }>;
  setShowXiaomi: Dispatch<SetStateAction<boolean>>;
}) {
  return (
    <section className="panel empty">
      <h2>
        {stream.freshness === 'loading'
          ? 'טוען את רשימת המטהרים…'
          : stream.freshness === 'current'
            ? 'אין מטהרים ברשימה'
            : 'לא ניתן לקרוא את רשימת המטהרים'}
      </h2>
      {stream.freshness === 'current' && (
        <>
          <p>
            {mount ? 'יש לחבר מטהר מתוך HomeHub המקומי ב־Windows.' : 'יש לחבר מטהר שכבר מופיע באפליקציית Xiaomi Home.'}
          </p>
          {!mount && <button onClick={() => setShowXiaomi(true)}>חיבור מטהר</button>}
        </>
      )}
    </section>
  );
}
