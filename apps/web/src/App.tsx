import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  Activity, BatteryCharging, Bolt, CalendarDays, Check, ChevronDown, CircleHelp, Clock3, Droplet,
  Gauge, Globe2, House, LayoutGrid, ListOrdered, LogIn, PanelLeftClose, Pause, Play, Plug, ScanLine, Settings2,
  Square, Waves, Wind, X,
} from 'lucide-react';
import type { Bounds, Command, Device, History, MapData, Receipt, Route, Snapshot } from '../../../packages/api-contracts';
import { emptySnapshot } from '../../../packages/api-contracts';
import { translations } from '../../../packages/i18n';
import type { Language, TextKey } from '../../../packages/i18n';
import { demoHistory, demoMaps, demoSnapshot, runDemo } from './demo';
import { localizedRoom, MapView } from './MapView';
import type { Scope } from './MapView';

type Page = 'control' | 'station' | 'history' | 'settings';
type Bootstrap = { csrf: string; snapshot: Snapshot; devices: Device[] };
type Translator = (key: TextKey) => string;
const nav = [
  ['control', LayoutGrid], ['station', Plug], ['history', CalendarDays], ['settings', Settings2],
] as const;
const scopeItems = [['all', House], ['rooms', LayoutGrid], ['zone', ScanLine]] as const;
const accountRegions = [
  ['us', 'regionAmericas'], ['eu', 'regionEurope'], ['sg', 'regionAsiaPacific'], ['cn', 'regionChina'],
  ['ru', 'regionRussia'], ['kr', 'regionKorea'], ['by', 'regionBelarus'],
] as const satisfies readonly (readonly [string, TextKey])[];
const routePaths: Record<Route, string> = {
  quick: 'M4 6h17q3 0 3 3t-3 3H4 M4 23h20',
  standard: 'M4 6h17q3 0 3 3t-3 3H7q-3 0-3 3t3 3h17',
  intensive: 'M4 5h17q3 0 3 2.5T21 10H7q-3 0-3 2.5T7 15h14q3 0 3 2.5T21 20H4',
  slow: 'M4 4h18a2 2 0 0 1 0 4H6a2 2 0 0 0 0 4h16a2 2 0 0 1 0 4H6a2 2 0 0 0 0 4h18',
};
const prefix = '/api/v1';
const initialDemo = localStorage.getItem('dreame.mode') !== 'live';

async function read<T>(path: string, method = 'GET', data?: unknown, csrf?: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(prefix + path, {
    method, cache: 'no-store', signal,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf ?? '' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) throw new Error(response.status === 409 ? 'conflict' :
    response.status === 401 ? 'loginError' : response.status >= 500 ? 'unavailable' : 'commandError');
  return response.json();
}

function RobotMark() {
  return <span className="robot-mark" aria-hidden="true"><span><i/></span></span>;
}

function Modal({ t, title, children, close }: {t: Translator; title: string; children: ReactNode; close: () => void}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog className="modal" ref={ref} onCancel={event => { event.preventDefault(); close(); }} aria-labelledby="modal-title">
    <div className="modal-header"><h2 id="modal-title">{title}</h2><button className="icon-button" onClick={close} aria-label={t('close')}><X size={19}/></button></div>
    {children}
  </dialog>;
}

export function App() {
  const [lang, setLang] = useState<Language>(localStorage.getItem('dreame.lang') === 'en' ? 'en' : 'he');
  const t: Translator = key => translations[lang][key] ?? key;
  const [demo, setDemo] = useState(initialDemo);
  const [demoState, setDemoState] = useState(demoSnapshot);
  const [realState, setRealState] = useState<Snapshot>(emptySnapshot);
  const [available, setAvailable] = useState(true);
  const [devices, setDevices] = useState<Device[]>([]);
  const [csrf, setCsrf] = useState('');
  const [page, setPage] = useState<Page>('control');
  const [dialog, setDialog] = useState(false);
  const [dialogError, setDialogError] = useState<TextKey>();
  const [authBusy, setAuthBusy] = useState(false);
  const [scope, setScope] = useState<Scope>('all');
  const [rooms, setRooms] = useState<number[]>([]);
  const [zone, setZone] = useState<Bounds>();
  const [passes, setPasses] = useState(1);
  const [floor, setFloor] = useState('');
  const [geometry, setGeometry] = useState<MapData>();
  const [history, setHistory] = useState<History[]>();
  const [pending, setPending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<TextKey>();
  const [collapsed, setCollapsed] = useState(false);
  const [streamLost, setStreamLost] = useState(false);
  const commandInProgress = useRef(false);
  const stopInProgress = useRef(false);
  const noticeSequence = useRef(0);

  const snapshot = demo ? demoState : realState;
  const mapId = snapshot.maps.some(map => map.id === floor) ? floor : snapshot.activeMap ?? snapshot.maps[0]?.id ?? '';
  const revision = snapshot.maps.find(map => map.id === mapId)?.revision ?? '';
  const map = demo ? demoMaps[mapId] : geometry?.id === mapId && geometry.revision === revision ? geometry : undefined;
  const live = snapshot.live?.id === mapId ? snapshot.live : undefined;
  const onActiveMap = snapshot.activeMap === mapId;
  const canControl = (demo || (available && !streamLost)) && snapshot.connection === 'online';
  const phase = snapshot.phase;
  const inactive = phase === 'docked' || phase === 'idle';

  useEffect(() => {
    document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr';
    document.documentElement.lang = lang;
    localStorage.setItem('dreame.lang', lang);
  }, [lang]);
  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let retry: number | undefined;
    async function attach() {
      try {
        const body = await read<Bootstrap>('/session', 'GET', undefined, undefined, controller.signal);
        if (controller.signal.aborted) return;
        applySession(body);
        stream = new EventSource(prefix + '/events');
        stream.onmessage = event => { setRealState(JSON.parse(event.data)); setStreamLost(false); };
        stream.onerror = () => {
          setStreamLost(true);
          stream?.close();
          retry = window.setTimeout(() => void attach(), 2500);
        };
      } catch {
        if (controller.signal.aborted) return;
        setAvailable(false);
        retry = window.setTimeout(() => void attach(), 5000);
      }
    }
    void attach();
    return () => { controller.abort(); stream?.close(); window.clearTimeout(retry); };
  }, []);
  useEffect(() => {
    setRooms([]); setZone(undefined);
    if (demo || !mapId) return;
    const controller = new AbortController();
    read<MapData>(`/maps/${encodeURIComponent(mapId)}`, 'GET', undefined, undefined, controller.signal)
      .then(setGeometry).catch(() => { if (!controller.signal.aborted) setGeometry(undefined); });
    return () => controller.abort();
  }, [demo, mapId, revision, snapshot.device?.id]);
  useEffect(() => {
    if (page !== 'history' || demo || !snapshot.device) return;
    const controller = new AbortController();
    setHistory(undefined);
    read<History[]>('/history', 'GET', undefined, undefined, controller.signal).then(setHistory)
      .catch(() => { if (!controller.signal.aborted) setHistory([]); });
    return () => controller.abort();
  }, [page, demo, snapshot.device?.id]);
  useEffect(() => {
    if (!demo || demoState.phase !== 'cleaning') return;
    const interval = window.setInterval(() => setDemoState(current => {
      const area = (current.area ?? 0) + 1;
      const position = [158 + (area % 13) * 18, 162 + (Math.floor(area / 13) % 5) * 32];
      return { ...current, area, minutes: Math.ceil(area * 1.4), updatedAt: Date.now(),
        live: current.live && { ...current.live, robot: { x: position[0], y: position[1], angle: 0 } } };
    }), 2300);
    return () => clearInterval(interval);
  }, [demo, demoState.phase]);

  function changeMode(enabled: boolean) {
    localStorage.setItem('dreame.mode', enabled ? 'demo' : 'live');
    setDemo(enabled); setFloor(''); setNotice(undefined); setScope('all'); setRooms([]); setZone(undefined);
    setPage('control');
  }
  function applySession(session: Bootstrap) {
    setCsrf(session.csrf);
    setRealState(session.snapshot);
    setDevices(session.devices);
    setAvailable(true);
  }
  async function openConnection() {
    if (demo && (realState.device || realState.connection === 'connecting')) {
      changeMode(false);
      return;
    }
    setDialogError(undefined);
    setDialog(true);
    if (realState.connection !== 'selectDevice' || devices.length) return;
    setAuthBusy(true);
    try {
      const current = await read<Bootstrap>('/session');
      applySession(current);
      if (current.snapshot.device) {
        changeMode(false);
        setDialog(false);
      }
    } catch {
      setDialogError('unavailable');
    } finally {
      setAuthBusy(false);
    }
  }
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (authBusy) return;
    if (!available || !csrf) { setDialogError('unavailable'); return; }
    setDialogError(undefined); setAuthBusy(true);
    const data = new FormData(event.currentTarget);
    try {
      const found = await read<Device[]>('/login', 'POST', Object.fromEntries(data), csrf);
      setDevices(found);
      if (!found.length) setDialogError('noDevices');
    } catch (error) {
      if (error instanceof Error && error.message === 'conflict') {
        try {
          const current = await read<Bootstrap>('/session');
          applySession(current);
          if (current.snapshot.device) {
            changeMode(false);
            setDialog(false);
          } else if (!current.devices.length) {
            setDialogError('loginBusy');
          }
        } catch {
          setDialogError('unavailable');
        }
      } else {
        setDialogError(error instanceof Error && error.message === 'unavailable' ? 'unavailable' : 'loginError');
      }
    } finally { setAuthBusy(false); }
  }
  async function chooseDevice(device: Device) {
    setAuthBusy(true); setDialogError(undefined);
    try {
      const result = await read<Snapshot>('/device', 'POST', { id: device.id }, csrf);
      setRealState(result); changeMode(false); setDialog(false);
    } catch { setDialogError('unavailable'); }
    finally { setAuthBusy(false); }
  }
  async function disconnect() {
    if (!window.confirm(t('logoutPrompt'))) return;
    try {
      await read('/logout', 'POST', {}, csrf);
      setDevices([]); setRealState(emptySnapshot); setGeometry(undefined); changeMode(true);
    } catch { setNotice('unavailable'); }
  }
  async function command(data: Command) {
    const stop = data.kind === 'stop';
    if (!canControl || stopInProgress.current || (commandInProgress.current && !stop)) return;
    setNotice(undefined);
    if (demo) {
      setDemoState(current => runDemo(current, data));
      return;
    }
    if (stop) { stopInProgress.current = true; setStopping(true); }
    else { commandInProgress.current = true; setPending(true); }
    const sequence = ++noticeSequence.current;
    try {
      const receipt = await read<Receipt>('/commands', 'POST', { id: crypto.randomUUID(), issuedAt: Date.now(), command: data }, csrf);
      if (sequence === noticeSequence.current) setNotice(receipt.status === 'unknown' ? 'unknownReceipt' : receipt.status);
    } catch (error) {
      if (sequence === noticeSequence.current) setNotice(error instanceof Error && error.message === 'conflict' ? 'conflict' : 'commandError');
    } finally {
      if (stop) { stopInProgress.current = false; setStopping(false); }
      else { commandInProgress.current = false; setPending(false); }
    }
  }

  function selectScope(value: Scope) { setScope(value); setZone(undefined); setRooms([]); setPasses(value === 'rooms' ? 0 : 1); }
  function start() {
    if (phase === 'cleaning') return void command({ kind: 'pause' });
    if (phase === 'paused') return void command({ kind: 'resume' });
    if (scope === 'rooms') return void command({ kind: 'rooms', rooms, mapId, revision, passes: passes || undefined });
    if (scope === 'zone' && zone) return void command({ kind: 'zone', zone, mapId, revision, passes: passes || undefined });
    if (scope === 'all') void command({ kind: 'start' });
  }
  const startLabel = phase === 'cleaning' ? 'pause' : phase === 'paused' ? 'resume' : 'start';
  const canStart = (inactive || phase === 'cleaning' || phase === 'paused') &&
    (!inactive || scope === 'all' || (onActiveMap && (scope === 'rooms' ? rooms.length > 0 : Boolean(zone))));
  const stopVisible = phase === 'cleaning' || phase === 'paused' || phase === 'returning';
  const disabled = pending || stopping || !canControl;
  const name = snapshot.device?.name || 'Dreame L20 Ultra';
  const linked = demo || snapshot.device;
  const dateFormat = new Intl.DateTimeFormat(lang === 'he' ? 'he-IL' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const timeFormat = new Intl.DateTimeFormat(lang === 'he' ? 'he-IL' : 'en-GB', { timeStyle: 'short' });
  const connection = demo ? 'demo' : streamLost ? 'stale' : snapshot.connection;
  const connectionAction = realState.device ? 'liveMode' : realState.connection === 'selectDevice' ? 'selectDevice' : 'connect';
  const recorded = demo ? demoHistory : history;
  const actions = <div className="action-group">
    <button className="primary-button" disabled={linked ? disabled || !canStart : !available}
      onClick={linked ? start : openConnection}>{!linked ? <LogIn size={19}/> : phase === 'cleaning' ? <Pause size={19}/> : <Play size={19}/>}
      {t(linked ? startLabel : connectionAction)}</button>
    <div className="secondary-row">
      <button className="secondary-button" disabled={disabled || !['idle', 'cleaning', 'paused', 'error'].includes(phase)}
        onClick={() => void command({ kind: 'dock' })}><House size={17}/>{t('dock')}</button>
      {stopVisible ? <button className="secondary-button" disabled={!canControl || stopping} onClick={() => void command({ kind: 'stop' })}><Square size={16}/>{t('stop')}</button>
        : snapshot.station.includes('wash') && <button className="secondary-button" disabled={disabled}
          onClick={() => void command({ kind: 'wash' })}><Waves size={17}/>{t('wash')}</button>}
    </div>
  </div>;

  return <div className="app-shell">
    <aside className="sidebar">
      <a className="brand" href="#" onClick={event => { event.preventDefault(); setPage('control'); }}>
        <span className="brand-icon"><Activity size={22}/></span>
        <span><strong dir="ltr">Dreame<span> Control</span></strong><small>{t('workspace')}</small></span>
      </a>
      <div className="sidebar-content">
        <div className="nav-label">{t('sectionMain')}</div>
        <nav aria-label={t('workspace')}>
          {nav.map(([key, Icon]) => <button key={key} className={page === key ? 'nav-active' : ''} aria-current={page === key ? 'page' : undefined}
            aria-label={t(key)} onClick={() => setPage(key)}>
            <Icon size={19}/><span>{t(key)}</span>
          </button>)}
        </nav>
      </div>
      <div className="sidebar-bottom">
        <button className="device-shortcut" onClick={() => setPage('settings')}>
          <RobotMark/><span><strong dir="auto">{name}</strong><small><i/>{t(connection)}</small></span>
        </button>
        <button className="side-language" onClick={() => setLang(lang === 'he' ? 'en' : 'he')}>
          <Globe2 size={16}/>{lang === 'he' ? t('english') : t('hebrew')}
        </button>
      </div>
    </aside>

    <main>
      <div className="topbar">
        <div className="crumb"><House size={17}/><span>{t('home')}</span><span className="slash">/</span><strong>{t(page)}</strong></div>
        <div className="top-actions">
          <span className={`status-pill ${connection === 'stale' ? 'stale' : ''}`}><i/>{t(connection)}</span>
          {(!realState.device || demo) && <button className="connect-button" onClick={openConnection}>
            <LogIn size={16}/>{t(connectionAction)}</button>}
          {!demo && realState.device && <button className="icon-button" aria-label={t('settings')} onClick={() => setPage('settings')}><Settings2 size={17}/></button>}
          <button className="mobile-lang icon-button" aria-label={t('language')} onClick={() => setLang(lang === 'he' ? 'en' : 'he')}><Globe2 size={17}/></button>
        </div>
      </div>
      <div className="content">
        {page === 'control' ? <>
          <header className="device-header">
            <div className="device-title"><RobotMark/><div><span className="eyebrow">{t('robot')}</span>
              <h1 dir="auto">{name}</h1><p><i/>{t(phase)}</p></div></div>
            <div className="metrics">
              <Metric label={t('battery')} value={snapshot.battery === undefined ? '—' : `${snapshot.battery}%`} icon={<BatteryCharging size={20}/>}/>
              <Metric label={t('area')} value={snapshot.area} unit={t('sqm')} icon={<ScanLine size={19}/>}/>
              <Metric label={t('time')} value={snapshot.minutes} unit={t('mins')} icon={<Clock3 size={19}/>}/>
            </div>
          </header>
          {!demo && !linked && snapshot.connection !== 'connecting' && <div className="warning-bar">
            <CircleHelp size={18}/><span>{available ? t('signInInfo') : t('unavailable')}</span>
            {available && <button className="text-button" onClick={openConnection}>{t('connect')}</button>}
          </div>}
          {!demo && (snapshot.warning || connection === 'stale') && <div className="warning-bar" role="status"><CircleHelp size={18}/>
            {connection === 'stale' ? t('stale') : `${t('fault')} ${snapshot.warning}`}</div>}
          <div className={`dashboard ${collapsed ? 'collapsed' : ''}`}>
            <MapView map={map} live={live} deviceId={snapshot.device?.id ?? 'none'} demo={demo} scope={scope} rooms={rooms}
              zone={zone} toggleRoom={id => setRooms(current => current.includes(id) ? current.filter(x => x !== id) : [...current, id])}
              setZone={setZone} maps={snapshot.maps} mapId={mapId} setMapId={setFloor} t={t}/>
            {collapsed ? <div className="panel compact-controls">
              <button className="icon-button" onClick={() => setCollapsed(false)} aria-label={t('expand')} title={t('expand')}><Settings2 size={20}/></button>
              {actions}
            </div> :
              <section className="panel controls" aria-label={t('controls')}>
                <div className="controls-header"><span className="small-icon"><Settings2 size={18}/></span><h2>{t('controls')}</h2>
                  <button className="icon-button collapse-button" title={t('collapse')} aria-label={t('collapse')} onClick={() => setCollapsed(true)}><PanelLeftClose size={17}/></button>
                </div>
                <div className="control-body">
                  <div className="control-group"><h3>{t('scope')}</h3><div className="segments">
                    {scopeItems.map(([value, Icon]) => <button key={value} aria-pressed={scope === value} disabled={value !== 'all' && !map}
                      onClick={() => selectScope(value)}><Icon size={15}/>{t(value)}</button>)}
                  </div></div>
                  {scope === 'rooms' && map && <div className="room-choices">{map.rooms.map(room =>
                    <button key={room.id} type="button" aria-pressed={rooms.includes(room.id)} onClick={() => setRooms(current =>
                      current.includes(room.id) ? current.filter(id => id !== room.id) : [...current, room.id])}>{localizedRoom(room, demo, t)}</button>)}</div>}
                  {scope !== 'all' && map && !onActiveMap && <p className="info-copy" role="status">{t('mapWarning')}</p>}
                  {scope !== 'all' && onActiveMap && <label className="setting-line"><span><Activity size={16}/>{t('passes')}</span>
                    <span className="small-select"><select value={passes} onChange={event => setPasses(Number(event.target.value))}>
                      {scope === 'rooms' && <option value="0">{t('roomDefault')}</option>}<option>1</option><option>2</option>
                    </select><ChevronDown size={14}/></span>
                  </label>}
                  <div className="control-group"><h3>{t('mode')}</h3><div className="segments mode-segments">
                    {snapshot.modes.length ? snapshot.modes.map(value => {
                      const Icon = value === 'mop' ? Droplet : value === 'sweep' ? Wind : value === 'sweepThenMop' ? ListOrdered : Waves;
                      return <button key={value} disabled={disabled || !inactive} aria-pressed={snapshot.mode === value}
                        onClick={() => void command({ kind: 'mode', value })}><Icon size={15}/>{t(value)}</button>;
                    }) : <span className="info-copy">{t('unknown')}</span>}
                  </div></div>
                  <div className="settings-lines">
                    {snapshot.suctionLevels.length > 0 && <label className="setting-line"><span><Gauge size={17}/>{t('suction')}</span>
                      <span className="small-select"><select disabled={disabled || !inactive} value={snapshot.suction ?? ''} onChange={event =>
                        void command({ kind: 'suction', value: event.target.value as Snapshot['suctionLevels'][number] })}>
                        {!snapshot.suction && <option value="">—</option>}{snapshot.suctionLevels.map(value => <option key={value} value={value}>{t(value)}</option>)}
                      </select><ChevronDown size={14}/></span></label>}
                    {snapshot.wetness !== undefined ? <label className="setting-line"><span><Droplet size={17}/>{t('wetness')}</span>
                      <span className="small-select"><select disabled={disabled || !inactive} value={snapshot.wetness} onChange={event =>
                        void command({ kind: 'wetness', value: Number(event.target.value) })}>
                        {Array.from({ length: 32 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
                      </select><ChevronDown size={14}/></span></label> : snapshot.water && <label className="setting-line"><span><Droplet size={17}/>{t('water')}</span>
                      <span className="small-select"><select disabled={disabled || !inactive || snapshot.waterLevels?.length === 0} value={snapshot.water} onChange={event =>
                        void command({ kind: 'water', value: event.target.value as NonNullable<Snapshot['water']> })}>
                        {(['low','medium','high'] as const).map(value => <option key={value} value={value}
                          disabled={snapshot.waterLevels && !snapshot.waterLevels.includes(value)}>{t(value)}</option>)}
                      </select><ChevronDown size={14}/></span></label>}
                  </div>
                  <div className="route-group"><h3>{t('route')}</h3><p>{t('routeNote')}</p>
                    {snapshot.routes.length ? <div className="route-choices">
                      {snapshot.routes.map(value => <button key={value} disabled={disabled || !inactive || snapshot.mode === 'sweep'}
                        aria-pressed={snapshot.route === value} onClick={() => void command({ kind: 'route', value })}>
                        <svg viewBox="0 0 28 24" width="28" height="24" aria-hidden="true"><path d={routePaths[value]}/></svg>{t(value)}
                      </button>)}
                    </div> : <p className="info-copy">{t('routeUnavailable')}</p>}
                  </div>
                </div>
                {actions}
              </section>}
          </div>
          <div className="dashboard-footer">
            <span><Activity size={14}/>{demo ? t('demoNotice') : snapshot.updatedAt ? `${t('lastUpdate')} · ${timeFormat.format(snapshot.updatedAt)}` : t(connection)}</span>
            {demo && <span><Clock3 size={14}/>{t('lastUpdate')} · {t('justNow')}</span>}
          </div>
        </> : <>
          <header className="page-title"><h1>{t(page)}</h1><p>{t(page === 'station' ? 'stationInfo' : page === 'history' ? 'historyInfo' : 'deviceSettings')}</p></header>
          {page === 'station' && <div className="secondary-content">
            <section className="panel detail"><h2>{t('station')}</h2>
              {snapshot.stationStatus && <p dir="auto">{t(snapshot.stationStatus as TextKey)}</p>}
              {Boolean(snapshot.supplies?.length) && <dl>{snapshot.supplies?.map(item =>
                <div className="supply-line" key={item.name}><dt>{t(item.name as TextKey)}</dt><dd>{t(item.state as TextKey)}</dd></div>)}</dl>}
              <div className="station-actions">{snapshot.station.map(action => <button key={action} className="secondary-button"
                disabled={disabled} onClick={() => void command({ kind: action })}>
                {action === 'empty' ? <Wind size={18}/> : <Waves size={18}/>} {t(action)}</button>)}</div>
              {!snapshot.station.length && <p>{t('noStation')}</p>}
            </section>
            <section className="panel detail"><h2>{t('consumables')}</h2>
              {snapshot.consumables.length ? snapshot.consumables.map(item => <div className="life" key={item.name}>
                <span>{t(item.name as TextKey)}</span><progress value={item.percent} max="100"/><b dir="ltr">{item.percent}%</b>
              </div>) : <p>{t('unknown')}</p>}
            </section></div>}
          {page === 'history' && <section className="panel detail"><h2>{t('history')}</h2>
            {recorded?.length ? <div className="history-scroll"><table><thead><tr>{(['date','area','time','completion'] as const).map(key => <th key={key}>{t(key)}</th>)}</tr></thead>
              <tbody>{recorded.map((row, index) => <tr key={index}>
                <td>{row.started ? dateFormat.format(row.started * 1000) : '—'}</td><td>{row.area ?? '—'} {t('sqm')}</td>
                <td>{row.minutes ?? '—'} {t('mins')}</td><td>{t(row.outcome as TextKey)}</td>
              </tr>)}</tbody></table></div> : <p>{t(recorded || !snapshot.device ? 'noHistory' : 'loading')}</p>}
          </section>}
          {page === 'settings' && <div className="secondary-content">
            <section className="panel detail"><h2>{t('deviceSettings')}</h2><dl>
              <dt>{t('model')}</dt><dd dir="auto">{snapshot.device?.model || '—'}</dd>
              <dt>{t('version')}</dt><dd dir="auto">{snapshot.device?.firmware || '—'}</dd>
            </dl><div className="station-actions">{!realState.device && <button className="secondary-button" onClick={openConnection}>{t('connect')}</button>}
              {(realState.device || devices.length > 0) && <button className="secondary-button" onClick={() => void disconnect()}>{t('logout')}</button>}
              <button className="secondary-button" onClick={() => changeMode(!demo)}>{t(demo ? 'liveMode' : 'demoEnter')}</button>
              {!demo && available && <a className="secondary-button" href={prefix + '/diagnostics'} download="dreame-diagnostics.json">{t('diagnostics')}</a>}
            </div></section>
            <section className="panel detail"><h2>{t('language')}</h2><div className="segments">
              <button aria-pressed={lang === 'he'} onClick={() => setLang('he')}>{t('hebrew')}</button>
              <button aria-pressed={lang === 'en'} onClick={() => setLang('en')}>{t('english')}</button>
            </div></section>
          </div>}
        </>}
      </div>
      {notice && <div className="notice" role="status">{notice === 'verified' || notice === 'accepted' ? <Check size={17}/> : <Bolt size={17}/>}
        <span>{t(notice)}</span><button className="icon-button" onClick={() => setNotice(undefined)} aria-label={t('close')}><X size={16}/></button></div>}
    </main>

    {dialog && <Modal title={t(devices.length ? 'selectDevice' : 'signInTitle')} t={t} close={() => { if (!authBusy) setDialog(false); }}>
      {!devices.length ? <form onSubmit={event => void login(event)}>
        <p>{t('signInInfo')}</p>
        <label>{t('email')}<input type="email" name="email" dir="ltr" required autoComplete="username" maxLength={254}/></label>
        <label>{t('password')}<input type="password" name="password" dir="ltr" required autoComplete="current-password" maxLength={256}/></label>
        <label>{t('region')}<select name="region"><option value="">{t('auto')}</option>
          {accountRegions.map(([code, label]) => <option value={code} key={code}>{t(label)}</option>)}</select></label>
        {dialogError && <p className="dialog-error" role="alert">{t(dialogError)}</p>}
        <button className="primary-button" disabled={authBusy}>{t(authBusy ? 'connecting' : 'signIn')}</button>
        <button type="button" className="text-button" disabled={authBusy} onClick={() => { changeMode(true); setDialog(false); }}>{t('demoEnter')}</button>
      </form> : <div className="choose-devices">
        {devices.map(device => <button className="secondary-button" key={device.id} disabled={authBusy} onClick={() => void chooseDevice(device)}>
          <RobotMark/><span><b dir="auto">{device.name}</b><small dir="ltr">{device.model} · {device.firmware || '—'}</small></span><span>{t('choose')}</span>
        </button>)}
        {dialogError && <p className="dialog-error" role="alert">{t(dialogError)}</p>}
        <button className="text-button" disabled={authBusy} onClick={() => void disconnect()}>{t('logout')}</button>
      </div>}
    </Modal>}
  </div>;
}

function Metric({ label, value, unit, icon }: {label: string; value?: string | number; unit?: string; icon: ReactNode}) {
  return <div className="metric"><span className="metric-icon">{icon}</span><div><span>{label}</span>
    <div className="metric-value"><b dir="ltr">{value ?? '—'}</b>{unit && <small>{unit}</small>}</div></div></div>;
}
