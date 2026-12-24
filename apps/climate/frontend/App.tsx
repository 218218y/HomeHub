import { ShortcutCard, ShortcutSurface } from '../../../shared/ui/react/HomeShortcuts';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarClock, LayoutGrid, Moon, Settings2, Snowflake, Sun, Zap } from 'lucide-react';
import { api, decodeScan, mount, status, type Group, type Schedule } from './api';
import { jsonObject, viewOnlyPage } from '../../../shared/ui/react/device-client';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote';
import { usePageRole } from '../../../shared/ui/react/usePageRole';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice';
import { DeviceCard, DeviceControl, Modal } from './Controls';
import { Devices, useDeviceSearch } from './Devices';
import { GroupEditor, Groups } from './Groups';
import { ScheduleEditor, Schedules } from './Schedules';
import { Settings } from './Settings';
import { useCommands } from './useCommands';
import { useOverview } from './useOverview';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const pages = { devices: 'מזגנים', schedules: 'תזמונים', groups: 'תרחישים', settings: 'הגדרות' } as const;
type Page = keyof typeof pages;

function initialPage(): Page {
  const key = location.hash.slice(1);
  return Object.hasOwn(pages, key) ? (key as Page) : 'devices';
}

export function App() {
  const shortcut = shortcutMode();
  usePageRole();
  const [page, setPage] = useState<Page>(initialPage);
  const [activeDevice, setActiveDevice] = useState<string | null>(null);
  const [scheduleDevice, setScheduleDevice] = useState('');
  const [editor, setEditor] = useState<Partial<Schedule> | null>(null);
  const [groupEditor, setGroupEditor] = useState<Partial<Group> | null>(null);
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [confirm, setConfirm] = useState<{ text: string; run: () => void } | null>(null);
  const search = useDeviceSearch();
  const main = useRef<HTMLElement>(null);
  const moveFocus = useRef(false);
  function fail(error: unknown) {
    setFailure(error instanceof Error ? error.message : 'הפעולה לא הושלמה');
  }
  const { data, snapshot, theme, connected, connectedNow, connectionFailed, refresh, changeDisplay } =
    useOverview(fail);
  const { pending, commandWarnings, dismissWarning, report, closeReport, command, execute } = useCommands({
    connectedNow,
    refresh,
    fail,
    setMessage,
    setFailure,
  });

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
  const nav = { devices: LayoutGrid, schedules: CalendarClock, groups: Zap, settings: Settings2 };
  function powerAll(power: number) {
    const actions = Object.fromEntries(data.devices.map(d => [d.id, { power }]));
    setConfirm({
      text: power ? 'להפעיל את כל המזגנים הרשומים?' : 'לכבות את כל המזגנים הרשומים?',
      run: () => {
        void execute(actions);
      },
    });
  }

  const seenRuns = new Set<string>();
  const needsReview = (data.history ?? []).filter(entry => {
    if (!entry.schedule) return false; // Manual commands are not failed scheduled executions.
    const key = entry.schedule + '/' + entry.device;
    if (seenRuns.has(key)) return false;
    seenRuns.add(key);
    return ['unverified', 'clean_reverted', 'offline', 'missed', 'conflict', 'unknown', 'unsupported'].includes(
      entry.status,
    );
  }).length;
  if (shortcut) {
    const device = data.devices.find(item => item.id === shortcut);
    if (!device) return <ShortcutCard name="מזגן" state={snapshot ? 'המכשיר אינו זמין' : 'טוען…'} />;
    const notice = commandWarnings.get(device.id) || failure || message;
    return (
      <ShortcutSurface>
        <DeviceCard
          device={device}
          list={false}
          shortcut
          connected={connected}
          pending={pending.includes(device.id)}
          control={action => void command(device.id, action)}
          scheduling={[]}
        />
        {notice && (
          <p className="shortcut-card-notice" role="status">
            {notice}
          </p>
        )}
      </ShortcutSurface>
    );
  }
  return (
    <>
      <header className="topbar">
        <div className="shell top-inner">
          <div className="brand">
            <a href={mount ? '/' : '/home'} className="home-link" aria-label="דף הבית" title="דף הבית">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" />
                <path d="M9 21v-8h6v8" />
              </svg>
            </a>
            <h1 data-page-entry>בקרת אקלים</h1>
          </div>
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
          <div className="utility">
            <button
              className="icon-button"
              aria-label="החלפת ערכת נושא"
              title="החלפת ערכת נושא"
              onClick={() => changeDisplay({ theme: theme === 'dark' ? 'light' : 'dark' })}
            >
              {theme === 'dark' ? <Sun size={20} /> : <Moon size={19} />}
            </button>
          </div>
        </div>
      </header>
      <main className="shell main" ref={main} tabIndex={-1} aria-label={pages[page]}>
        <ViewOnlyNote />
        {page === 'devices' && !snapshot && (
          <section className="device-loading" aria-label="מזגנים" role="status">
            <Snowflake size={32} aria-hidden="true" />
            <strong>{connectionFailed ? 'לא ניתן לקרוא את רשימת המזגנים' : 'טוען את רשימת המזגנים…'}</strong>
          </section>
        )}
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
            connectionFailed={connectionFailed}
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
      {selected && (
        <DeviceControl
          key={selected.id}
          d={connected ? selected : { ...selected, online: false }}
          pending={pending.includes(selected.id)}
          close={() => setActiveDevice(null)}
          control={action => void command(selected.id, action)}
          save={
            mount
              ? undefined
              : details =>
                  mutate(`/devices/${selected.id}`, 'PATCH', details)
                    .then(() => setMessage('פרטי המזגן נשמרו'))
                    .catch(() => undefined)
          }
        />
      )}
      {editor && (
        <ScheduleEditor
          devices={data.devices}
          initial={editor}
          preset={scheduleDevice}
          close={() => setEditor(null)}
          save={async rule => {
            await api(
              editor.id ? `/schedules/${editor.id}` : '/schedules',
              jsonObject,
              editor.id ? 'PATCH' : 'POST',
              rule,
            );
            await refresh();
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
            await api(
              groupEditor.id ? `/groups/${groupEditor.id}` : '/groups',
              jsonObject,
              groupEditor.id ? 'PATCH' : 'POST',
              group,
            );
            await refresh();
            setGroupEditor(null);
          }}
        />
      )}
      {confirm && (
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
      )}
      {report && (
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
      )}
      <NoticeStack dialog={Boolean(selected || editor || groupEditor || confirm || report)}>
        <FloatingNotice
          kind="warning"
          message={
            !connected && (snapshot || connectionFailed)
              ? snapshot
                ? 'החיבור נותק · מוצגים הנתונים האחרונים'
                : 'שירות בקרת האקלים אינו זמין כרגע'
              : undefined
          }
        />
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
          message={
            page === 'devices' && needsReview > 0 ? `${needsReview} ביצועי תזמון אחרונים דורשים בדיקה` : undefined
          }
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
        <FloatingNotice
          kind="pending"
          message={selected && pending.includes(selected.id) ? 'שולח פקודה וממתין לאימות…' : undefined}
        />
      </NoticeStack>
    </>
  );
}
