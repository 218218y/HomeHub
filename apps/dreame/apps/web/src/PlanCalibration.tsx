import { useEffect, useRef, useState } from 'react';
import type { Bounds, Command, ExclusionMode, LivingKitchenPreview, MapData, MapEdit, Receipt, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
import { decodeLivingKitchenPreview, decodeSavedLivingKitchen } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { livingKitchenCalibration } from './livingKitchenPlan';
import { localizedRoom, MapView } from './MapView';
import { Modal } from './Modal';

export function PlanCalibration({ device, map, csrf, t, close, snapshot, canStart, run, saveMapEdit }: {
  device: string; map: MapData; csrf: string; t: (key: TextKey) => string; close: () => void;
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
  const [notice, setNotice] = useState<TextKey>();
  const [problem, setProblem] = useState<TextKey>();
  const draft = livingKitchenCalibration(map, bounds, margin === '' ? NaN : Number(margin), passes, rooms);
  const locked = busy || saved === undefined;
  const stage = preview?.[mode];
  const strategy = stage?.zones ? 'zones' : preview?.nativeRooms && stage && stage.minimumZones > 0 ? 'rooms' : undefined;
  const modeReady = snapshot.mode === mode && (mode !== 'mop' || snapshot.route === 'slow')
    && (!snapshot.cleanGenius || snapshot.cleanGenius.level === 'off');
  const existingRestriction = preview && map.noGo.some(([x0,y0,x1,y1]) =>
    x0 <= preview.exclusion[0] && y0 <= preview.exclusion[1] && x1 >= preview.exclusion[2] && y1 >= preview.exclusion[3]);
  const settingsReady = strategy !== 'rooms' || snapshot.deviceSettings?.customizedCleaning === false;

  useEffect(() => {
    const controller = new AbortController();
    read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setSaved(value);
    }).catch(() => { if (!controller.signal.aborted) setProblem('planLoadFailed'); });
    return () => controller.abort();
  }, [endpoint]);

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
    if (locked || inFlight.current || !canStart) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try {
      const result = await run({ kind: 'exclusionClean', mapId: map.id, calibration, mode: desired });
      // Never retry automatically; the command journal handles an uncertain receipt.
      if (result) close();
      else setProblem('planStartFailed');
    } catch { setProblem('planStartFailed'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function addNoGo() {
    if (!preview || !reviewed || locked || inFlight.current || !canStart || strategy || existingRestriction
        || !window.confirm(t('planNoGoConfirm'))) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    try {
      const result = await saveMapEdit({ kind: 'noGo', bounds: preview.exclusion });
      if (result) close();
      else setProblem('planStartFailed');
    } catch { setProblem('planStartFailed'); }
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
  return <Modal title={t('planTitle')} closeLabel={t('close')} close={close} className="plan-calibration">
    <p className="info-copy">{t('planSequence')}</p>
    {saved && saved.length > 0 && <ul className="schedule-list shortcut-list">
      {saved.map(entry => {
        const current = entry.format === 2 && entry.calibration.revision === map.revision;
        const currentMode = snapshot.mode === entry.mode && (entry.mode !== 'mop' || snapshot.route === 'slow')
          && (!snapshot.cleanGenius || snapshot.cleanGenius.level === 'off');
        return <li key={entry.id}><div>
          <b>{entry.name}</b><span>{t(entry.mode)} · {entry.calibration.mopPasses} {t('passes')} · {entry.calibration.roomIds.map(id => {
            const room = map.rooms.find(room => room.id === id); return room ? localizedRoom(room, false, t) : `#${id}`;
          }).join(' · ')}</span>
          {!current && <span role="status">{t(entry.format === 1 ? 'planLegacyReview' : 'planMapChanged')}</span>}
          {current && !currentMode && <span>{t('planModeRequired')}</span>}
          {current && !entry.strategy && <span>{t('planNoGoRequired')}</span>}
          {current && entry.strategy === 'rooms' && snapshot.deviceSettings?.customizedCleaning !== false && <span>{t('planCustomRequired')}</span>}
        </div><div className="feature-toolbar">
          <button type="button" className="primary-button" disabled={locked || !canStart || !current || !currentMode || !entry.strategy ||
              (entry.strategy === 'rooms' && snapshot.deviceSettings?.customizedCleaning !== false)}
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
        <label>{t('mode')}<select disabled={locked} value={mode} onChange={event => { setMode(event.target.value === 'mop' ? 'mop' : 'sweep'); resetReview(); }}>
          <option value="sweep">{t('sweep')}</option><option value="mop">{t('mop')} · {t('slow')}</option>
        </select></label>
        <label>{t('passes')}<select disabled={locked} value={passes} onChange={event => { setPasses(event.target.value === '2' ? 2 : 1); resetReview(); }}>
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
        <p role="status">{strategy === 'zones' ? t('planZonesReady') : strategy === 'rooms' ? t('planNativeReady') : t('planNoGoRequired')}</p>
        {!modeReady && <div className="plan-actions">
          <p role="status">{t('planModeRequired')}</p>
          {snapshot.mode !== mode && snapshot.modes.includes(mode) && <button type="button" className="secondary-button"
            disabled={locked || !canStart} onClick={() => void prepareSetting({ kind: 'mode', value: mode })}>{t('planSetMode')}</button>}
          {mode === 'mop' && snapshot.mode === 'mop' && snapshot.route !== 'slow' && snapshot.routes.includes('slow') &&
            <button type="button" className="secondary-button" disabled={locked || !canStart}
              onClick={() => void prepareSetting({ kind: 'route', value: 'slow' })}>{t('planSetSlow')}</button>}
        </div>}
        {!settingsReady && <p role="status">{t('planCustomRequired')}</p>}
        <label className="plan-confirm"><input type="checkbox" checked={reviewed} disabled={busy}
          onChange={event => setReviewed(event.target.checked)}/>{t('planConfirm')}</label>
        <div className="plan-actions">
          {!strategy && !existingRestriction && <button type="button" className="secondary-button" disabled={!reviewed || locked || !canStart}
            onClick={() => void addNoGo()}>{t('planAddNoGo')}</button>}
          {!strategy && existingRestriction && <p role="status">{t('planNoGoUnverified')}</p>}
          <button type="button" className="primary-button" disabled={!reviewed || locked || drawing || !name.trim()}
            onClick={() => void submit('save')}>{t('planSave')}</button>
          <button type="button" className="primary-button" disabled={!draft || !reviewed || locked || drawing || !strategy || !canStart || !modeReady || !settingsReady}
            onClick={() => { if (draft) void start(draft, mode); }}>{t('start')}</button>
        </div>
      </>}
      {busy && <p role="status">{t('loading')}</p>}
      {notice && <p role="status">{t(notice)}</p>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
    </form>
  </Modal>;
}
