import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, MapPinOff, Play, Plus } from 'lucide-react';
import type { Bounds, Command, ExclusionMode, LivingKitchenPreview, MapData, MapEdit, Receipt, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
import { decodeLivingKitchenPreview, decodeSavedLivingKitchen } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { containsExclusion, livingKitchenCalibration, restrictionAdded } from './livingKitchenPlan';
import { localizedRoom, MapView } from './MapView';
import { Modal } from './Modal';

export function PlanCalibration({ device, map, csrf, t, open, setOpen, snapshot, mapReady, canStart, run, saveMapEdit }: {
  device: string; map: MapData; csrf: string; t: (key: TextKey) => string;
  open: boolean; setOpen: (isOpen: boolean) => void; mapReady: boolean;
  snapshot: Snapshot; canStart: boolean; run: (command: Command) => Promise<Receipt | undefined>;
  saveMapEdit: (edit: MapEdit) => Promise<Receipt | undefined>;
}) {
  const endpoint = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}/exclusion-plans`;
  const [saved, setSaved] = useState<SavedLivingKitchen[]>();
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState('');
  const [rooms, setRooms] = useState<number[]>([]);
  const [bounds, setBounds] = useState<Bounds>();
  const [margin, setMargin] = useState('0');
  const [passes, setPasses] = useState<1 | 2>(1);
  const [mode, setMode] = useState<ExclusionMode>('sweep');
  const [drawing, setDrawing] = useState(false);
  const [preview, setPreview] = useState<LivingKitchenPreview>();
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const observedRevision = useRef(map.revision);
  const pendingRestriction = useRef<{ map: MapData; edit: Bounds }>(undefined);
  const [uncertainStart, setUncertainStart] = useState(false);
  const [notice, setNotice] = useState<TextKey>();
  const [problem, setProblem] = useState<TextKey>();
  const draft = livingKitchenCalibration(map, bounds, margin === '' ? NaN : Number(margin), passes, rooms);
  const locked = busy || !!pendingRestriction.current || saved === undefined || !mapReady || observedRevision.current !== map.revision;
  const stage = preview?.[mode];
  const strategy = stage?.allRooms === false ? undefined
    : stage?.zones ? 'zones' : preview?.nativeRooms && stage && stage.minimumZones > 0 ? 'rooms' : undefined;
  const modeReady = modeMatches(mode);
  const existingRestriction = preview && map.noGo.some(area => containsExclusion(area, preview.exclusion));
  const restrictionEdit: Bounds | undefined = preview && [
    Math.floor(preview.exclusion[0]), Math.floor(preview.exclusion[1]),
    Math.ceil(preview.exclusion[2]), Math.ceil(preview.exclusion[3]),
  ];
  const settingsReady = strategy !== 'rooms' || snapshot.deviceSettings?.customizedCleaning === false;

  useEffect(() => {
    const controller = new AbortController();
    read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setSaved(value);
    }).catch(error => {
      if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 404 ? 'planBridgeUpdate' : 'planLoadFailed');
    });
    return () => controller.abort();
  }, [endpoint]);

  useLayoutEffect(() => {
    if (!mapReady || observedRevision.current === map.revision) return;
    observedRevision.current = map.revision;
    const pending = pendingRestriction.current;
    pendingRestriction.current = undefined;
    resetReview();
    setDrawing(false);
    if (pending && restrictionAdded(pending.map, map, pending.edit)) {
      setNotice('planRestrictionReady');
    } else {
      setRooms([]); setBounds(undefined);
      setNotice('planMapChanged');
    }
  }, [map, mapReady]);

  function modeMatches(desired: ExclusionMode) {
    return snapshot.mode === desired && (desired !== 'mop' || snapshot.route === 'slow')
      && (!snapshot.cleanGenius || snapshot.cleanGenius.level === 'off');
  }
  function entryCurrent(entry: SavedLivingKitchen) {
    return entry.format === 2 && entry.calibration.revision === map.revision;
  }
  function entryCanStart(entry: SavedLivingKitchen) {
    return !locked && canStart && !uncertainStart && entryCurrent(entry) && modeMatches(entry.mode) && !!entry.strategy
      && (entry.strategy !== 'rooms' || snapshot.deviceSettings?.customizedCleaning === false);
  }
  function resetReview() {
    setReviewed(false); setPreview(undefined); setNotice(undefined); setProblem(undefined);
  }
  function choose(entry?: SavedLivingKitchen) {
    resetReview(); setDrawing(false); setEditing(entry?.id); setName(entry?.name ?? '');
    setMode(entry?.mode ?? 'sweep'); setPasses(entry?.calibration.mopPasses ?? 1);
    if (entry && entry.calibration.revision === map.revision) {
      setRooms([...entry.calibration.roomIds]); setBounds([...entry.calibration.tableExclusion]);
      setMargin(String(entry.calibration.marginMm));
    } else {
      setRooms([]); setBounds(undefined); setMargin('0');
      if (entry) setNotice('planMapChanged');
    }
  }
  function toggleRoom(id: number) {
    if (locked || drawing || !map.rooms.some(room => room.id === id)) return;
    setRooms(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
    resetReview();
  }
  async function submit(action: 'preview' | 'save') {
    if (!draft || locked || inFlight.current || drawing || action === 'save' && (!preview || !reviewed || !name.trim())) return;
    inFlight.current = true; setBusy(true); setProblem(undefined); setNotice(undefined);
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', {
        action, calibration: draft,
        ...(action === 'save' && { previous: editing ?? null, name: name.trim(), mode }),
      }, csrf);
      setSaved(result.saved); setPreview(result.preview ?? undefined);
      if (action === 'save') {
        setEditing(result.saved.find(entry => entry.name === name.trim())?.id);
        setNotice('planSaved');
      }
      setReviewed(false);
    } catch (error) {
      setPreview(undefined); setReviewed(false);
      setProblem(error instanceof ApiError && error.status === 422 ? 'planInvalidTable'
        : error instanceof ApiError && error.status === 409 ? 'planConflict' : 'planLoadFailed');
    } finally { inFlight.current = false; setBusy(false); }
  }
  async function remove(entry: SavedLivingKitchen) {
    if (locked || inFlight.current || !window.confirm(`${t('removeShortcut')} ${entry.name}?`)) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', { action: 'remove', id: entry.id }, csrf);
      setSaved(result.saved);
      if (editing === entry.id) choose();
    } catch { setProblem('planConflict'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function start(calibration: NonNullable<typeof draft>, desired: ExclusionMode) {
    if (locked || inFlight.current || !canStart || uncertainStart || calibration.revision !== map.revision || !modeMatches(desired)) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try {
      const result = await run({ kind: 'exclusionClean', mapId: map.id, calibration, mode: desired });
      // Never retry automatically; the command journal handles an uncertain receipt.
      if (result?.status === 'verified' || result?.status === 'accepted') setOpen(false);
      else {
        setUncertainStart(true);
        setProblem('planStartFailed');
      }
    } catch { setProblem('planStartFailed'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function addNoGo() {
    if (!restrictionEdit || !containsExclusion(map.bounds, restrictionEdit) || !reviewed || locked || inFlight.current
        || pendingRestriction.current || !canStart || strategy || existingRestriction
        || !window.confirm(t('planNoGoConfirm'))) return;
    const pending = { map, edit: restrictionEdit };
    pendingRestriction.current = pending;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try {
      await saveMapEdit({ kind: 'noGo', bounds: restrictionEdit });
      if (pendingRestriction.current === pending) setNotice('planRestrictionPending');
    } catch { setProblem('planRestrictionPending'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function prepareSetting(data: Command) {
    if (locked || inFlight.current || !canStart) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try {
      const result = await run(data);
      if (result?.status !== 'verified') setProblem('planSettingPending');
    } catch { setProblem('planSettingPending'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <section className="control-group plan-card" aria-label={t('planTitle')}>
    <div className="plan-card-heading"><MapPinOff size={17} aria-hidden="true"/><h3>{t('planTitle')}</h3></div>
    {saved?.length ? <div className="plan-quick-list">
      {saved.map(entry => <button key={entry.id} type="button" className="plan-quick" disabled={locked}
        onClick={() => {
          if (entryCanStart(entry)) void start(entry.calibration, entry.mode);
          else { choose(entry); setOpen(true); }
        }}>
        <span><strong dir="auto">{entry.name}</strong><small>{entryCanStart(entry) ? t(entry.mode) : t('planReview')}</small></span>
        {entryCanStart(entry) ? <Play size={15} aria-hidden="true"/> : <ArrowUpRight size={15} aria-hidden="true"/>}
      </button>)}
    </div> : null}
    <button type="button" className="secondary-button" disabled={!mapReady} onClick={() => setOpen(true)}>
      <Plus size={15} aria-hidden="true"/>{t('planConfigure')}</button>
    {!mapReady && <p className="info-copy">{t('planActiveMap')}</p>}
    {!open && problem && <p className="dialog-error" role="alert">{t(problem)}</p>}
    {open && <Modal title={t('planTitle')} closeLabel={t('close')} close={() => setOpen(false)} className="plan-calibration">
    <p className="info-copy">{t('planSequence')}</p>
    {saved && saved.length > 0 && <ul className="schedule-list shortcut-list">
      {saved.map(entry => {
        const current = entryCurrent(entry);
        const currentMode = modeMatches(entry.mode);
        return <li key={entry.id}><div>
          <b>{entry.name}</b><span>{t(entry.mode)} · {entry.calibration.mopPasses} {t('passes')} · {entry.calibration.roomIds.map(id => {
            const room = map.rooms.find(room => room.id === id); return room ? localizedRoom(room, false, t) : `#${id}`;
          }).join(' · ')}</span>
          {!current && <span role="status">{t(entry.format === 1 ? 'planLegacyReview' : 'planMapChanged')}</span>}
          {current && !currentMode && <span>{t('planModeRequired')}</span>}
          {current && !entry.strategy && <span>{t('planNoGoRequired')}</span>}
          {current && entry.strategy === 'rooms' && snapshot.deviceSettings?.customizedCleaning !== false && <span>{t('planCustomRequired')}</span>}
        </div><div className="feature-toolbar">
          <button type="button" className="primary-button" disabled={!entryCanStart(entry)}
            onClick={() => void start(entry.calibration, entry.mode)}>{t('start')}</button>
          <button type="button" className="secondary-button" disabled={locked} onClick={() => choose(entry)}>{t('planEdit')}</button>
          <button type="button" className="secondary-button" disabled={locked} onClick={() => void remove(entry)}>{t('removeShortcut')}</button>
        </div></li>;
      })}
    </ul>}
    <button type="button" className="secondary-button" disabled={locked} onClick={() => choose()}>{t('planNew')}</button>
    <form onSubmit={event => { event.preventDefault(); void submit('preview'); }}>
      <fieldset disabled={locked || drawing} className="plan-room-picker">
        <legend>{t('planSelectRooms')}</legend>
        {map.rooms.map(room => <label key={room.id}><input type="checkbox" checked={rooms.includes(room.id)} onChange={() => toggleRoom(room.id)}/>{localizedRoom(room, false, t)} (#{room.id})</label>)}
      </fieldset>
      <div className="plan-fields">
        <label>{t('planName')}<input maxLength={40} value={name} disabled={locked} onChange={event => setName(event.target.value)}/></label>
        <label>{t('mode')}<select aria-label={t('mode')} disabled={locked} value={mode} onChange={event => { setMode(event.target.value === 'mop' ? 'mop' : 'sweep'); resetReview(); }}>
          <option value="sweep">{t('sweep')}</option><option value="mop">{t('mop')} · {t('slow')}</option>
        </select></label>
        <label>{t('passes')}<select aria-label={t('passes')} disabled={locked} value={passes} onChange={event => { setPasses(event.target.value === '2' ? 2 : 1); resetReview(); }}>
          <option value="1">1</option><option value="2">2</option>
        </select></label>
        <label>{t('planMargin')}<input type="number" required min={0} max={65535} step={1} value={margin} disabled={locked}
          onChange={event => { setMargin(event.target.value); resetReview(); }}/></label>
        {map.noGo.length > 0 && <label>{t('planExistingNoGo')}<select value="" disabled={locked || drawing} onChange={event => {
          if (event.target.value === '') return;
          const area = map.noGo[Number(event.target.value)];
          if (area) { setBounds([...area]); setMargin('0'); resetReview(); }
        }}><option value="">{t('planChooseNoGo')}</option>{map.noGo.map((_, index) => <option key={index} value={index}>{t('noGo')} #{index+1}</option>)}</select></label>}
      </div>
      <div className="plan-actions">
        <button type="button" className="secondary-button" disabled={locked} aria-pressed={drawing}
          onClick={() => { setDrawing(!drawing); resetReview(); }}>{t('planDraw')}</button>
        {bounds && <button type="button" className="secondary-button" disabled={locked}
          onClick={() => { setBounds(undefined); setDrawing(false); resetReview(); }}>{t('planClear')}</button>}
        <button type="submit" className="primary-button" disabled={!draft || locked || drawing}>{t('planPreview')}</button>
      </div>
      {drawing && <p role="status">{t('planDrawHint')}</p>}
      <MapView map={map} deviceId={`plan-${device}`} demo={false} scope={drawing ? 'zone' : 'rooms'}
        rooms={rooms} toggleRoom={toggleRoom} maps={[]} mapId={map.id} setMapId={() => undefined}
        addZone={locked || !drawing ? undefined : area => { setBounds(area); setDrawing(false); resetReview(); }}
        canEdit={false} canSave={false} saveEdit={async () => undefined} t={t}
        planArea={{ exclusion: preview?.exclusion ?? bounds, path: stage?.path }}/>
      {preview && <>
        <p>{t('planPreviewLegend')}</p>
        <p className="plan-report" data-ready={!!strategy} role="status">{t(stage?.allRooms === false ? 'planEmptyRoom'
          : strategy === 'zones' ? 'planZonesReady' : strategy === 'rooms' ? 'planNativeReady' : 'planNoGoRequired')}</p>
        {!modeReady && <div className="plan-actions">
          <p role="status">{t('planModeRequired')}</p>
          {(snapshot.mode !== mode || snapshot.cleanGenius && snapshot.cleanGenius.level !== 'off') && snapshot.modes.includes(mode) && <button type="button" className="secondary-button"
            disabled={locked || !canStart} onClick={() => void prepareSetting({ kind: 'mode', value: mode })}>{t('planSetMode')}</button>}
          {mode === 'mop' && snapshot.mode === 'mop' && snapshot.route !== 'slow' && snapshot.routes.includes('slow') &&
            <button type="button" className="secondary-button" disabled={locked || !canStart}
              onClick={() => void prepareSetting({ kind: 'route', value: 'slow' })}>{t('planSetSlow')}</button>}
        </div>}
        {!settingsReady && <p role="status">{t('planCustomRequired')}</p>}
        <label className="plan-confirm"><input type="checkbox" checked={reviewed} disabled={busy}
          onChange={event => setReviewed(event.target.checked)}/>{t('planConfirm')}</label>
        <div className="plan-actions">
          {!strategy && stage?.allRooms !== false && !existingRestriction && restrictionEdit && containsExclusion(map.bounds, restrictionEdit) &&
            <button type="button" className="secondary-button" disabled={!reviewed || locked || !canStart || !!pendingRestriction.current}
            onClick={() => void addNoGo()}>{t('planAddNoGo')}</button>}
          {!strategy && existingRestriction && <p role="status">{t('planNoGoUnverified')}</p>}
          <button type="button" className="primary-button" disabled={!reviewed || locked || drawing || !name.trim()}
            onClick={() => void submit('save')}>{t('planSave')}</button>
          <button type="button" className="primary-button" disabled={!draft || !reviewed || locked || drawing || !strategy || !canStart || !modeReady || !settingsReady || uncertainStart}
            onClick={() => { if (draft) void start(draft, mode); }}>{t('start')}</button>
        </div>
      </>}
      {busy && <p role="status">{t('loading')}</p>}
      {notice && <p role="status">{t(notice)}</p>}
      {pendingRestriction.current && !busy && <button className="secondary-button" type="button" onClick={() => {
        pendingRestriction.current = undefined;
        resetReview();
        setNotice('planActiveMap');
      }}>{t('planCheckAgain')}</button>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
    </form>
  </Modal>}
  </section>;
}
