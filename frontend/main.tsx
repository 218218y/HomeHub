import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, CalendarClock, CirclePower, Download, Fan, LayoutGrid, List, Moon, Plus, Power, Radar, RefreshCw, Search, Settings2, Snowflake, Sun, Upload, Wind, X, Zap } from 'lucide-react';
import { api, clock, status, type Action, type Device, type Diagnostic, type Display, type Group, type Overview, type Result, type Schedule } from './api';
import { DeviceCard, DeviceControl, Modal } from './Controls';
import { ActionFields, ScheduleEditor, Schedules } from './Schedules';
import './style.css';

const defaultDisplay: Display = { theme: 'system', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null };
const empty: Overview = { devices: [], schedules: [], groups: [], display: defaultDisplay, discovery: null };
const pages = { devices: 'מזגנים', schedules: 'תזמונים', groups: 'תרחישים', settings: 'הגדרות' } as const;
type Page = keyof typeof pages;

function initialPage(): Page {
  const key = location.hash.slice(1);
  return Object.hasOwn(pages, key) ? key as Page : 'devices';
}

function App() {
  const [data, setData] = useState(empty);
  const [connected, setConnected] = useState(false);
  const [page, setPage] = useState<Page>(initialPage);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [activeDevice, setActiveDevice] = useState<string | null>(null);
  const [scheduleDevice, setScheduleDevice] = useState('');
  const [editor, setEditor] = useState<Partial<Schedule> | null>(null);
  const [groupEditor, setGroupEditor] = useState<Partial<Group> | null>(null);
  const [pending, setPending] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [report, setReport] = useState<{ rows: Result[]; actions: Record<string, Action>; group?: string } | null>(null);
  const [confirm, setConfirm] = useState<{ text: string; run: () => void } | null>(null);
  const drag = useRef<string | null>(null);
  const pendingIds = useRef(new Set<string>());
  const refresh = () => api<Overview>('/overview').then(setData);

  useEffect(() => {
    let closed = false;
    let socket: WebSocket;
    let delay = 800;
    let timer = 0;
    const connect = () => {
      if (closed) return;
      socket = new WebSocket(`ws://${location.host}/api/events`);
      socket.onmessage = e => {
        if (closed) return;
        setData(JSON.parse(e.data));
        setConnected(true);
        delay = 800;
      };
      socket.onclose = () => {
        if (closed) return;
        setConnected(false);
        timer = window.setTimeout(async () => {
          await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(4000) }).catch(() => undefined);
          connect();
        }, delay);
        delay = Math.min(10_000, delay * 2);
      };
    };
    void refresh().then(() => { if (!closed) setConnected(true); }).catch(() => undefined);
    connect();
    const navigate = () => setPage(initialPage());
    window.addEventListener('hashchange', navigate);
    return () => {
      closed = true;
      socket?.close();
      clearTimeout(timer);
      window.removeEventListener('hashchange', navigate);
    };
  }, []);

  useEffect(() => { document.documentElement.dataset.theme = data.display.theme; }, [data.display.theme]);
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(''), 4200);
    return () => window.clearTimeout(timer);
  }, [message]);

  function navigate(next: Page) {
    setPage(next);
    location.hash = next;
    window.scrollTo(0, 0);
  }
  function fail(error: unknown) { setFailure(error instanceof Error ? error.message : 'הפעולה לא הושלמה'); }
  async function mutate(path: string, method: string, body?: unknown) {
    try { const result = await api(path, method, body); await refresh(); return result; }
    catch (error) { fail(error); throw error; }
  }
  function changeDisplay(patch: Partial<Display>) {
    const display = { ...data.display, ...patch };
    setData(previous => ({ ...previous, display }));
    void mutate('/display', 'PUT', display).catch(() => void refresh().catch(fail));
  }
  async function scan(ip?: string) {
    setScanning(true);
    try {
      const result = await api<{ count: number }>('/discovery', 'POST', ip ? { ip } : {});
      await refresh();
      setMessage(result.count ? `התקבלה תשובה מ־${result.count} מזגנים` : 'לא התקבלה תשובה בחיפוש הזה');
    } catch (error) { fail(error); }
    finally { setScanning(false); }
  }
  async function command(id: string, action: Action) {
    if (pendingIds.current.has(id)) return;
    pendingIds.current.add(id);
    setPending([...pendingIds.current]);
    try {
      const result = await api<Result>(`/devices/${id}/state`, 'PATCH', action);
      setFeedback(previous => ({ ...previous, [id]: status[result.status] || result.status }));
      if (result.status === 'verified') setMessage(status.verified);
      else setFailure(status[result.status] || 'הפקודה לא הושלמה');
    } catch (error) { setFeedback(previous => ({ ...previous, [id]: 'הפקודה לא הושלמה' })); fail(error); }
    finally { pendingIds.current.delete(id); setPending([...pendingIds.current]); }
  }
  async function execute(actions: Record<string, Action>, group?: string, only?: string[]) {
    const requested = only || Object.keys(actions);
    if (!requested.length || requested.some(id => pendingIds.current.has(id))) return;
    requested.forEach(id => pendingIds.current.add(id));
    setPending([...pendingIds.current]);
    try {
      const rows = group ? await api<Result[]>(`/groups/${group}/execute`, 'POST', only) :
        await api<Result[]>('/power', 'POST', { name: 'פעולה קבוצתית', actions: Object.fromEntries(requested.map(id => [id, actions[id]])) });
      setReport(previous => ({ rows: only && previous ? previous.rows.map(row => rows.find(r => r.device === row.device) || row) : rows, actions, group }));
    } catch (error) { fail(error); }
    finally { requested.forEach(id => pendingIds.current.delete(id)); setPending([...pendingIds.current]); }
  }
  const order = [...new Set([...data.display.order, ...data.devices.map(d => d.id)])];
  function reorder(id: string, to: string) {
    if (id === to) return;
    const target = order.indexOf(to);
    if (target < 0) return;
    const next = order.filter(item => item !== id);
    next.splice(target, 0, id);
    changeDisplay({ order: next });
  }
  const online = data.devices.filter(d => d.online);
  const on = online.filter(d => d.state.power === 1);
  const off = online.filter(d => d.state.power === 0);
  const selected = data.devices.find(d => d.id === activeDevice);
  const sorted = [...data.devices].sort((a, b) => {
    const base = order.indexOf(a.id) - order.indexOf(b.id);
    if (data.display.sort === 'area') return (a.area || 'ת').localeCompare(b.area || 'ת', 'he') || base;
    if (data.display.sort === 'favorite') return Number(b.favorite) - Number(a.favorite) || base;
    return base;
  });
  const visible = sorted.filter(d => (filter === 'all' || (filter === 'on' && d.online && d.state.power === 1) ||
    (filter === 'off' && d.online && d.state.power === 0) || (filter === 'favorite' && d.favorite)) &&
    `${d.name} ${d.area}`.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim()));
  const roomReadings = online.flatMap(d => typeof d.state.room === 'number' ? [d.state.room] : []);
  const average = roomReadings.length ? Math.round(roomReadings.reduce((sum, n) => sum + n, 0) / roomReadings.length) : null;
  const nav = { devices: LayoutGrid, schedules: CalendarClock, groups: Zap, settings: Settings2 };
  const title = { all: 'הכול', on: 'פועלים', off: 'כבויים', favorite: 'מועדפים' };
  function powerAll(power: number) {
    const actions = Object.fromEntries(data.devices.map(d => [d.id, { power }]));
    setConfirm({ text: power ? 'להפעיל את כל המזגנים הרשומים?' : 'לכבות את כל המזגנים הרשומים?',
      run: () => { void execute(actions); } });
  }

  return <>
    <header className="topbar"><div className="shell top-inner">
      <a className="brand" href="#devices" onClick={() => navigate('devices')}><span className="logo"><Wind size={23} /></span>
        <span><strong>בקרת אקלים</strong><small dir="ltr">TADIRAN SMART CLIMATE</small></span></a>
      <nav aria-label="ניווט ראשי">{(Object.keys(pages) as Page[]).map(key => { const Icon = nav[key]; return <a key={key}
        href={`#${key}`} aria-current={page === key ? 'page' : undefined} onClick={e => { e.preventDefault(); navigate(key); }}><Icon size={17} />{pages[key]}</a>; })}</nav>
      <div className="utility"><button className="icon-button" aria-label="החלפת ערכת נושא" title="החלפת ערכת נושא"
        onClick={() => { const dark = data.display.theme === 'dark' || (data.display.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches); changeDisplay({ theme: dark ? 'light' : 'dark' }); }}>
        {data.display.theme === 'dark' ? <Sun size={20} /> : <Moon size={19} />}</button>
        <a href="http://127.0.0.1:38732/" className="home-link"><ArrowRight size={16} /><span>דף הבית</span></a></div>
    </div></header>
    <main className="shell main">
      {!connected && <div className="notice" role="status"><RefreshCw size={18} />מתחבר לשירות בקרת האקלים…</div>}
      {page === 'devices' && <>
        <section className="hero">
          <div className="hero-copy">
            <span className="connection"><i className={connected ? 'live-dot' : 'offline-dot'} />{connected ? 'בקרה ברשת המקומית' : 'ממתין לשירות המקומי'}</span>
            <h1>בקרת מזגנים</h1>
            <p>שליטה ותזמונים למזגני תדיראן.</p>
            <div className="metrics">
              <span><strong>{data.devices.length}</strong><small>מזגנים</small></span>
              <span><strong>{on.length}</strong><small>פועלים</small></span>
              <span><strong>{off.length}</strong><small>כבויים</small></span>
              {online.length !== data.devices.length && <span><strong>{data.devices.length - online.length}</strong><small>לא זמינים</small></span>}
            </div>
          </div>
          <div className="hero-art">
            <div className="orb"><div className="orb-face"><Wind size={24} /><strong><bdi>{average === null ? '—' : `${average}°`}</bdi></strong><small>ממוצע בחדרים</small></div></div>
          </div>
        </section>
        <section className="device-section">
          <div className="section-heading"><div><h2>המזגנים שלי</h2><p>{data.discovery ? `גילוי אחרון · ${clock(data.discovery.time, true)}` : 'גילוי מזגנים ברשת המקומית'}</p></div>
            <div className="row-actions">
              <button className="secondary discovery" onClick={() => void scan()} disabled={scanning || !connected}><Radar size={18} />{scanning ? 'מחפש…' : 'גילוי מזגנים'}</button>
              <button className="secondary" onClick={() => powerAll(0)} disabled={!data.devices.length || !connected}><Power size={16} />כיבוי הכול</button>
              <button className="primary" onClick={() => powerAll(1)} disabled={!data.devices.length || !connected}><CirclePower size={16} />הפעלת הכול</button>
            </div></div>
          <div className="toolbar">
            <div className="segmented">{Object.entries(title).map(([key, text]) => <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{text}</button>)}</div>
            <label className="search"><Search size={17} /><input aria-label="חיפוש מזגן" placeholder="חיפוש לפי שם או אזור" value={query} onChange={e => setQuery(e.target.value)} /></label>
            <div className="segmented layout-choices"><button aria-label="תצוגת כרטיסים" aria-pressed={data.display.layout === 'cards'} onClick={() => changeDisplay({ layout: 'cards' })}><LayoutGrid size={17} /></button>
              <button aria-label="תצוגת רשימה" aria-pressed={data.display.layout === 'list'} onClick={() => changeDisplay({ layout: 'list' })}><List size={19} /></button></div>
          </div>
          {!visible.length ? <div className="empty"><Snowflake size={32} /><strong>{data.devices.length ? 'אין מזגנים שתואמים לסינון' : 'המזגנים יופיעו כאן לאחר הגילוי'}</strong>
            {!data.devices.length && <button className="secondary" onClick={() => navigate('settings')}>הוספה לפי כתובת IP</button>}</div> :
            <div className={`device-grid ${data.display.layout}`} data-size={data.display.size}>{visible.map(d => <DeviceCard key={d.id} device={d} list={data.display.layout === 'list'}
              pending={pending.includes(d.id) || !connected} power={() => void command(d.id, { power: d.state.power ? 0 : 1 })}
              favorite={() => { void mutate(`/devices/${d.id}`, 'PATCH', { name: d.name, area: d.area, favorite: !d.favorite }).catch(() => undefined); }}
              show={() => setActiveDevice(d.id)} showSchedules={() => { setScheduleDevice(d.id); navigate('schedules'); }}
              scheduling={data.schedules.filter(s => s.devices.includes(d.id))}
              reorder={data.display.sort === 'manual' ? { start: () => { drag.current = d.id; }, drop: () => { if (drag.current) reorder(drag.current, d.id); drag.current = null; },
                move: n => { const to = sorted[sorted.indexOf(d) + n]; if (to) reorder(d.id, to.id); } } : null} />)}</div>}
        </section>
      </>}
      {page === 'schedules' && <Schedules rows={data.schedules} devices={data.devices} selected={scheduleDevice} select={setScheduleDevice}
        edit={setEditor} mutate={(...args) => { void mutate(...args).catch(() => undefined); }} />}
      {page === 'groups' && <section className="interior"><div className="section-heading"><div><h1>תרחישים</h1><p>פקודות שמורות למספר מזגנים בלחיצה.</p></div>
        <button className="primary" disabled={!data.devices.length} onClick={() => setGroupEditor({})}><Plus size={18} />תרחיש חדש</button></div>
        {!data.groups.length && <div className="empty"><Zap size={30} /><strong>אין עדיין תרחישים שמורים</strong></div>}
        <div className="device-grid">{data.groups.map(group => <article className="plain-card" key={group.id}><h2>{group.name}</h2><p>{Object.keys(group.actions).length} מזגנים</p>
          <div className="row-actions"><button className="primary" disabled={Object.keys(group.actions).some(id => pending.includes(id))} onClick={() => void execute(group.actions, group.id)}>הפעלת תרחיש</button>
            <button className="secondary" onClick={() => setGroupEditor(group)}>עריכה</button>
            <button className="secondary" onClick={() => setConfirm({ text: `למחוק את ״${group.name}״?`, run: () => { void mutate(`/groups/${group.id}`, 'DELETE').catch(() => undefined); } })}>מחיקה</button></div></article>)}</div>
      </section>}
      {page === 'settings' && <Settings data={data} scanning={scanning} scan={scan} display={changeDisplay} edit={setActiveDevice} fail={fail}
        restore={backup => setConfirm({ text: 'להחליף את התזמונים, התרחישים והעדפות התצוגה בתוכן הגיבוי?', run: () => { void mutate('/backup', 'POST', backup).then(() => setMessage('הגיבוי שוחזר')).catch(() => undefined); } })}
        remove={d => setConfirm({ text: `להסיר את ״${d.name}״ מהאפליקציה? ניתן להוסיף מחדש לפי IP.`,
          run: () => { void mutate(`/devices/${d.id}`, 'DELETE').catch(() => undefined); } })} />}
    </main>
    {selected && <DeviceControl key={selected.id} d={connected ? selected : { ...selected, online: false }} pending={pending.includes(selected.id)} feedback={feedback[selected.id]} close={() => setActiveDevice(null)}
      control={action => void command(selected.id, action)} save={details => mutate(`/devices/${selected.id}`, 'PATCH', details).then(() => setMessage('פרטי המזגן נשמרו')).catch(() => undefined)} />}
    {editor && <ScheduleEditor devices={data.devices} initial={editor} preset={scheduleDevice} close={() => setEditor(null)} save={async rule => {
      await api(editor.id ? `/schedules/${editor.id}` : '/schedules', editor.id ? 'PATCH' : 'POST', rule);
      await refresh();
      setEditor(null);
      setMessage('התזמון נשמר');
    }} />}
    {groupEditor && <GroupEditor initial={groupEditor} devices={data.devices} close={() => setGroupEditor(null)} save={async group => {
      await api(groupEditor.id ? `/groups/${groupEditor.id}` : '/groups', groupEditor.id ? 'PATCH' : 'POST', group);
      await refresh(); setGroupEditor(null);
    }} />}
    {confirm && <Modal title={confirm.text} close={() => setConfirm(null)}>
      <div className="row-actions"><button className="primary" onClick={() => { confirm.run(); setConfirm(null); }}>אישור</button>
        <button className="secondary" onClick={() => setConfirm(null)}>ביטול</button></div>
    </Modal>}
    {report && <Modal title="תוצאות הפעולה" close={() => setReport(null)}>
      <div className="history-list">{report.rows.map(row => <div key={row.device}><span>{data.devices.find(d => d.id === row.device)?.name || row.device.slice(-4)}</span>
        <strong data-status={row.status}>{status[row.status] ?? row.status}</strong></div>)}</div>
      {report.rows.map(row => row.status !== 'verified').some(Boolean) && <button className="secondary" disabled={report.rows.some(row => pending.includes(row.device))}
        onClick={() => void execute(report.actions, report.group, report.rows.filter(row => row.status !== 'verified').map(row => row.device))}>ניסיון חוזר למזגנים שלא אומתו</button>}
    </Modal>}
    {message && <div className="toast" role="status">{message}</div>}
    {failure && <div className="toast error" role="alert">{failure}<button className="icon-button" aria-label="סגירת הודעה" onClick={() => setFailure('')}><X size={17} /></button></div>}
  </>;
}

function GroupEditor({ devices, initial, save, close }: { devices: Device[]; initial: Partial<Group>;
  save: (group: Omit<Group, 'id'>) => Promise<void>; close: () => void }) {
  const [name, setName] = useState(initial.name || '');
  const [actions, setActions] = useState<Record<string, Action>>(initial.actions || {});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setWorking(true); setError('');
    try { await save({ name, actions }); }
    catch (e) { setError(e instanceof Error ? e.message : 'השמירה נכשלה'); }
    finally { setWorking(false); }
  }
  return <Modal title={initial.id ? 'עריכת תרחיש' : 'תרחיש חדש'} close={close}>
    <form className="editor" onSubmit={submit}><label>שם התרחיש<input required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
      {devices.map(d => <fieldset key={d.id}><label className="check-label"><input type="checkbox" checked={Boolean(actions[d.id])} onChange={e => {
        const updated = { ...actions }; if (e.target.checked) updated[d.id] = { power: 1 }; else delete updated[d.id]; setActions(updated);
      }} />{d.name}</label>{actions[d.id] && <ActionFields action={actions[d.id]} set={action => setActions({ ...actions, [d.id]: action })} allowed={d.capabilities} />}</fieldset>)}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={working || !Object.keys(actions).length}>שמירת תרחיש</button>
    </form></Modal>;
}

function Settings({ data, display, scan, scanning, edit, fail, restore, remove }: { data: Overview; display: (value: Partial<Display>) => void;
  scan: (ip?: string) => Promise<void>; scanning: boolean; edit: (id: string) => void; remove: (d: Device) => void;
  fail: (e: unknown) => void; restore: (backup: unknown) => void }) {
  const [details, setDetails] = useState<Diagnostic | null>(null);
  const [host, setHost] = useState('');
  useEffect(() => { void api<Diagnostic>('/diagnostics').then(setDetails).catch(fail); }, []);
  function diagnostics() {
    void api<Diagnostic>('/diagnostics').then(body => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'climate-diagnostics.json'; anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }).catch(fail);
  }
  return <section className="interior"><div className="section-heading"><div><h1>הגדרות</h1><p>רשת מקומית, תצוגה וגיבויים</p></div></div>
    <div className="settings-grid"><article className="plain-card"><h2>רשת וגילוי</h2>
      <label>רשת סריקה<select value={data.display.network || ''} onChange={e => display({ network: e.target.value || null })}>
        <option value="">כל הרשתות המקומיות</option>{details?.networks.map(n => <option key={n.ip} value={n.ip}>{n.name} · {n.ip}</option>)}
      </select></label>
      <form className="inline-form" onSubmit={e => { e.preventDefault(); void scan(host); }}><label>כתובת IP של מזגן<input required dir="ltr" placeholder="192.168.1.25" value={host} onChange={e => setHost(e.target.value)} /></label>
        <button className="secondary" disabled={scanning}>הוספת מזגן</button></form>
      <button className="secondary" onClick={() => void scan()} disabled={scanning}><Radar size={17} />גילוי אוטומטי</button>
    </article><article className="plain-card"><h2>תצוגה וסידור</h2>
      <label>ערכת נושא<select value={data.display.theme} onChange={e => display({ theme: e.target.value as Display['theme'] })}><option value="system">לפי המערכת</option><option value="light">בהירה</option><option value="dark">כהה</option></select></label>
      <label>גודל כרטיסים<select value={data.display.size} onChange={e => display({ size: e.target.value as Display['size'] })}><option value="small">קטן</option><option value="normal">רגיל</option><option value="large">גדול</option></select></label>
      <label>סדר מזגנים<select value={data.display.sort} onChange={e => display({ sort: e.target.value as Display['sort'] })}><option value="manual">סידור ידני</option><option value="area">לפי אזור</option><option value="favorite">מועדפים תחילה</option></select></label>
      <button className="secondary" onClick={() => display({ ...defaultDisplay, network: data.display.network })}>איפוס העדפות תצוגה</button>
    </article><article className="plain-card"><h2>שירות מקומי וגיבוי</h2><p>{details ? `גרסה ${details.version} · שעון ישראל` : 'טוען פרטי שירות…'}</p>
      <div className="row-actions"><button className="secondary" onClick={diagnostics}><Download size={17} />דוח אבחון</button>
        <a className="secondary" href="/api/backup"><Download size={17} />ייצוא גיבוי</a>
        <label className="secondary upload"><Upload size={17} />ייבוא גיבוי<input type="file" accept="application/json,.json" onChange={async e => {
          const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
          try { restore(JSON.parse(await file.text())); } catch { fail(new Error('קובץ הגיבוי אינו תקין')); }
        }} /></label></div></article></div>
    <h2 className="history-heading">התקנים</h2><div className="schedule-rows">{data.devices.map(d => <article key={d.id} className="schedule-row">
      <Fan size={24} /><div className="schedule-copy"><strong>{d.name}</strong><p><bdi>{d.ip || 'ממתין לזיהוי'} · GREE V{d.version} · {d.firmware || '—'}</bdi></p>
        <small>{d.online ? 'מחובר' : 'לא זמין'} · {d.capabilities.length} פקדים מזוהים</small></div>
      <button className="secondary" onClick={() => edit(d.id)}>פרטים</button><button className="secondary" onClick={() => remove(d)}>הסרה</button></article>)}</div>
  </section>;
}

createRoot(document.getElementById('root')!).render(<App />);
