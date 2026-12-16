import { useCallback, useEffect, useRef, useState } from 'react';
import { Droplet, ListOrdered, Play, RefreshCw, Waves, Wind } from 'lucide-react';
import type { Command, MapData, Mode, NativeShortcutDetail, NativeShortcutList, Receipt } from '../../../packages/api-contracts';
import { decodeNativeShortcut, decodeNativeShortcuts } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { independentStages, matchingNativePassCommand, passCount } from './cleaningPassPlan';
import type { PassCount, PassScope, PassStage } from './cleaningPassPlan';
import { localizedRoom } from './MapView';
import { read } from './api';
import { nativeShortcutCanStart, nativeShortcutObservationMatches, nativeShortcutReady } from './nativeShortcutObservation';

type Translator = (key: TextKey) => string;
type Run = (command: Command) => Promise<Receipt | undefined>;

function NativePassMatch({ device, map, rooms, stages, canStart, run, t }: {
  device: string; map: MapData; rooms: number[]; stages: PassStage[]; canStart: boolean; run: Run; t: Translator;
}) {
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<number>();
  const [detail, setDetail] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [receipt, setReceipt] = useState<TextKey>();
  const dispatched = useRef(false);
  const [starting, setStarting] = useState(false);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;

  const refresh = useCallback(async (id: number | undefined) => {
    activeRead.current?.abort();
    const abort = new AbortController();
    activeRead.current = abort;
    setLoading(true); setFailed(false); setCatalogue(undefined); setDetail(undefined);
    try {
      const list = await read(endpoint, decodeNativeShortcuts, 'GET', undefined, undefined, abort.signal);
      if (abort.signal.aborted) return;
      setCatalogue(list);
      if (id === undefined || !list.shortcuts.some(item => item.id === id)) return;
      const result = await read(`${endpoint}/${id}`, decodeNativeShortcut, 'GET', undefined, undefined, abort.signal);
      if (abort.signal.aborted) return;
      if (!nativeShortcutObservationMatches(list, result, id)) throw Error('shortcut observation changed');
      setDetail(result);
    } catch { if (!abort.signal.aborted) setFailed(true); }
    finally {
      if (activeRead.current === abort) {
        activeRead.current = undefined;
        if (!abort.signal.aborted) setLoading(false);
      }
    }
  }, [endpoint]);

  // The independently planned start must have the same visibility fence as
  // the catalogue modal. A hidden tab cannot retain an actionable preview.
  useEffect(() => {
    if (!document.hidden) void refresh(undefined);
    return () => { activeRead.current?.abort(); activeRead.current = undefined; };
  }, [refresh]);
  useEffect(() => {
    const visibility = () => {
      if (document.hidden) {
        activeRead.current?.abort(); activeRead.current = undefined;
        setLoading(true); setDetail(undefined);
      } else if (!dispatched.current) { void refresh(selected); }
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [refresh, selected]);

  const command = detail && detail.shortcut.id === selected && matchingNativePassCommand(detail, {
    scope: 'rooms', mapId: map.id, mapRevision: map.revision ?? '', rooms, stages,
  });
  const permitted = Boolean(command && canStart && nativeShortcutReady(catalogue, detail, selected) &&
    !loading && !failed && !starting);

  async function start() {
    if (!permitted || !command || dispatched.current || document.hidden || activeRead.current || !window.confirm(t('independentNativeConfirm'))) return;
    dispatched.current = true;
    setStarting(true);
    setReceipt('nativeSending');
    try {
      const result = await run(command);
      setReceipt(result?.status === 'verified' ? 'nativeStartObserved' : result?.status === 'accepted' ? 'nativeAccepted' : 'nativeUncertain');
    } catch { setReceipt('nativeUncertain'); }
    finally {
      if (!document.hidden) await refresh(selected);
      dispatched.current = false;
      setStarting(false);
    }
  }

  return <div className="independent-native">
    <strong>{t('independentNative')}</strong>
    <p className="info-copy">{t('independentNativeHelp')}</p>
    <div className="independent-native-picker">
      <label>{t('nativeTitle')}
        <select value={selected ?? ''} disabled={loading || starting} onChange={event => {
          const id = event.target.value ? Number(event.target.value) : undefined;
          setSelected(id);
          void refresh(id);
        }}>
          <option value="">{t('independentChoose')}</option>
          {catalogue?.shortcuts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <button type="button" className="icon-button" disabled={loading || starting} title={t('nativeRefresh')}
        aria-label={t('nativeRefresh')} onClick={() => void refresh(selected)}><RefreshCw size={16}/></button>
    </div>
    {loading && <p className="info-copy" role="status">{t('loading')}</p>}
    {failed && <p className="info-copy" role="alert">{t('nativeReadFailed')}</p>}
    {!loading && !failed && catalogue?.startBlocked && <p className="info-copy" role="status">{t('nativeStartBlocked')}</p>}
    {!loading && catalogue?.status === 'unsupported' && <p className="info-copy">{t('nativeUnavailable')}</p>}
    {!loading && catalogue?.status === 'online' && !catalogue.shortcuts.length && <p className="info-copy">{t('nativeEmpty')}</p>}
    {!loading && !failed && selected !== undefined && !detail && <p className="info-copy">{t('independentMismatch')}</p>}
    {!loading && detail && !command && <p className="info-copy" role="status">{t(nativeShortcutCanStart(detail) ? 'independentMismatch' : 'nativeStartUnsupported')}</p>}
    {!loading && command && detail?.tasks && <>
      <p className="independent-match" role="status">{t('independentMatch')}</p>
      <ol className="native-shortcut-stages">
        {detail.tasks.map((stage, index) => <li key={index}>
          <strong>{t('nativeStage')} {index + 1} · {t(stage[0].mode)} ×{stage[0].passes}</strong>
          <ul>{stage.map(task => {
            const room = map.rooms.find(item => item.id === task.roomId);
            return <li key={task.roomId}><strong dir="auto">{room ? localizedRoom(room, false, t) : `#${task.roomId}`}</strong>
              <span>{[
                task.mode !== 'mop' && `${t('suction')}: ${t(task.suction)}`,
                task.wetness != null && `${t('wetness')}: ${task.wetness}`,
                task.route && t(task.route),
              ].filter(Boolean).join(' · ')}</span></li>;
          })}</ul>
        </li>)}
      </ol>
      <button type="button" className="primary-button" disabled={!permitted} onClick={() => void start()}><Play size={16}/>{t('nativeStart')}</button>
    </>}
    {receipt && <p role="status" className="info-copy">{t(receipt)}</p>}
  </div>;
}

export function IndependentPasses({ mode, scope, map, rooms, device, demo, canStart, editable, geniusActive, direct, coordinated, sweep, mop,
  setSweep, setMop, useRooms, run, t }: {
  mode?: Mode; scope: PassScope; map?: MapData; rooms: number[]; device?: string; demo: boolean;
  canStart: boolean; editable: boolean; geniusActive: boolean; direct: boolean; coordinated: boolean; sweep: PassCount; mop: PassCount;
  setSweep: (n: PassCount) => void; setMop: (n: PassCount) => void; useRooms: (rooms: number[]) => void; run: Run; t: Translator;
}) {
  const stages = independentStages(mode, sweep, mop);
  const nativePossible = !direct && !demo && !geniusActive && mode === 'sweepThenMop' && scope === 'rooms' &&
    !!device && !!map?.revision && rooms.length > 0;
  return <div className="independent-passes">
    <div className="independent-counts">
      {([{ label: 'planSweepPasses', value: sweep, change: setSweep, Icon: Wind },
        { label: 'planMopPasses', value: mop, change: setMop, Icon: Droplet }] as const).map(({label, value, change, Icon}) =>
        <label key={label}><span><Icon size={16}/>{t(label)}</span>
          <select aria-label={t(label)} value={value} disabled={!editable} onChange={event => { const n = Number(event.target.value); if (passCount(n)) change(n); }}>
            {[1, 2, 3].map(n => <option key={n} value={n}>×{n}</option>)}
          </select>
        </label>)}
    </div>
    {!!stages.length && <div className="independent-preview">
      <strong><ListOrdered size={15}/>{t('independentOrder')}</strong>
      <ol>{stages.map((stage, index) => {
        const Icon = stage.mode === 'sweep' ? Wind : stage.mode === 'mop' ? Droplet : Waves;
        return <li key={index}><span className="independent-step">{index + 1}</span><Icon size={16}/><span>{t(stage.mode)}</span><b>×{stage.passes}</b></li>;
      })}</ol>
    </div>}
    {geniusActive || !stages.length ? <p role="status" className="info-copy">{t('independentModeHelp')}</p> :
      coordinated ? <p className="info-copy" role="status">{t('coordinatedStart')}</p> :
      direct ? <p className="info-copy" role="status">{t('independentDirect')}</p> : demo ? <p className="info-copy">{t('independentDemo')}</p> : <>
        {scope === 'all' && map?.revision && !!map.rooms.length && mode === 'sweepThenMop' && <>
          <p className="info-copy">{t('independentAllRoomsHelp')}</p>
          <button className="secondary-button" type="button" disabled={!editable} onClick={() => useRooms(map.rooms.map(room => room.id))}>{t('independentAllRooms')}</button>
        </>}
        {mode === 'sweepThenMop' && scope === 'rooms' && !rooms.length && <p className="info-copy">{t('independentSelectRooms')}</p>}
        {nativePossible && device && map && <NativePassMatch key={JSON.stringify([device, map.id, map.revision, rooms, stages])}
          device={device} map={map} rooms={rooms} stages={stages} canStart={canStart} run={run} t={t}/>}
        <p className="independent-lan-note" role="status">{t('independentLanBlocked')}</p>
      </>}
  </div>;
}
