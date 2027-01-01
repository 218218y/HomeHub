import type { Dispatch, SetStateAction } from 'react';
import { useScheduleRequest } from '../../../shared/ui/react/schedule-link.ts';
import type { ResolvedTheme } from '../../../shared/ui/react/presentation';
import type { Reading } from '../../../shared/ui/react/usePolling';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarClock, LayoutGrid, Settings2, Snowflake, Zap } from 'lucide-react';
import { AppHeader } from '../../../shared/ui/react/AppHeader';
import { freshnessWarning } from '../../../shared/ui/react/device-ui';
import {
  api,
  decodeScan,
  mount,
  status,
  type Action,
  type Device,
  type Display,
  type Group,
  type Overview,
  type Schedule,
} from './api';
import { jsonObject, viewOnlyPage } from '../../../shared/ui/react/device-client';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote';
import { usePageRole } from '../../../shared/ui/react/usePageRole';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice';
import { DeviceControl } from './Controls';
import { Modal } from './Modal';
import { Devices, useDeviceSearch } from './Devices';
import { GroupEditor, Groups } from './Groups';
import { ScheduleEditor, Schedules } from './Schedules';
import { Settings } from './Settings';
import { useCommands, type Report } from './useCommands';
import { TimerDialog } from './UnitTimer';
import { useOverview } from './useOverview';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const pages = { devices: 'מזגנים', schedules: 'תזמונים', groups: 'תרחישים', settings: 'הגדרות' } as const;
type Page = keyof typeof pages;
const nav = { devices: LayoutGrid, schedules: CalendarClock, groups: Zap, settings: Settings2 };

function initialPage(): Page {
  const key = location.hash.slice(1).split('?')[0] ?? '';
  return Object.hasOwn(pages, key) ? (key as Page) : 'devices';
}

/** The screen that the address names. Focus follows a change that was made from inside the page. */
function usePages() {
  const [page, setPage] = useState<Page>(initialPage);
  const main = useRef<HTMLElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => {
    const navigate = () => setPage(initialPage());
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  function navigate(next: Page) {
    moveFocus.current = next !== page && Boolean(main.current?.contains(document.activeElement));
    setPage(next);
    location.hash = next;
    window.scrollTo(0, 0);
  }
  useLayoutEffect(() => {
    if (moveFocus.current) main.current?.focus({ preventScroll: true });
    moveFocus.current = false;
  }, [page]);
  return { main, page, navigate };
}

/** How many schedules did not finish well in their latest run. */
function runsToReview(history: NonNullable<Overview['history']>) {
  const seenRuns = new Set<string>();
  return history.filter(entry => {
    if (!entry.schedule) return false; // Manual commands are not failed scheduled executions.
    const key = entry.schedule + '/' + entry.device;
    if (seenRuns.has(key)) return false;
    seenRuns.add(key);
    return ['unverified', 'clean_reverted', 'offline', 'missed', 'conflict', 'unknown', 'unsupported'].includes(
      entry.status,
    );
  }).length;
}

export function App() {
  usePageRole();
  const [activeDevice, setActiveDevice] = useState<string | null>(null);
  const [timerDevice, setTimerDevice] = useState<string | null>(null);
  const { scheduleQuery, resetScheduleRequest } = useScheduleRequest();
  const [scheduleDevice, setScheduleDevice] = useState('');
  const [editor, setEditor] = useState<Partial<Schedule> | null>(null);
  const [groupEditor, setGroupEditor] = useState<Partial<Group> | null>(null);
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [confirm, setConfirm] = useState<{ text: string; run: () => void } | null>(null);
  const search = useDeviceSearch();
  const { main, page, navigate } = usePages();
  function fail(error: unknown) {
    setFailure(error instanceof Error ? error.message : 'הפעולה לא הושלמה');
  }
  const { data, snapshot, theme, connected, connectedNow, freshness, refresh, changeDisplay } = useOverview(fail);
  const { pending, commandWarnings, dismissWarning, report, closeReport, command, setTimer, execute } = useCommands({
    connectedNow,
    refresh,
    fail,
    setMessage,
    setFailure,
  });

  async function mutate(path: string, method: string, body?: unknown) {
    try {
      const result = await api(path, jsonObject, method, body);
      await refresh();
      return result;
    } catch (error) {
      fail(error);
      throw error;
    }
  }
  /** Saves a new item or the changes of an existing one. A failure is told by the editor that asked. */
  async function keep(path: string, id: string | undefined, body: unknown) {
    await api(id ? `${path}/${id}` : path, jsonObject, id ? 'PATCH' : 'POST', body);
    await refresh();
  }
  async function scan(ip?: string) {
    setScanning(true);
    try {
      const result = await api('/discovery', decodeScan, 'POST', ip ? { ip } : {});
      await refresh();
      setMessage(result.count ? `התקבלה תשובה מ־${result.count} מזגנים` : 'לא התקבלה תשובה בחיפוש הזה');
    } catch (error) {
      fail(error);
    } finally {
      setScanning(false);
    }
  }
  const selected = data.devices.find(d => d.id === activeDevice);
  const timed = data.devices.find(d => d.id === timerDevice);
  function powerAll(power: number) {
    const actions = Object.fromEntries(data.devices.map(d => [d.id, { power }]));
    setConfirm({
      text: power ? 'להפעיל את כל המזגנים הרשומים?' : 'לכבות את כל המזגנים הרשומים?',
      run: () => {
        void execute(actions);
      },
    });
  }

  const needsReview = runsToReview(data.history ?? []);
  return (
    <>
      <Header theme={theme} changeDisplay={changeDisplay} page={page} navigate={navigate} />
      <main className="shell main" ref={main} tabIndex={-1} aria-label={pages[page]}>
        <ViewOnlyNote />
        {page === 'devices' && !snapshot && <LoadingDevices freshness={freshness} />}
        {page === 'devices' && snapshot && (
          <Devices
            data={data}
            connected={connected}
            pending={pending}
            scanning={scanning}
            search={search}
            command={command}
            mutate={mutate}
            changeDisplay={changeDisplay}
            scan={scan}
            powerAll={powerAll}
            open={setActiveDevice}
            showSchedules={id => {
              setScheduleDevice(id);
              navigate('schedules');
            }}
            openTimer={setTimerDevice}
            addByAddress={() => navigate('settings')}
          />
        )}
        {page === 'schedules' && (
          <Schedules
            rows={data.schedules}
            history={data.history ?? []}
            devices={data.devices}
            selected={scheduleDevice}
            select={setScheduleDevice}
            readOnly={viewOnlyPage()}
            edit={setEditor}
            mutate={(...args) => {
              void mutate(...args).catch(() => undefined);
            }}
          />
        )}
        {page === 'groups' && (
          <Groups
            data={data}
            loaded={Boolean(snapshot)}
            connected={connected}
            connectionFailed={freshness === 'unavailable'}
            pending={pending}
            execute={execute}
            edit={setGroupEditor}
            remove={group =>
              setConfirm({
                text: `למחוק את ״${group.name}״?`,
                run: () => {
                  void mutate(`/groups/${group.id}`, 'DELETE').catch(() => undefined);
                },
              })
            }
          />
        )}
        {page === 'settings' && (
          <Settings
            data={data}
            scanning={scanning}
            scan={scan}
            display={changeDisplay}
            edit={setActiveDevice}
            fail={fail}
            restore={backup =>
              setConfirm({
                text: 'להחליף את התזמונים, התרחישים והעדפות התצוגה בתוכן הגיבוי?',
                run: () => {
                  void mutate('/backup', 'POST', backup)
                    .then(() => setMessage('הגיבוי שוחזר'))
                    .catch(() => undefined);
                },
              })
            }
            remove={d =>
              setConfirm({
                text: `להסיר את ״${d.name}״? תזמונים שמשויכים אליו יושהו. אפשר להוסיף אותו מחדש לפי IP.`,
                run: () => {
                  void mutate(`/devices/${d.id}`, 'DELETE').catch(() => undefined);
                },
              })
            }
          />
        )}
      </main>
      <DeviceDialogs
        selected={selected}
        timed={timed}
        scheduleOnce={power => {
          if (!timed || viewOnlyPage()) return;
          setTimerDevice(null);
          setScheduleDevice(timed.id);
          resetScheduleRequest();
          navigate('schedules');
          setEditor({
            kind: 'once',
            devices: [timed.id],
            name: (power ? 'הפעלה · ' : 'כיבוי · ') + timed.name,
            action: { power },
          });
        }}
        close={() => {
          setActiveDevice(null);
          setTimerDevice(null);
        }}
        shortcuts={data.timers}
        connected={connected}
        pending={pending}
        {...{ command, setTimer, mutate, setMessage }}
      />
      {editor && (
        <ScheduleEditor
          devices={data.devices}
          initial={editor}
          preset={scheduleDevice}
          close={() => setEditor(null)}
          save={async rule => {
            await api(
              '/schedules' + (editor.id ? '/' + editor.id : '') + scheduleQuery(rule, editor),
              jsonObject,
              editor.id ? 'PATCH' : 'POST',
              rule,
            );
            await refresh();
            resetScheduleRequest();
            setEditor(null);
            setMessage('התזמון נשמר');
          }}
        />
      )}
      {groupEditor && (
        <GroupEditor
          initial={groupEditor}
          devices={data.devices}
          close={() => setGroupEditor(null)}
          save={async group => {
            await keep('/groups', groupEditor.id, group);
            setGroupEditor(null);
          }}
        />
      )}
      {confirm && <Confirmation confirm={confirm} setConfirm={setConfirm} />}
      {report && (
        <CommandReport
          closeReport={closeReport}
          report={report}
          data={data}
          connected={connected}
          pending={pending}
          execute={execute}
        />
      )}
      <Notices
        dialog={Boolean(selected || timed || editor || groupEditor || confirm || report)}
        sending={Boolean(selected && pending.includes(selected.id))}
        freshness={freshness}
        connected={connected}
        data={data}
        page={page}
        needsReview={needsReview}
        setScheduleDevice={setScheduleDevice}
        navigate={navigate}
        message={message}
        setMessage={setMessage}
        failure={failure}
        setFailure={setFailure}
        commandWarnings={commandWarnings}
        dismissWarning={dismissWarning}
      />
    </>
  );
}

/** The full control of one unit, or its timer. */
function DeviceDialogs({
  selected,
  timed,
  scheduleOnce,
  close,
  shortcuts,
  connected,
  pending,
  command,
  setTimer,
  mutate,
  setMessage,
}: {
  selected: Device | undefined;
  timed: Device | undefined;
  scheduleOnce: (power: 0 | 1) => void;
  close: () => void;
  shortcuts: number[];
  connected: boolean;
  pending: string[];
  command: (id: string, action: Action) => Promise<void>;
  setTimer: (id: string, minutes: number) => Promise<void>;
  mutate: (path: string, method: string, body?: unknown) => Promise<unknown>;
  setMessage: (text: string) => void;
}) {
  if (selected)
    return (
      <DeviceControl
        key={selected.id}
        d={connected ? selected : { ...selected, online: false }}
        pending={pending.includes(selected.id)}
        close={close}
        control={action => void command(selected.id, action)}
        save={
          viewOnlyPage()
            ? undefined
            : details =>
                mutate(`/devices/${selected.id}`, 'PATCH', details)
                  .then(() => setMessage('פרטי המזגן נשמרו'))
                  .catch(() => undefined)
        }
      />
    );
  if (!timed) return null;
  return (
    <TimerDialog
      key={timed.id}
      device={timed}
      scheduleOnce={scheduleOnce}
      disabled={!connected || !timed.online || pending.includes(timed.id)}
      {...{ shortcuts, close, setTimer, mutate, setMessage }}
    />
  );
}

function Header({
  theme,
  changeDisplay,
  page,
  navigate,
}: {
  theme: ResolvedTheme;
  changeDisplay: ({ theme, ...patch }: Partial<Display>) => void;
  page: Page;
  navigate: (next: Page) => void;
}) {
  return (
    <AppHeader
      title="בקרת אקלים"
      home={mount ? '/' : '/home'}
      theme={theme}
      toggleTheme={() => changeDisplay({ theme: theme === 'dark' ? 'light' : 'dark' })}
    >
      <nav aria-label="ניווט ראשי">
        {(Object.keys(pages) as Page[]).map(key => {
          const Icon = nav[key];
          return (
            <a
              key={key}
              href={`#${key}`}
              aria-current={page === key ? 'page' : undefined}
              onClick={e => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                navigate(key);
              }}
            >
              <Icon size={17} />
              {pages[key]}
            </a>
          );
        })}
      </nav>
    </AppHeader>
  );
}

function CommandReport({
  closeReport,
  report,
  data,
  connected,
  pending,
  execute,
}: {
  closeReport: () => void;
  report: Report;
  data: Overview;
  connected: boolean;
  pending: string[];
  execute: (actions: Record<string, Action>, group?: Group | undefined, only?: string[] | undefined) => Promise<void>;
}) {
  return (
    <Modal title="תוצאות הפעולה" close={closeReport}>
      <div className="history-list">
        {report.rows.map(row => (
          <div key={row.device}>
            <span>{data.devices.find(d => d.id === row.device)?.name || row.device.slice(-4)}</span>
            <strong data-status={row.status}>{status[row.status] ?? row.status}</strong>
          </div>
        ))}
      </div>
      {report.rows.some(row => row.status !== 'verified' && row.outcome?.state !== 'rejected') && (
        <p className="report-note" role="note">
          כשהתוצאה לא אומתה, ייתכן שהפקודה כבר הגיעה למזגן. בדקו את מצבו לפני שליחת פקודה נוספת.
        </p>
      )}
      {/* Only a failure the service proved happened before dispatch may be sent again. */}
      {report.rows.some(row => row.outcome?.retryable) && (
        <button
          className="secondary"
          disabled={viewOnlyPage() || !connected || report.rows.some(row => pending.includes(row.device))}
          onClick={() =>
            void execute(
              report.actions,
              report.group,
              report.rows.filter(row => row.outcome?.retryable).map(row => row.device),
            )
          }
        >
          ניסיון חוזר למזגנים שלא היו זמינים
        </button>
      )}
    </Modal>
  );
}

function Notices({
  dialog,
  sending,
  freshness,
  connected,
  data,
  page,
  needsReview,
  setScheduleDevice,
  navigate,
  message,
  setMessage,
  failure,
  setFailure,
  commandWarnings,
  dismissWarning,
}: {
  dialog: boolean;
  sending: boolean;
  freshness: Reading<unknown>['freshness'];
  connected: boolean;
  data: Overview;
  page: Page;
  needsReview: number;
  setScheduleDevice: Dispatch<SetStateAction<string>>;
  navigate: (next: Page) => void;
  message: string;
  setMessage: Dispatch<SetStateAction<string>>;
  failure: string;
  setFailure: Dispatch<SetStateAction<string>>;
  commandWarnings: ReadonlyMap<string, string>;
  dismissWarning: (id: string, warning: string) => void;
}) {
  return (
    <NoticeStack dialog={dialog}>
      <FloatingNotice kind="warning" message={freshnessWarning({ freshness })} />
      <FloatingNotice
        kind="warning"
        message={
          connected && data.health && !data.health.running
            ? data.health.components.scheduler?.state === 'running'
              ? 'השירות מנסה להתאושש מתקלה ברקע.'
              : 'מנוע התזמונים אינו פעיל כרגע. השירות מנסה להפעיל אותו מחדש.'
            : undefined
        }
      />
      <FloatingNotice
        kind="warning"
        message={page === 'devices' && needsReview > 0 ? `${needsReview} ביצועי תזמון אחרונים דורשים בדיקה` : undefined}
        action={{
          label: 'לתזמונים',
          run: () => {
            setScheduleDevice('');
            navigate('schedules');
          },
        }}
      />
      <FloatingNotice message={message} onDismiss={() => setMessage('')} />
      <FloatingNotice kind="warning" message={failure} onDismiss={() => setFailure('')} />
      {/* A command warning is an explicitly owned notice. Removing its entry
          unmounts that notice, rather than relying on FloatingNotice's retained
          warning queue to interpret an empty message as an acknowledgement. */}
      {[...commandWarnings].map(([id, warning]) => {
        const source = data.devices.find(device => device.id === id)?.name || id;
        return (
          <FloatingNotice
            key={JSON.stringify([id, warning, source])}
            kind="warning"
            message={warning}
            source={source}
            onDismiss={() => dismissWarning(id, warning)}
          />
        );
      })}
      <FloatingNotice kind="pending" message={sending ? 'שולח פקודה וממתין לאימות…' : undefined} />
    </NoticeStack>
  );
}

function Confirmation({
  confirm,
  setConfirm,
}: {
  confirm: { text: string; run: () => void };
  setConfirm: Dispatch<SetStateAction<{ text: string; run: () => void } | null>>;
}) {
  return (
    <Modal title={confirm.text} close={() => setConfirm(null)}>
      <div className="row-actions">
        <button
          className="primary"
          onClick={() => {
            confirm.run();
            setConfirm(null);
          }}
        >
          אישור
        </button>
        <button className="secondary" onClick={() => setConfirm(null)}>
          ביטול
        </button>
      </div>
    </Modal>
  );
}

function LoadingDevices({ freshness }: { freshness: 'loading' | 'unavailable' | 'current' | 'refreshing' | 'stale' }) {
  return (
    <section className="device-loading" aria-label="מזגנים" role="status">
      <Snowflake size={32} aria-hidden="true" />
      <strong>{freshness === 'unavailable' ? 'לא ניתן לקרוא את רשימת המזגנים' : 'טוען את רשימת המזגנים…'}</strong>
    </section>
  );
}
