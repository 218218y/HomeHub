import { useEffect, useRef, useState } from 'react';
import { MapPinOff, Play, Plus, PencilLine, Trash2 } from 'lucide-react';
import type { Bounds, ExclusionMode, LivingKitchenPreview, MapData, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
import { decodeExclusionRun, decodeLivingKitchenPreview, decodeSavedLivingKitchen } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { livingKitchenCalibration } from './livingKitchenPlan';
import { localizedRoom, MapView } from './MapView';
import { Modal } from './Modal';

type Operation = ExclusionMode | 'sequence';
type RunPhase = ReturnType<typeof decodeExclusionRun>['phase'];
const runLabels: Record<RunPhase, TextKey> = { idle: 'planIdle', preparing: 'planPreparing', sweeping: 'planSweeping', mopping: 'planMopping', restoring: 'planRestoring', recovery: 'planRecovery', completed: 'planCompleted', interrupted: 'planInterrupted' };

export function PlanCalibration({ device, map, csrf, t, open, setOpen, snapshot, mapReady, canStart, canStop, cancel }: {
  device: string; map: MapData; csrf: string; t: (key: TextKey) => string;
  open: boolean; setOpen: (isOpen: boolean) => void; mapReady: boolean; snapshot: Snapshot; canStart: boolean; canStop: boolean; cancel: () => Promise<unknown>;
}) {
  const base = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}`;
  const endpoint = `${base}/exclusion-plans`;
  const runEndpoint = `${base}/exclusion-run`;
  const [saved, setSaved] = useState<SavedLivingKitchen[]>();
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState('');
  const [rooms, setRooms] = useState<number[]>([]);
  const [bounds, setBounds] = useState<Bounds>();
  const [margin, setMargin] = useState('0');
  const [passes, setPasses] = useState<1 | 2>(1);
  const [sweepPasses, setSweepPasses] = useState<1 | 2>(1);
  const [operation, setOperation] = useState<Operation>('sequence');
  const [drawing, setDrawing] = useState(false);
  const [preview, setPreview] = useState<LivingKitchenPreview>();
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const [runPhase, setRunPhase] = useState<RunPhase>();
  const [override, setOverride] = useState<Record<string, 1 | 2>>({});
  const [problem, setProblem] = useState<TextKey>();
  const [notice, setNotice] = useState<TextKey>();
  const [draftRevision, setDraftRevision] = useState(map.revision);
  const active = !runPhase || !['idle', 'completed', 'interrupted'].includes(runPhase);
  const locked = busy || active || !mapReady || saved === undefined;
  const mapChanged = draftRevision !== map.revision;
  const draft = !mapChanged ? livingKitchenCalibration(map, bounds, margin === '' ? NaN : Number(margin), passes, rooms) : undefined;
  const mode: ExclusionMode = operation === 'sweep' ? 'sweep' : 'mop';
  const validPreview = !!preview && (operation !== 'mop' ? preview.sweep.allRooms !== false : true) && (operation !== 'sweep' ? preview.mop.allRooms !== false : true);
  const roomNames = (ids: number[]) => ids.map(id => { const room = map.rooms.find(r => r.id === id); return room ? localizedRoom(room, false, t) : `#${id}`; }).join(' · ');

  useEffect(() => {
    const controller = new AbortController();
    read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal).then(value => { if (!controller.signal.aborted) setSaved(value); }).catch(error => {
      if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 404 ? 'planBridgeUpdate' : 'planLoadFailed');
    });
    return () => controller.abort();
  }, [endpoint, open]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const requestGeneration = generation.current;
      try {
        const result = await read(runEndpoint, decodeExclusionRun, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && requestGeneration === generation.current) setRunPhase(result.phase);
      } catch { if (!controller.signal.aborted && requestGeneration === generation.current) setRunPhase(undefined); }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [runEndpoint]);
  useEffect(() => { setPreview(undefined); setReviewed(false); setDrawing(false); }, [map.revision]);

  function resetReview() { setReviewed(false); setPreview(undefined); setProblem(undefined); setNotice(undefined); }
  function choose(entry?: SavedLivingKitchen) {
    resetReview(); setDrawing(false); setDraftRevision(map.revision); setEditing(entry?.id); setName(entry?.name ?? '');
    setOperation(entry?.sweepPasses ? 'sequence' : entry?.mode ?? 'sequence'); setPasses(entry?.calibration.mopPasses ?? 1);
    setSweepPasses(entry?.sweepPasses ?? 1);
    if (entry && (entry.calibration.revision === map.revision || entry.baseSignature) && entry.calibration.roomIds.every(id => map.rooms.some(room => room.id === id))) {
      setRooms([...entry.calibration.roomIds]); setBounds([...entry.calibration.tableExclusion]); setMargin(String(entry.calibration.marginMm));
    } else {
      setRooms([]); setBounds(undefined); setMargin('0');
      if (entry) setNotice('planMapChanged');
    }
    setOpen(true);
  }
  function toggleRoom(id: number) {
    if (locked || drawing || mapChanged) return;
    setRooms(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]); resetReview();
  }
  async function submit(action: 'preview' | 'save') {
    if (!draft || locked || drawing || inFlight.current || action === 'save' && (!validPreview || !reviewed || !name.trim())) return;
    inFlight.current = true; setBusy(true); setProblem(undefined); setNotice(undefined);
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', { action, calibration: draft,
        ...(action === 'save' && { previous: editing ?? null, name: name.trim(), mode, sweepPasses: operation === 'sequence' ? sweepPasses : null }),
      }, csrf);
      setSaved(result.saved); setPreview(result.preview ?? undefined); setReviewed(false);
      if (action === 'save') { setEditing(result.saved.find(entry => entry.name === name.trim())?.id); setNotice('planSaved'); setOpen(false); }
    } catch (error) { setProblem(error instanceof ApiError && error.status === 422 ? 'planInvalidTable' : error instanceof ApiError && error.status === 409 ? 'planConflict' : 'planLoadFailed'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function remove(entry: SavedLivingKitchen) {
    if (locked || inFlight.current || !window.confirm(`${t('removeShortcut')} ${entry.name}?`)) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try { const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', { action: 'remove', id: entry.id }, csrf); setSaved(result.saved); }
    catch { setProblem('planConflict'); } finally { inFlight.current = false; setBusy(false); }
  }
  async function start(entry: SavedLivingKitchen) {
    if (locked || !canStart || inFlight.current || entry.format !== 2 || snapshot.deviceSettings?.customizedCleaning !== false) return;
    inFlight.current = true; setBusy(true); setProblem(undefined); setNotice(undefined);
    generation.current++;
    try {
      const result = await read(runEndpoint, decodeExclusionRun, 'POST', { id: entry.id, passes: override[entry.id] ?? entry.calibration.mopPasses }, csrf);
      generation.current++; setRunPhase(result.phase); setOpen(false);
    } catch { generation.current++; setProblem('planRunRejected'); setRunPhase(undefined); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <section className="control-group plan-card" aria-label={t('planTitle')}>
    <div className="plan-card-heading"><MapPinOff size={19} aria-hidden="true"/><h3>{t('planTitle')}</h3><button className="icon-button" type="button" disabled={locked} aria-label={t('planNew')} onClick={() => choose()}><Plus size={19}/></button></div>
    {runPhase && runPhase !== 'idle' && <p className="plan-run-status" role="status">{t(runLabels[runPhase])}</p>}
    {runPhase && active && <button type="button" className="secondary-button" disabled={!canStop} onClick={() => void cancel()}>{t('cancelWork')}</button>}
    {!runPhase && <p className="info-copy">{t('planRunUnavailable')}</p>}
    {snapshot.deviceSettings?.customizedCleaning !== false && <p className="info-copy">{t('planCustomRequired')}</p>}
    {saved?.length ? <div className="plan-quick-list">{saved.map(entry => {
      const count = override[entry.id] ?? entry.calibration.mopPasses;
      const current = entry.format === 2 && (!!entry.baseSignature || entry.calibration.revision === map.revision);
      return <article key={entry.id} className="plan-shortcut-tile">
        <div className="plan-tile-title"><strong dir="auto">{entry.name}</strong><button type="button" className="icon-button" disabled={locked} aria-label={`${t('planEdit')} ${entry.name}`} onClick={() => choose(entry)}><PencilLine size={15}/></button><button type="button" className="icon-button" disabled={locked} aria-label={`${t('removeShortcut')} ${entry.name}`} onClick={() => void remove(entry)}><Trash2 size={15}/></button></div>
        <small>{roomNames(entry.calibration.roomIds)}</small>
        <div className="plan-stage-line">{entry.sweepPasses && <span>{t('sweep')} ×{entry.sweepPasses} → </span>}<span>{t(entry.mode)}{entry.mode === 'mop' ? ` · ${t('slow')}` : ''}</span>
          <div className="plan-segment" role="group" aria-label={`${entry.name} ${t('passes')}`}>{([1,2] as const).map(n => <button type="button" key={n} disabled={locked} aria-pressed={count === n} onClick={() => setOverride(prev => ({...prev,[entry.id]:n}))}>×{n}</button>)}</div>
        </div>
        <button type="button" className="primary-button plan-run-button" disabled={locked || !canStart || !current || snapshot.deviceSettings?.customizedCleaning !== false} onClick={() => void start(entry)}><Play size={15}/>{t('start')}</button>
        {!current && <small>{t('planReview')}</small>}
      </article>;
    })}</div> : <p className="info-copy">{t('planSequence')}</p>}
    <button type="button" className="secondary-button" disabled={locked} onClick={() => choose()}><Plus size={15}/>{t('planConfigure')}</button>
    {!mapReady && <p className="info-copy">{t('planActiveMap')}</p>}
    {!open && problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
    {!open && notice && <p role="status">{t(notice)}</p>}
    {open && <Modal title={t('planTitle')} closeLabel={t('close')} close={() => setOpen(false)} className="plan-calibration">
      <p className="info-copy">{t('planSequence')}</p>
      {mapChanged && <div role="alert"><p>{t('planMapChanged')}</p><button className="secondary-button" type="button" onClick={() => choose(saved?.find(entry => entry.id === editing))}>{t('planCheckAgain')}</button></div>}
      <form onSubmit={event => { event.preventDefault(); void submit('preview'); }}>
        <div className="plan-fields"><label>{t('planName')}<input maxLength={40} value={name} disabled={locked} onChange={event => setName(event.target.value)}/></label>
          <label>{t('mode')}<select value={operation} disabled={locked} onChange={event => { setOperation(event.target.value as Operation); resetReview(); }}><option value="sequence">{t('planSweepMop')}</option><option value="sweep">{t('sweep')}</option><option value="mop">{t('mop')} · {t('slow')}</option></select></label>
          {operation === 'sequence' && <label>{t('planSweepPasses')}<select value={sweepPasses} disabled={locked} onChange={e => {setSweepPasses(e.target.value === '2' ? 2 : 1); resetReview();}}><option value="1">1</option><option value="2">2</option></select></label>}
          <label>{operation === 'sweep' ? t('planSweepPasses') : t('planMopPasses')}<select value={passes} disabled={locked} onChange={e => {setPasses(e.target.value === '2' ? 2 : 1); resetReview();}}><option value="1">1</option><option value="2">2</option></select></label>
        </div>
        <fieldset disabled={locked || drawing || mapChanged} className="plan-room-picker"><legend>{t('planSelectRooms')}</legend>{map.rooms.map(room => <label key={room.id} data-selected={rooms.includes(room.id)}><input type="checkbox" checked={rooms.includes(room.id)} onChange={() => toggleRoom(room.id)}/>{localizedRoom(room, false, t)} (#{room.id})</label>)}</fieldset>
        <div className="plan-fields"><label>{t('planMargin')}<input type="number" min={0} max={65535} step={1} value={margin} disabled={locked} onChange={e => {setMargin(e.target.value); resetReview();}}/></label></div>
        <div className="plan-actions"><button type="button" className="secondary-button" disabled={locked || mapChanged} aria-pressed={drawing} onClick={() => {setDrawing(!drawing); resetReview();}}>{t('planDraw')}</button>
          {bounds && <button type="button" className="secondary-button" disabled={locked} onClick={() => {setBounds(undefined); setDrawing(false); resetReview();}}>{t('planClear')}</button>}
          <button type="submit" className="primary-button" disabled={!draft || locked || drawing}>{t('planPreview')}</button></div>
        {drawing && <p role="status">{t('planDrawHint')}</p>}
        <MapView map={map} deviceId={`plan-${device}`} demo={false} scope={drawing ? 'zone' : 'rooms'} rooms={rooms} toggleRoom={toggleRoom} maps={[]} mapId={map.id} setMapId={() => undefined}
          canEdit={false} canSave={false} saveEdit={async () => undefined} t={t}
          planArea={{exclusion: preview?.exclusion ?? bounds, path: preview?.[mode].path, onMark: !locked && drawing && !mapChanged ? area => {setBounds(area); setDrawing(false); resetReview();} : undefined}}/>
        {preview && <><p>{t('planPreviewLegend')}</p><p className="plan-report" data-ready={validPreview}>{t(validPreview ? 'planTemporaryReady' : 'planEmptyRoom')}</p>
          <label className="plan-confirm"><input type="checkbox" checked={reviewed} disabled={locked} onChange={e => setReviewed(e.target.checked)}/>{t('planConfirm')}</label>
          <button type="button" className="primary-button" disabled={locked || !reviewed || !validPreview || !draft || !name.trim()} onClick={() => void submit('save')}>{t('planSave')}</button></>}
        {busy && <p role="status">{t('loading')}</p>}{notice && <p role="status">{t(notice)}</p>}{problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
      </form>
    </Modal>}
  </section>;
}
