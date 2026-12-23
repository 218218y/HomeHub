import { HomeShortcutSettings, ShortcutCard, ShortcutSurface } from '../../../shared/ui/react/HomeShortcuts';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import {
  CalendarClock,
  CirclePower,
  Download,
  Fan,
  LayoutGrid,
  List,
  Moon,
  Plus,
  Power,
  Radar,
  Search,
  Settings2,
  Snowflake,
  Sun,
  Upload,
  Zap,
} from 'lucide-react';
import {
  api,
  clock,
  decodeDiagnostic,
  decodeOverview,
  decodeResult,
  decodeResults,
  decodeScan,
  mount,
  status,
  unreported,
  type Action,
  type Device,
  type Diagnostic,
  type Display,
  type Group,
  type Overview,
  type Result,
  type Schedule,
} from './api';
import {
  applicationSocket,
  jsonObject,
  refusedRequest,
  viewOnlyNotice,
  viewOnlyPage,
} from '../../../shared/ui/react/device-client';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote';
import { usePageRole } from '../../../shared/ui/react/usePageRole';
import { resolvedTheme, subscribePresentation, themePreference } from '../../../shared/ui/react/presentation';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice';
import { bindPointerReorder } from '../../../shared/ui/pointer-reorder.js';
import { DeviceCard, DeviceControl, Modal } from './Controls';
import { updateCommandWarning } from './command-feedback';
import { ActionFields, ScheduleEditor, Schedules } from './Schedules';
import '../../../shared/ui/floating-notice.css';
import './style.css';

const defaultDisplay: Display = {
  theme: 'system',
  layout: 'cards',
  size: 'normal',
  sort: 'manual',
  order: [],
  network: null,
};
const empty: Overview = {
  devices: [],
  schedules: [],
  groups: [],
  display: defaultDisplay,
  discovery: null,
  health: null,
  history: [],
};
const pages = { devices: 'מזגנים', schedules: 'תזמונים', groups: 'תרחישים', settings: 'הגדרות' } as const;
const filters = { all: 'הכול', on: 'פועלים', off: 'כבויים', favorite: 'מועדפים' } as const;
const filterKey = 'homehub-climate-device-filter';
const unknownCommand = 'לא התקבלה תשובה תקינה, ולכן לא ידוע אם הפקודה הגיעה למזגן. בדקו את מצבו לפני שליחה נוספת.';
// The service sends a snapshot at least every 20 seconds. Silence for two of those
// periods means the socket is dead, whether or not the browser has noticed.
const socketSilence = 45_000;
type Filter = keyof typeof filters;
type Page = keyof typeof pages;

function initialFilter(): Filter {
  try {
    const value = localStorage.getItem(filterKey);
    if (value && Object.hasOwn(filters, value)) return value as Filter;
  } catch {
    /* Browser storage may be disabled. */
  }
  return 'all';
}

function climatePreview(card: HTMLElement) {
  const bounds = card.getBoundingClientRect();
  const preview = card.cloneNode(true) as HTMLElement;
  preview.classList.add('device-drag-preview');
  preview.inert = true;
  preview.setAttribute('aria-hidden', 'true');
  preview.style.width = `${bounds.width}px`;
  preview.style.height = `${bounds.height}px`;
  document.body.append(preview);
  return { preview, bounds };
}

function initialPage(): Page {
  const key = location.hash.slice(1);
  return Object.hasOwn(pages, key) ? (key as Page) : 'devices';
}

export function App() {
  const shortcut = shortcutMode();
  usePageRole();
  const [snapshot, setSnapshot] = useState<Overview>();
  const [pendingDisplay, setPendingDisplay] = useState<Partial<Display>>();
  const latest = useRef<Overview>(empty);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const writeId = useRef(0);
  const revision = useRef(0);
  const theme = useSyncExternalStore(subscribePresentation, resolvedTheme);
  const preference = useSyncExternalStore(subscribePresentation, themePreference);
  const display = snapshot?.display ?? defaultDisplay;
  const data: Overview = { ...(snapshot ?? empty), display: { ...display, ...pendingDisplay, theme: preference } };
  const [connected, setConnected] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);
  // For work that starts later than the render that offered it, such as a confirmation.
  const connectedNow = useRef(false);
  connectedNow.current = connected;
  const losses = useRef(0);
  const [page, setPage] = useState<Page>(initialPage);
  const [filter, setFilter] = useState<Filter>(initialFilter);
  const [proposedOrder, setProposedOrder] = useState<string[]>();
  const [query, setQuery] = useState('');
  const [activeDevice, setActiveDevice] = useState<string | null>(null);
  const [scheduleDevice, setScheduleDevice] = useState('');
  const [editor, setEditor] = useState<Partial<Schedule> | null>(null);
  const [groupEditor, setGroupEditor] = useState<Partial<Group> | null>(null);
  const [pending, setPending] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [commandWarnings, setCommandWarnings] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [report, setReport] = useState<{ rows: Result[]; actions: Record<string, Action>; group?: Group } | null>(null);
  const [confirm, setConfirm] = useState<{ text: string; run: () => void } | null>(null);
  const deviceGrid = useRef<HTMLDivElement>(null);
  const saveOrder = useRef<(ids: string[]) => void>(() => {});
  const main = useRef<HTMLElement>(null);
  const moveFocus = useRef(false);
  const pendingIds = useRef(new Set<string>());
  function accept(next: Overview) {
    revision.current++;
    latest.current = next;
    window.homeHubPresentation?.cache(next.display.theme);
    setSnapshot(next);
  }
  async function refresh() {
    const started = revision.current;
    const next = await api('/overview', decodeOverview);
    if (started !== revision.current) return false;
    accept(next);
    return true;
  }
  // Only a snapshot that was shown, on a link that has not dropped since, means connected.
  async function reconnected() {
    const before = losses.current;
    return (await refresh()) && before === losses.current;
  }

  useEffect(() => {
    let closed = false;
    let socket: WebSocket;
    let delay = 800;
    let timer = 0;
    let watchdog = 0;
    const connect = () => {
      if (closed) return;
      const current = (socket = applicationSocket(mount + '/api/events'));
      // A dead socket may not report its own close for minutes, so the retry
      // does not wait for that event.
      const lost = () => {
        if (closed || socket !== current || !current.onclose) return;
        current.onmessage = current.onclose = null;
        current.close();
        clearTimeout(watchdog);
        losses.current++;
        setConnected(false);
        setConnectionFailed(true);
        timer = window.setTimeout(async () => {
          await fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(4000) }).catch(() => undefined);
          connect();
        }, delay);
        delay = Math.min(10_000, delay * 2);
      };
      clearTimeout(watchdog);
      watchdog = window.setTimeout(lost, socketSilence);
      current.onmessage = e => {
        if (closed) return;
        try {
          accept(decodeOverview(JSON.parse(e.data)));
          setConnected(true);
          delay = 800;
          clearTimeout(watchdog);
          watchdog = window.setTimeout(lost, socketSilence);
        } catch {
          lost();
        }
      };
      current.onclose = lost;
    };
    void reconnected()
      .then(live => {
        if (live && !closed) setConnected(true);
      })
      .catch(() => {
        if (!closed) setConnectionFailed(true);
      });
    connect();
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted || closed) return;
      void reconnected()
        .then(live => {
          if (live && !closed) setConnected(true);
        })
        .catch(() => {
          if (!closed) {
            setConnected(false);
            setConnectionFailed(true);
          }
        });
    };
    const navigate = () => setPage(initialPage());
    window.addEventListener('hashchange', navigate);
    window.addEventListener('pageshow', restore);
    return () => {
      closed = true;
      socket?.close();
      clearTimeout(timer);
      clearTimeout(watchdog);
      window.removeEventListener('hashchange', navigate);
      window.removeEventListener('pageshow', restore);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- One connection for the life of the page; its state is in refs.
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
  function fail(error: unknown) {
    setFailure(error instanceof Error ? error.message : 'הפעולה לא הושלמה');
  }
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
  function changeDisplay({ theme, ...patch }: Partial<Display>) {
    if (theme) window.homeHubPresentation?.set(theme);
    if (!Object.keys(patch).length || !snapshot || !connected) return;
    if (mount) {
      // Display preferences in the gateway are presentation-only; do not
      // write the local administrator's shared /display configuration.
      setPendingDisplay(previous => ({ ...previous, ...patch }));
      return;
    }
    const id = ++writeId.current;
    setPendingDisplay(previous => ({ ...previous, ...patch }));
    writes.current = writes.current.then(async () => {
      try {
        const display = { ...latest.current.display, ...patch };
        const started = revision.current;
        await api('/display', jsonObject, 'PUT', display);
        if (started === revision.current) accept({ ...latest.current, display });
        await refresh().catch(fail);
      } catch (error) {
        fail(error);
        void refresh().catch(() => undefined);
      } finally {
        if (id === writeId.current) setPendingDisplay(undefined);
      }
    });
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
  async function command(id: string, action: Action) {
    if (pendingIds.current.has(id)) return;
    pendingIds.current.add(id);
    setPending([...pendingIds.current]);
    setMessage('');
    // Keep an unresolved command warning while a new command is in flight.
    // A verified result can resolve only the warning belonging to this device.
    try {
      const result = await api(`/devices/${id}/state`, decodeResult(id), 'PATCH', action);
      if (result.status === 'verified') {
        setCommandWarnings(previous => updateCommandWarning(previous, id));
        setMessage(status.verified);
      } else {
        setCommandWarnings(previous => updateCommandWarning(previous, id, status[result.status] || 'הפקודה לא הושלמה'));
      }
      // Another temperature step needs the setpoint from readback, even if the socket update is delayed.
      if (action.temperature !== undefined) await refresh().catch(fail);
    } catch (error) {
      const warning = refusedRequest(error) ? (error as Error).message : unknownCommand;
      setCommandWarnings(previous => updateCommandWarning(previous, id, warning));
      if (!refusedRequest(error)) void refresh().catch(() => undefined);
    } finally {
      pendingIds.current.delete(id);
      setPending([...pendingIds.current]);
    }
  }
  async function execute(actions: Record<string, Action>, group?: Group, only?: string[]) {
    const requested = only || Object.keys(actions);
    // A confirmation or a report can stay open while the connection drops.
    if (!connectedNow.current) {
      setFailure('אין כרגע חיבור לשירות, ולכן הפעולה לא נשלחה.');
      return;
    }
    if (viewOnlyPage()) {
      setFailure(viewOnlyNotice());
      return;
    }
    if (!requested.length || requested.some(id => pendingIds.current.has(id))) return;
    requested.forEach(id => pendingIds.current.add(id));
    setPending([...pendingIds.current]);
    try {
      let rows: Result[];
      try {
        rows = group
          ? await api(
              `/groups/${group.id}/execute` + (group.revision ? `?revision=${encodeURIComponent(group.revision)}` : ''),
              decodeResults(requested),
              'POST',
              only,
            )
          : await api('/power', decodeResults(requested), 'POST', {
              name: 'פעולה קבוצתית',
              actions: Object.fromEntries(requested.map(id => [id, actions[id]])),
            });
      } catch (error) {
        if (refusedRequest(error)) {
          fail(error);
          return;
        }
        rows = requested.map(unreported);
        void refresh().catch(() => undefined);
      }
      setReport(previous => ({
        rows: only && previous ? previous.rows.map(row => rows.find(r => r.device === row.device) || row) : rows,
        actions,
        group,
      }));
    } finally {
      requested.forEach(id => pendingIds.current.delete(id));
      setPending([...pendingIds.current]);
    }
  }
  const order = [...new Set([...data.display.order, ...data.devices.map(d => d.id)])];
  const selected = data.devices.find(d => d.id === activeDevice);
  const sorted = [...data.devices].sort((a, b) => {
    const base = order.indexOf(a.id) - order.indexOf(b.id);
    if (data.display.sort === 'area') return (a.area || 'ת').localeCompare(b.area || 'ת', 'he') || base;
    if (data.display.sort === 'favorite') return Number(b.favorite) - Number(a.favorite) || base;
    return base;
  });
  const visible = sorted.filter(
    d =>
      (filter === 'all' ||
        (filter === 'on' && d.online && d.state.power === 1) ||
        (filter === 'off' && d.online && d.state.power === 0) ||
        (filter === 'favorite' && d.favorite)) &&
      `${d.name} ${d.area}`.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim()),
  );
  const visibleKey = visible
    .map(d => d.id)
    .sort()
    .join(',');
  useLayoutEffect(() => {
    saveOrder.current = ids => {
      const positions = new Set(visible.map(d => d.id));
      if (ids.length !== positions.size || ids.some(id => !positions.has(id))) return;
      let next = 0;
      changeDisplay({ sort: 'manual', order: sorted.map(d => (positions.has(d.id) ? (ids[next++] ?? d.id) : d.id)) });
    };
  });
  useLayoutEffect(() => {
    const grid = deviceGrid.current;
    if (!grid || !connected) return;
    const reorder = bindPointerReorder(grid, {
      cardSelector: '.device-card',
      enabled: () => grid.children.length > 1,
      floatingPreview: climatePreview,
      previewOrder: setProposedOrder,
      commit(ids) {
        setProposedOrder(undefined);
        saveOrder.current(ids);
      },
      restore: () => setProposedOrder(undefined),
    });
    return () => reorder.dispose();
  }, [connected, page, visibleKey, data.display.layout, data.display.size]);
  function selectFilter(value: Filter) {
    setFilter(value);
    try {
      localStorage.setItem(filterKey, value);
    } catch {
      /* Filtering works without storage. */
    }
  }
  const visibleById = new Map(visible.map(device => [device.id, device]));
  const orderedCards =
    proposedOrder?.length === visible.length && proposedOrder.every(id => visibleById.has(id))
      ? proposedOrder.map(id => visibleById.get(id)!)
      : visible;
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
          <>
            <section className="device-section" aria-label="מזגנים">
              <fieldset className="toolbar device-toolbar" disabled={!snapshot || data.devices.length === 0}>
                <legend className="visually-hidden">סינון ותצוגת מזגנים</legend>
                <div className="segmented device-filters">
                  {(Object.keys(filters) as Filter[]).map(key => (
                    <button key={key} aria-pressed={filter === key} onClick={() => selectFilter(key)}>
                      {filters[key]}
                    </button>
                  ))}
                </div>
                <div className="climate-summary" role="group" aria-label="מצב כלל המזגנים">
                  {snapshot && (
                    <span>
                      <LayoutGrid size={14} aria-hidden="true" />
                      <strong>{data.devices.length}</strong> מזגנים
                    </span>
                  )}
                  {snapshot && connected && (
                    <>
                      <span>
                        <Power size={14} aria-hidden="true" />
                        <strong>{data.devices.filter(d => d.online && d.state.power === 1).length}</strong> פועלים
                      </span>
                      <span>
                        <i className="offline-dot" aria-hidden="true" />
                        <strong>{data.devices.filter(d => !d.online).length}</strong> לא זמינים
                      </span>
                    </>
                  )}
                  {!connected && (
                    <span role="status">
                      <i className="offline-dot" aria-hidden="true" />
                      ממתין לחיבור לשירות המקומי
                    </span>
                  )}
                </div>
                <div className="device-view-tools">
                  <label className="search">
                    <Search size={17} />
                    <input
                      aria-label="חיפוש מזגן"
                      placeholder="חיפוש לפי שם או אזור"
                      value={query}
                      onChange={e => setQuery(e.target.value)}
                    />
                  </label>
                  <div className="segmented layout-choices">
                    <button
                      className="with-tooltip"
                      disabled={!connected}
                      aria-label="תצוגת כרטיסים"
                      aria-pressed={data.display.layout === 'cards'}
                      onClick={() => changeDisplay({ layout: 'cards' })}
                    >
                      <LayoutGrid size={17} />
                    </button>
                    <button
                      className="with-tooltip"
                      disabled={!connected}
                      aria-label="תצוגת רשימה"
                      aria-pressed={data.display.layout === 'list'}
                      onClick={() => changeDisplay({ layout: 'list' })}
                    >
                      <List size={19} />
                    </button>
                  </div>
                </div>
              </fieldset>
              {!visible.length ? (
                <div className="empty">
                  <Snowflake size={32} />
                  <strong>
                    {data.devices.length ? 'אין מזגנים שתואמים לסינון' : 'המזגנים יופיעו כאן לאחר הגילוי'}
                  </strong>
                  {!mount && snapshot && !data.devices.length && (
                    <button className="secondary" onClick={() => navigate('settings')}>
                      הוספה לפי כתובת IP
                    </button>
                  )}
                </div>
              ) : (
                <div ref={deviceGrid} className={`device-grid ${data.display.layout}`} data-size={data.display.size}>
                  {orderedCards.map(d => (
                    <DeviceCard
                      key={d.id}
                      device={d}
                      list={data.display.layout === 'list'}
                      connected={connected}
                      pending={pending.includes(d.id)}
                      control={action => void command(d.id, action)}
                      favorite={
                        mount
                          ? undefined
                          : () => {
                              void mutate(`/devices/${d.id}`, 'PATCH', {
                                name: d.name,
                                area: d.area,
                                favorite: !d.favorite,
                              }).catch(() => undefined);
                            }
                      }
                      show={() => setActiveDevice(d.id)}
                      showSchedules={() => {
                        setScheduleDevice(d.id);
                        navigate('schedules');
                      }}
                      scheduling={data.schedules.filter(s => s.devices.includes(d.id))}
                      move={
                        connected && visible.length > 1
                          ? direction => {
                              const ids = visible.map(item => item.id);
                              const position = ids.indexOf(d.id);
                              const destination = position + direction;
                              if (destination < 0 || destination >= ids.length) return;
                              ids.splice(position, 1);
                              ids.splice(destination, 0, d.id);
                              saveOrder.current(ids);
                            }
                          : undefined
                      }
                    />
                  ))}
                </div>
              )}
              <div className="bulk-actions">
                <div className="row-actions">
                  {!mount && (
                    <button className="secondary" onClick={() => void scan()} disabled={scanning || !connected}>
                      <Radar size={18} />
                      {scanning ? 'מחפש…' : 'גילוי מזגנים'}
                    </button>
                  )}
                  <button
                    className="secondary"
                    onClick={() => powerAll(0)}
                    disabled={viewOnlyPage() || !data.devices.length || !connected}
                  >
                    <Power size={16} />
                    כיבוי הכול
                  </button>
                  <button
                    className="primary"
                    onClick={() => powerAll(1)}
                    disabled={viewOnlyPage() || !data.devices.length || !connected}
                  >
                    <CirclePower size={16} />
                    הפעלת הכול
                  </button>
                </div>
                {data.discovery && <small>גילוי אחרון · {clock(data.discovery.time, true)}</small>}
              </div>
            </section>
          </>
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
          <section className="interior">
            <div className="section-heading">
              <div>
                <h1 data-page-entry>תרחישים</h1>
                <p>פקודות שמורות למספר מזגנים בלחיצה.</p>
              </div>
              {!mount && (
                <button className="primary" disabled={!data.devices.length} onClick={() => setGroupEditor({})}>
                  <Plus size={18} />
                  תרחיש חדש
                </button>
              )}
            </div>
            {!data.groups.length && (
              <div className="empty">
                <Zap size={30} />
                <strong>
                  {snapshot
                    ? 'אין עדיין תרחישים שמורים'
                    : connectionFailed
                      ? 'לא ניתן לקרוא את התרחישים'
                      : 'טוען תרחישים…'}
                </strong>
              </div>
            )}
            <div className="device-grid">
              {data.groups.map(group => (
                <article className="plain-card" key={group.id}>
                  <h2>{group.name}</h2>
                  <p>{Object.keys(group.actions).length} מזגנים</p>
                  <div className="row-actions">
                    <button
                      className="primary"
                      disabled={
                        viewOnlyPage() || !connected || Object.keys(group.actions).some(id => pending.includes(id))
                      }
                      onClick={() => void execute(group.actions, group)}
                    >
                      הפעלת תרחיש
                    </button>
                    {!mount && (
                      <>
                        <button className="secondary" onClick={() => setGroupEditor(group)}>
                          עריכה
                        </button>
                        <button
                          className="secondary"
                          onClick={() =>
                            setConfirm({
                              text: `למחוק את ״${group.name}״?`,
                              run: () => {
                                void mutate(`/groups/${group.id}`, 'DELETE').catch(() => undefined);
                              },
                            })
                          }
                        >
                          מחיקה
                        </button>
                      </>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </section>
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
        <Modal title="תוצאות הפעולה" close={() => setReport(null)}>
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
              onDismiss={() =>
                setCommandWarnings(previous =>
                  previous.get(id) === warning ? updateCommandWarning(previous, id) : previous,
                )
              }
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

function GroupEditor({
  devices,
  initial,
  save,
  close,
}: {
  devices: Device[];
  initial: Partial<Group>;
  save: (group: Omit<Group, 'id'>) => Promise<void>;
  close: () => void;
}) {
  const [name, setName] = useState(initial.name || '');
  const [actions, setActions] = useState<Record<string, Action>>(initial.actions || {});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    setWorking(true);
    setError('');
    try {
      await save({ name, actions });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'השמירה נכשלה');
    } finally {
      setWorking(false);
    }
  }
  return (
    <Modal title={initial.id ? 'עריכת תרחיש' : 'תרחיש חדש'} close={close}>
      <form className="editor" onSubmit={submit}>
        <label>
          שם התרחיש
          <input required maxLength={80} value={name} onChange={e => setName(e.target.value)} />
        </label>
        {devices.map(d => {
          const action = actions[d.id];
          return (
            <fieldset key={d.id}>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={Boolean(action)}
                  onChange={e => {
                    const updated = { ...actions };
                    if (e.target.checked) updated[d.id] = { power: 1 };
                    else delete updated[d.id];
                    setActions(updated);
                  }}
                />
                {d.name}
              </label>
              {action && (
                <ActionFields
                  action={action}
                  set={next => setActions({ ...actions, [d.id]: next })}
                  allowed={d.capabilities}
                />
              )}
            </fieldset>
          );
        })}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={working || !Object.keys(actions).length}>
          שמירת תרחיש
        </button>
      </form>
    </Modal>
  );
}

function Settings({
  data,
  display,
  scan,
  scanning,
  edit,
  fail,
  restore,
  remove,
}: {
  data: Overview;
  display: (value: Partial<Display>) => void;
  scan: (ip?: string) => Promise<void>;
  scanning: boolean;
  edit: (id: string) => void;
  remove: (d: Device) => void;
  fail: (e: unknown) => void;
  restore: (backup: unknown) => void;
}) {
  const [details, setDetails] = useState<Diagnostic | null>(null);
  const [host, setHost] = useState('');
  useEffect(() => {
    if (!mount) void api('/diagnostics', decodeDiagnostic).then(setDetails).catch(fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Read once when the settings open.
  }, []);
  function diagnostics() {
    void api('/diagnostics', jsonObject)
      .then(body => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'climate-diagnostics.json';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      })
      .catch(fail);
  }
  if (mount)
    return (
      <section className="interior">
        <div className="section-heading">
          <div>
            <h1>הגדרות</h1>
            <p>תצוגה וקיצורים באתר</p>
          </div>
        </div>
        <div className="settings-grid">
          <article className="plain-card">
            <h2>תצוגה וסידור</h2>
            <label>
              ערכת נושא
              <select value={data.display.theme} onChange={e => display({ theme: e.target.value as Display['theme'] })}>
                <option value="system">לפי המערכת</option>
                <option value="light">בהירה</option>
                <option value="dark">כהה</option>
              </select>
            </label>
            <label>
              גודל כרטיסים
              <select value={data.display.size} onChange={e => display({ size: e.target.value as Display['size'] })}>
                <option value="small">קטן</option>
                <option value="normal">רגיל</option>
                <option value="large">גדול</option>
              </select>
            </label>
            <label>
              סדר מזגנים
              <select value={data.display.sort} onChange={e => display({ sort: e.target.value as Display['sort'] })}>
                <option value="manual">סידור ידני</option>
                <option value="area">לפי אזור</option>
                <option value="favorite">מועדפים תחילה</option>
              </select>
            </label>
          </article>
          <article className="plain-card">
            <h2>ניהול מקומי</h2>
            <p>גילוי והוספת מזגנים, אבחון רשת וגיבויים זמינים בממשק HomeHub המקומי ב־Windows.</p>
            <p role="status">
              {data.health?.running === true
                ? 'שירות בקרת האקלים פעיל'
                : data.health?.running === false
                  ? 'שירות בקרת האקלים מנסה להתאושש'
                  : 'מצב השירות טרם התקבל'}
            </p>
          </article>
        </div>
        <HomeShortcutSettings devices={data.devices} />
      </section>
    );
  return (
    <section className="interior">
      <div className="section-heading">
        <div>
          <h1>הגדרות</h1>
          <p>רשת מקומית, תצוגה וגיבויים</p>
        </div>
      </div>
      <div className="settings-grid">
        <article className="plain-card">
          <h2>רשת וגילוי</h2>
          <label>
            רשת סריקה
            <select value={data.display.network || ''} onChange={e => display({ network: e.target.value || null })}>
              <option value="">כל הרשתות המקומיות</option>
              {details?.networks.map(n => (
                <option key={n.ip} value={n.ip}>
                  {n.name} · {n.ip}
                </option>
              ))}
            </select>
          </label>
          <form
            className="inline-form"
            onSubmit={e => {
              e.preventDefault();
              void scan(host);
            }}
          >
            <label>
              כתובת IP של מזגן
              <input
                required
                dir="ltr"
                placeholder="192.168.1.25"
                value={host}
                onChange={e => setHost(e.target.value)}
              />
            </label>
            <button className="secondary" disabled={scanning}>
              הוספת מזגן
            </button>
          </form>
          <button className="secondary" onClick={() => void scan()} disabled={scanning}>
            <Radar size={17} />
            גילוי אוטומטי
          </button>
        </article>
        <article className="plain-card">
          <h2>תצוגה וסידור</h2>
          <label>
            ערכת נושא
            <select value={data.display.theme} onChange={e => display({ theme: e.target.value as Display['theme'] })}>
              <option value="system">לפי המערכת</option>
              <option value="light">בהירה</option>
              <option value="dark">כהה</option>
            </select>
          </label>
          <label>
            גודל כרטיסים
            <select value={data.display.size} onChange={e => display({ size: e.target.value as Display['size'] })}>
              <option value="small">קטן</option>
              <option value="normal">רגיל</option>
              <option value="large">גדול</option>
            </select>
          </label>
          <label>
            סדר מזגנים
            <select value={data.display.sort} onChange={e => display({ sort: e.target.value as Display['sort'] })}>
              <option value="manual">סידור ידני</option>
              <option value="area">לפי אזור</option>
              <option value="favorite">מועדפים תחילה</option>
            </select>
          </label>
          <button className="secondary" onClick={() => display({ ...defaultDisplay, network: data.display.network })}>
            איפוס העדפות תצוגה
          </button>
        </article>
        <article className="plain-card">
          <h2>שירות מקומי וגיבוי</h2>
          <p>{details ? `גרסה ${details.version} · שעון ישראל` : 'טוען פרטי שירות…'}</p>
          <div className="row-actions">
            <button className="secondary" onClick={diagnostics}>
              <Download size={17} />
              דוח אבחון
            </button>
            <a className="secondary" href={mount + '/api/backup'}>
              <Download size={17} />
              ייצוא גיבוי
            </a>
            <label className="secondary upload">
              <Upload size={17} />
              ייבוא גיבוי
              <input
                type="file"
                accept="application/json,.json"
                onChange={async e => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  try {
                    restore(JSON.parse(await file.text()));
                  } catch {
                    fail(new Error('קובץ הגיבוי אינו תקין'));
                  }
                }}
              />
            </label>
          </div>
        </article>
      </div>
      <HomeShortcutSettings devices={data.devices} />
      <h2 className="history-heading">התקנים</h2>
      <div className="schedule-rows">
        {data.devices.map(d => (
          <article key={d.id} className="schedule-row">
            <Fan size={24} />
            <div className="schedule-copy">
              <strong>{d.name}</strong>
              <p>
                <bdi>
                  {d.ip || 'ממתין לזיהוי'} · GREE V{d.version} · {d.firmware || '—'}
                </bdi>
              </p>
              <small>
                {d.online ? 'מחובר' : 'לא זמין'} · {d.capabilities.length} פקדים מזוהים
              </small>
            </div>
            <button className="secondary" onClick={() => edit(d.id)}>
              פרטים
            </button>
            <button className="secondary" onClick={() => remove(d)}>
              הסרה
            </button>
          </article>
        ))}
      </div>
    </section>
  );
}
