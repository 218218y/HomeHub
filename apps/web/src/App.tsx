import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  Activity, BatteryCharging, Bolt, CalendarDays, Check, ChevronDown, Clock3, Droplet,
  Gauge, Globe2, House, LayoutGrid, ListOrdered, LogIn, PanelLeftClose, Pause, Play, Plug, ScanLine, Settings2,
  Square, Waves, Wind, X,
} from 'lucide-react';
import type { Bounds, Command, Device, History, HistoryMap, MapData, MapEdit, Receipt, Route, Snapshot, StationAction } from '../../../packages/api-contracts';
import { emptySnapshot } from '../../../packages/api-contracts';
import { translations } from '../../../packages/i18n';
import type { Language, TextKey } from '../../../packages/i18n';
import { demoHistory, demoHistoryMaps, demoMaps, demoSnapshot, editDemoMap, runDemo } from './demo';
import { localizedRoom, MapView } from './MapView';
import type { Scope } from './MapView';
import { Modal } from './Modal';
import { RobotSettings } from './RobotSettings';
import { CleaningHistory } from './CleaningHistory';
import { Maintenance } from './Maintenance';
import { FaultAlerts } from './FaultAlerts';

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
const transientNotices: ReadonlySet<TextKey> = new Set(['accepted', 'verified', 'submitted', 'editSaved', 'editAccepted']);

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

const loadHistoryMap = (id: string, signal: AbortSignal) =>
  read<HistoryMap | null>(`/history/${encodeURIComponent(id)}/map`, 'GET', undefined, undefined, signal);
const loadDemoHistoryMap = async (id: string) => demoHistoryMaps[id as keyof typeof demoHistoryMaps] ?? null;

function RobotMark() {
  return <span className="robot-mark" aria-hidden="true"><span><i/></span></span>;
}

export function App() {
  const [lang, setLang] = useState<Language>(localStorage.getItem('dreame.lang') === 'en' ? 'en' : 'he');
  const t: Translator = key => translations[lang][key] ?? key;
  const [demo, setDemo] = useState(initialDemo);
  const [demoState, setDemoState] = useState(demoSnapshot);
  const [demoGeometry, setDemoGeometry] = useState(demoMaps);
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
  const [geometry, setGeometry] = useState<{ deviceId: string; map: MapData }>();
  const [history, setHistory] = useState<{ deviceId: string; records: History[] }>();
  const [pending, setPending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<TextKey>();
  const [confirmation, setConfirmation] = useState<{ data: Command; deviceId?: string; interrupt: boolean }>();
  const [collapsed, setCollapsed] = useState(false);
  const [streamLost, setStreamLost] = useState(false);
  const commandInProgress = useRef(false);
  const stopInProgress = useRef(false);
  const noticeSequence = useRef(0);

  const snapshot = demo ? demoState : realState;
  const mapId = snapshot.maps.some(map => map.id === floor) ? floor : snapshot.activeMap ?? snapshot.maps[0]?.id ?? '';
  const revision = snapshot.maps.find(map => map.id === mapId)?.revision ?? '';
  const deviceId = snapshot.device?.id;
  const liveGeometry = geometry?.deviceId === deviceId ? geometry?.map : undefined;
  const matchingMap = liveGeometry?.id === mapId && liveGeometry.revision === revision ? liveGeometry : undefined;
  const map = demo ? demoGeometry[mapId] : matchingMap;
  const live = snapshot.live?.id === mapId ? snapshot.live : undefined;
  const onActiveMap = snapshot.activeMap === mapId;
  const canControl = !authBusy && (demo || (available && !streamLost)) && snapshot.connection === 'online';
  const phase = snapshot.phase;
  const active = snapshot.workActive ?? ['cleaning', 'paused', 'returning', 'stationBusy'].includes(phase);
  const canCancel = snapshot.canCancel ?? active;
  const inactive = !active && (phase === 'docked' || phase === 'idle');
  const faults = snapshot.faults ?? (snapshot.warning ? [{ code: snapshot.warning, meaning: snapshot.warning }] : []);

  useEffect(() => {
    document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr';
    document.documentElement.lang = lang;
    localStorage.setItem('dreame.lang', lang);
  }, [lang]);
  useEffect(() => {
    if (!notice || !transientNotices.has(notice)) return;
    const timeout = window.setTimeout(() => setNotice(current => current === notice ? undefined : current), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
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
        stream.onmessage = event => {
          const next: Snapshot = JSON.parse(event.data);
          setRealState(next);
          if (next.devices) setDevices(next.devices);
          setStreamLost(false);
        };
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
    if (demo || !mapId || !deviceId) return;
    const controller = new AbortController();
    read<MapData>(`/maps/${encodeURIComponent(mapId)}`, 'GET', undefined, undefined, controller.signal)
      .then(map => { if (!controller.signal.aborted) setGeometry({ deviceId, map }); })
      .catch(() => { if (!controller.signal.aborted) setGeometry(undefined); });
    return () => controller.abort();
  }, [demo, mapId, revision, deviceId]);
  useEffect(() => {
    setFloor(''); setScope('all'); setPasses(1); setNotice(undefined); setConfirmation(undefined); noticeSequence.current++;
  }, [deviceId]);
  useEffect(() => {
    if (page !== 'history' || demo || !deviceId) return;
    const controller = new AbortController();
    setHistory(undefined);
    read<History[]>('/history', 'GET', undefined, undefined, controller.signal)
      .then(records => { if (!controller.signal.aborted) setHistory({ deviceId, records }); })
      .catch(() => { if (!controller.signal.aborted) setHistory({ deviceId, records: [] }); });
    return () => controller.abort();
  }, [page, demo, deviceId]);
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

  function changeMode(enabled: boolean, nextPage: Page = 'control') {
    localStorage.setItem('dreame.mode', enabled ? 'demo' : 'live');
    setDemo(enabled); setFloor(''); setNotice(undefined); setScope('all'); setRooms([]); setZone(undefined);
    setPage(nextPage);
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
  async function chooseDevice(id: string, fromSettings = false) {
    if (authBusy || pending || stopping || !csrf) return;
    setAuthBusy(true); setDialogError(undefined);
    try {
      const result = await read<Snapshot>('/device', 'POST', { id }, csrf);
      setRealState(current => current.device?.id === result.device?.id && current.connection === 'online' ? current : result);
      changeMode(false, fromSettings ? 'settings' : 'control'); setDialog(false);
    } catch (error) {
      const message = error instanceof Error && error.message === 'conflict' ? 'conflict' : 'deviceSwitchError';
      if (fromSettings) setNotice(message);
      else setDialogError(message);
    }
    finally { setAuthBusy(false); }
  }
  async function disconnect() {
    if (!window.confirm(t('logoutPrompt'))) return;
    try {
      await read('/logout', 'POST', {}, csrf);
      setDevices([]); setRealState(emptySnapshot); setGeometry(undefined); changeMode(true);
    } catch { setNotice('unavailable'); }
  }
  async function command(data: Command, interrupt = false) {
    const stop = data.kind === 'stop';
    if (!canControl || stopInProgress.current || (commandInProgress.current && !stop)) return false;
    setNotice(undefined);
    if (demo) {
      setDemoState(current => runDemo(interrupt ? runDemo(current, { kind: 'stop' }) : current, data));
      return true;
    }
    if (!deviceId) return false;
    if (stop) { stopInProgress.current = true; setStopping(true); }
    else { commandInProgress.current = true; setPending(true); }
    const sequence = ++noticeSequence.current;
    try {
      const receipt = await read<Receipt>('/commands', 'POST', {
        id: crypto.randomUUID(), deviceId, issuedAt: Date.now(), command: data, ...(interrupt ? { interrupt } : {}),
      }, csrf);
      if (sequence === noticeSequence.current) setNotice(receipt.status === 'unknown' ? 'unknownReceipt' :
        data.kind === 'editMap' && receipt.status === 'verified' ? 'editSaved' :
        data.kind === 'editMap' && receipt.status === 'accepted' ? 'editAccepted' : receipt.status);
      return receipt.status !== 'unknown' && receipt.status !== 'stopUnconfirmed';
    } catch (error) {
      if (sequence === noticeSequence.current) setNotice(error instanceof Error && error.message === 'conflict' ? 'conflict' :
        data.kind === 'stop' ? 'stopUnconfirmed' : data.kind === 'zone' ? 'zoneRejected' :
        data.kind === 'editMap' ? 'editError' : data.kind === 'wetness' && error instanceof Error && error.message === 'commandError' ?
          'wetnessRejected' : 'commandError');
      return false;
    } finally {
      if (stop) { stopInProgress.current = false; setStopping(false); }
      else { commandInProgress.current = false; setPending(false); }
    }
  }
  function requestChange(data: Command, interrupt = active) {
    if (data.kind === 'stop' || interrupt) {
      setConfirmation({ data, deviceId, interrupt: data.kind !== 'stop' });
    } else {
      void command(data);
    }
  }
  async function saveMapEdit(edit: MapEdit) {
    if (!map || !onActiveMap || !inactive || !canControl || pending) return false;
    if (demo) {
      setDemoGeometry(current => ({ ...current, [mapId]: editDemoMap(current[mapId], edit) }));
      setNotice('editSaved');
      return true;
    }
    return command({ kind: 'editMap', mapId, revision, edit });
  }

  function selectScope(value: Scope) { setScope(value); setZone(undefined); setRooms([]); setPasses(value === 'rooms' ? 0 : 1); }
  const jobAction = phase === 'cleaning' ? 'pause' : phase === 'paused' ? 'resume' : undefined;
  function startNew() {
    if (scope === 'rooms') requestChange({ kind: 'rooms', rooms, mapId, revision, passes: passes || undefined });
    else if (scope === 'zone' && zone) requestChange({ kind: 'zone', zone, mapId, revision, passes: passes || undefined });
    else if (scope === 'all') requestChange({ kind: 'start' });
  }
  const startLabel = jobAction ?? (active ? 'startNew' : 'start');
  const readyScope = scope === 'all' || (onActiveMap && (scope === 'rooms' ? rooms.length > 0 : Boolean(zone)));
  const canStart = Boolean(jobAction) || ((inactive || canCancel) && readyScope);
  const disabled = pending || stopping || !canControl;
  const settingsDisabled = disabled || (!inactive && !canCancel);
  const stopPending = !canControl || stopping;
  const name = snapshot.device?.name || 'Dreame L20 Ultra';
  const linked = demo || snapshot.device;
  const locale = lang === 'he' ? 'he-IL' : 'en-GB';
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jerusalem' });
  const timeFormat = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Jerusalem' });
  const connection = demo ? 'demo' : streamLost ? 'stale' : snapshot.connection;
  const connectionAction = realState.device ? 'liveMode' : realState.connection === 'selectDevice' ? 'selectDevice' : 'connect';
  const recorded = demo ? demoHistory : history?.deviceId === deviceId ? history?.records : undefined;
  const directStation = snapshot.station;
  const stationAfterCancel: StationAction[] = snapshot.stationAfterCancel ??
    (demo && canCancel ? ['wash'] : []);
  const stationActions = [...new Set([...directStation, ...stationAfterCancel.filter(action =>
    !(action === 'wash' && directStation.includes('stopWash')) && !(action === 'dry' && directStation.includes('stopDry')))])].map(action => {
    const label = action === 'wash' && snapshot.stationStatus === 'stationPaused' ? 'resumeWash' : action;
    const Icon = action === 'empty' || action === 'dry' ? Wind : action === 'stopDry' ? Square : action === 'stopWash' ? Pause : Waves;
    return <button type="button" key={action} className="secondary-button" disabled={disabled}
      onClick={() => requestChange({ kind: action }, !directStation.includes(action))}><Icon size={15} aria-hidden="true"/>{t(label)}</button>;
  });
  const dashboardExtras = (stationActions.length > 0 || (canCancel && jobAction)) && <div className="dashboard-station"
    role="group" aria-label={t('station')}>
    {stationActions}
    {canCancel && jobAction && <button type="button" className="secondary-button" disabled={disabled || !readyScope}
      onClick={startNew}><Play size={15} aria-hidden="true"/>{t('startNew')}</button>}
  </div>;
  const cancelButton = canCancel && <button type="button" className="secondary-button cancel-work"
    disabled={stopPending} onClick={() => requestChange({ kind: 'stop' })}><Square size={16}/>{t('cancelWork')}</button>;
  const scopeStatus = phase === 'stationBusy' && snapshot.stationStatus && snapshot.stationStatus !== 'stationIdle'
    ? t(snapshot.stationStatus as TextKey) : t(phase);
  const actions = <div className="action-group">
    <button className="primary-button" disabled={linked ? disabled || !canStart : !available}
      onClick={linked ? jobAction ? () => void command({ kind: jobAction }) : startNew : openConnection}>
      {!linked ? <LogIn size={19}/> : phase === 'cleaning' ? <Pause size={19}/> : <Play size={19}/>}
      {t(linked ? startLabel : connectionAction)}</button>
    <div className="secondary-row">
      <button className="secondary-button" disabled={disabled || (!canCancel && !['idle', 'error'].includes(phase))}
        onClick={() => requestChange({ kind: 'dock' })}><House size={17}/>{t('dock')}</button>
      {cancelButton}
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
      <div className="content" data-page={page}>
        {page === 'control' ?
          <div className={`dashboard ${collapsed ? 'collapsed' : ''}`}>
            <MapView map={map} live={live} deviceId={snapshot.device?.id ?? 'none'} demo={demo} scope={scope} rooms={rooms}
              cleaningJob={snapshot.cleaningJob ?? (phase === 'cleaning' || phase === 'paused')}
              zone={zone} toggleRoom={id => setRooms(current => current.includes(id) ? current.filter(x => x !== id) : [...current, id])}
              setZone={setZone} maps={snapshot.maps} mapId={mapId} setMapId={setFloor} t={t}
              connection={connection} updated={snapshot.updatedAt ? timeFormat.format(snapshot.updatedAt) : undefined}
              warning={!demo && (!available && !faults.length ?
                <div className="map-warning" role="status">{t('unavailable')}</div> :
                <FaultAlerts key={deviceId} faults={faults} lang={lang} t={t}/>)}
              metrics={<div className="metrics" role="group" aria-label={t('metrics')}>
                <Metric label={t('battery')} value={snapshot.battery == null ? undefined : `${snapshot.battery}%`} icon={<BatteryCharging size={17}/>}/>
                <Metric label={t('area')} value={snapshot.area} unit={t('sqm')} icon={<ScanLine size={16}/>}/>
                <Metric label={t('time')} value={snapshot.minutes} unit={t('mins')} icon={<Clock3 size={16}/>}/>
              </div>}
              connect={(!realState.device || demo) && <button className="secondary-button connect-button" onClick={openConnection}>
                <LogIn size={15}/>{t(connectionAction)}</button>}
              canEdit={!!map && onActiveMap && canControl} canSave={inactive && !disabled} saveEdit={saveMapEdit}/>
            {collapsed ? <div className="panel compact-controls">
              <button className="icon-button" onClick={() => setCollapsed(false)} aria-label={t('expand')} title={t('expand')}><Settings2 size={20}/></button>
              {dashboardExtras}
              {actions}
            </div> :
              <section className="panel controls" aria-label={t('controls')}>
                <div className="control-body">
                  <div className="control-group"><div className="scope-header">
                    <h2>{t('scope')}</h2>
                    <div className="scope-status">
                      {linked && (jobAction ? <button type="button" className="control-state" data-phase={phase}
                        disabled={disabled} aria-label={`${t(phase)} · ${t(jobAction)}`} title={t(jobAction)}
                        onClick={() => void command({ kind: jobAction })}>
                        {jobAction === 'pause' ? <Pause size={15} aria-hidden="true"/> : <Play size={15} aria-hidden="true"/>}
                        <span>{t(phase)}</span>
                      </button> : <span className="control-state" data-phase={phase}>{scopeStatus}</span>)}
                      <button className="icon-button collapse-button" title={t('collapse')} aria-label={t('collapse')}
                        onClick={() => setCollapsed(true)}><PanelLeftClose size={17}/></button>
                    </div>
                  </div><div className="segments scope-options">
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
                      return <button key={value} disabled={settingsDisabled} aria-pressed={snapshot.mode === value}
                        onClick={() => { if (snapshot.mode !== value) requestChange({ kind: 'mode', value }); }}><Icon size={15}/>{t(value)}</button>;
                    }) : <span className="info-copy">{t('unknown')}</span>}
                  </div></div>
                  <div className="settings-lines">
                    {snapshot.suctionLevels.length > 0 && <label className="setting-line"><span><Gauge size={17}/>{t('suction')}</span>
                      <span className="small-select"><select disabled={settingsDisabled} value={snapshot.suction ?? ''} onChange={event =>
                        requestChange({ kind: 'suction', value: event.target.value as Snapshot['suctionLevels'][number] })}>
                        {!snapshot.suction && <option value="">—</option>}{snapshot.suctionLevels.map(value => <option key={value} value={value}>{t(value)}</option>)}
                      </select><ChevronDown size={14}/></span></label>}
                    {typeof snapshot.wetness === 'number' ? <label className="setting-line"><span><Droplet size={17}/>{t('wetness')}</span>
                      <span className="small-select"><select disabled={settingsDisabled} value={snapshot.wetness} onChange={event =>
                        requestChange({ kind: 'wetness', value: Number(event.target.value) })}>
                        {Array.from({ length: 32 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
                      </select><ChevronDown size={14}/></span></label> : snapshot.water && <label className="setting-line"><span><Droplet size={17}/>{t('water')}</span>
                      <span className="small-select"><select disabled={settingsDisabled || snapshot.waterLevels?.length === 0} value={snapshot.water} onChange={event =>
                        requestChange({ kind: 'water', value: event.target.value as NonNullable<Snapshot['water']> })}>
                        {(['low','medium','high'] as const).map(value => <option key={value} value={value}
                          disabled={snapshot.waterLevels && !snapshot.waterLevels.includes(value)}>{t(value)}</option>)}
                      </select><ChevronDown size={14}/></span></label>}
                  </div>
                  <div className="route-group"><h3>{t('route')}</h3><p>{t('routeNote')}</p>
                    {snapshot.routes.length ? <div className="route-choices">
                      {snapshot.routes.map(value => <button key={value} disabled={settingsDisabled || snapshot.mode === 'sweep'}
                        aria-pressed={snapshot.route === value} onClick={() => { if (snapshot.route !== value) requestChange({ kind: 'route', value }); }}>
                        <svg viewBox="0 0 28 24" width="28" height="24" aria-hidden="true"><path d={routePaths[value]}/></svg>{t(value)}
                      </button>)}
                    </div> : <p className="info-copy">{t('routeUnavailable')}</p>}
                  </div>
                  {dashboardExtras}
                </div>
                {actions}
              </section>}
          </div>
        : <>
          <header className="page-title"><h1>{t(page)}</h1></header>
          {page === 'station' && <div className="secondary-content station-layout">
            <section className="panel detail"><h2>{t('station')}</h2>
              {snapshot.stationStatus && <p dir="auto">{t(snapshot.stationStatus as TextKey)}</p>}
              {Boolean(snapshot.supplies?.length) && <dl>{snapshot.supplies?.map(item =>
                <div className="supply-line" key={item.name}><dt>{t(item.name as TextKey)}</dt><dd>{t(item.state as TextKey)}</dd></div>)}</dl>}
              {Boolean(stationActions.length || cancelButton) && <div className="station-actions">{stationActions}{cancelButton}</div>}
              {!stationActions.length && !cancelButton && <p>{t('noStation')}</p>}
              {snapshot.autoEmptyFrequency != null && <label className="setting-line station-frequency">
                <span>{t('emptyFrequency')}</span>
                <span className="small-select"><select value={snapshot.autoEmptyFrequency} disabled={disabled || !inactive}
                  onChange={event => void command({ kind: 'setting', setting: { kind: 'autoEmptyFrequency', value: Number(event.target.value) } })}>
                  {snapshot.autoEmptyFrequency === 0 && <option value="0" disabled>—</option>}
                  {Array.from({ length: 10 }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
                </select><ChevronDown size={14}/></span>
              </label>}
            </section>
            <Maintenance key={snapshot.device?.id ?? 'none'} parts={snapshot.consumables} disabled={disabled} idle={inactive}
              reset={id => command({ kind: 'resetConsumable', id })} t={t}/>
          </div>}
          {page === 'history' && <CleaningHistory key={snapshot.device?.id ?? 'none'} records={recorded}
            demo={demo} waiting={!recorded && Boolean(snapshot.device)} dateFormat={dateFormat}
            load={demo ? loadDemoHistoryMap : loadHistoryMap} t={t}/>}
          {page === 'settings' && <div className="settings-page">
            <RobotSettings key={snapshot.device?.id ?? 'none'} settings={snapshot.deviceSettings} disabled={disabled} idle={inactive} t={t}
              save={setting => command({ kind: 'setting', setting })}/>
            <div className="secondary-content">
            <section className="panel detail"><h2>{t('deviceSettings')}</h2>
              {devices.length > 1 && <label className="device-picker">
                <span>{t('switchRobot')}</span>
                <select value={demo ? '' : realState.device?.id ?? ''} disabled={authBusy || pending || stopping || !available || !csrf}
                  onChange={event => void chooseDevice(event.target.value, true)}>
                  {(demo || !realState.device) && <option value="" disabled>{t('selectDevice')}</option>}
                  {devices.map(device => <option key={device.id} value={device.id} dir="auto">{device.name}</option>)}
                </select>
              </label>}
              <dl>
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
            </div>
          </div>}
        </>}
      </div>
      {confirmation && <Modal title={t(confirmation.interrupt ? 'replaceWorkTitle' : 'cancelWorkTitle')}
        closeLabel={t('close')} close={() => setConfirmation(undefined)}>
        <div className="edit-confirm"><p>{t(confirmation.interrupt ? 'replaceWorkHelp' : 'cancelWorkHelp')}</p>
          <div className="edit-confirm-actions">
            <button type="button" className="secondary-button" autoFocus onClick={() => setConfirmation(undefined)}>{t('keepWork')}</button>
            <button type="button" className="primary-button cancel-work-confirm" disabled={stopPending || (confirmation.interrupt && pending)}
              onClick={() => {
                setConfirmation(undefined);
                if (confirmation.deviceId === deviceId) void command(confirmation.data, confirmation.interrupt);
              }}>{t(confirmation.interrupt ? 'confirmReplace' : 'cancelWork')}</button>
          </div>
        </div>
      </Modal>}
      {notice && <div className="notice" role="status">{notice === 'verified' || notice === 'accepted' ? <Check size={17}/> : <Bolt size={17}/>}
        <span>{t(notice)}</span><button className="icon-button" onClick={() => setNotice(undefined)} aria-label={t('close')}><X size={16}/></button></div>}
    </main>

    {dialog && <Modal title={t(devices.length ? 'selectDevice' : 'signInTitle')} closeLabel={t('close')} close={() => { if (!authBusy) setDialog(false); }}>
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
        {devices.map(device => <button className="secondary-button" key={device.id} disabled={authBusy} onClick={() => void chooseDevice(device.id)}>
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
    <div className="metric-value"><b dir="ltr">{value ?? '—'}</b>{unit && value != null && <small>{unit}</small>}</div></div></div>;
}
