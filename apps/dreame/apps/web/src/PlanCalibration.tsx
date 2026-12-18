import { useEffect, useId, useRef, useState } from 'react';
import { MapPinOff, ChevronDown, ListChecks, Play, Plus, PencilLine, Trash2, Wind, Droplets, ShieldCheck, ShieldOff } from 'lucide-react';
import type { Bounds, Command, ExclusionMode, ExclusionSettings, Level, Receipt, Route, VacuumRoute, Water, LivingKitchenPreview, MapData, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
import { decodeExclusionRun, decodeLivingKitchenPreview, decodeSavedLivingKitchen } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { containsExclusion, livingKitchenCalibration } from './livingKitchenPlan';
import { localizedRoom, MapView } from './MapView';
import { Modal } from './Modal';
import { ShortcutLevelControls } from './ShortcutLevelControls';
import { suctionLabel } from './CleaningChoiceIcons';
import { changedShortcutIds, shortcutLevels, shortcutStartLevels, type ShortcutLevels } from './shortcutLevels';

type Operation = ExclusionMode | 'sequence';
type RunState = ReturnType<typeof decodeExclusionRun>;
type RunPhase = RunState['phase'];
const runLabels: Record<RunPhase, TextKey> = { idle: 'planIdle', preparing: 'planPreparing', sweeping: 'planSweeping', mopping: 'planMopping', restoring: 'planRestoring', recovery: 'planRecovery', completed: 'planCompleted', interrupted: 'planInterrupted', held: 'planHeld' };

export function PlanCalibration({ device, map, csrf, t, open, setOpen, snapshot, mapReady, readOnly, canStart, canStop, canCoordinate, canHold, run, cancel, engineVersion }: {
  device: string; map: MapData; csrf: string; t: (key: TextKey) => string;
  open: boolean; setOpen: (isOpen: boolean) => void; mapReady: boolean; readOnly?: boolean; snapshot: Snapshot; canStart: boolean; canStop: boolean; cancel: () => Promise<unknown>;
  engineVersion?: string;
  canCoordinate: boolean; canHold: boolean; run: (command: Command) => Promise<Receipt | undefined>;
}) {
  const base = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}`;
  const endpoint = `${base}/exclusion-plans`;
  const runEndpoint = `${base}/exclusion-run`;
  const [expanded, setExpanded] = useState(false);
  const shortcutPanel = useId();
  const [saved, setSaved] = useState<SavedLivingKitchen[]>();
  const publishedDefinitions = useRef<SavedLivingKitchen[]>([]);
  const [editing, setEditing] = useState<string>();
  const [renaming, setRenaming] = useState<SavedLivingKitchen>();
  const [renameValue, setRenameValue] = useState('');
  const editedVersion = useRef<SavedLivingKitchen | undefined>(undefined);
  const [name, setName] = useState('');
  const [rooms, setRooms] = useState<number[]>([]);
  const [bounds, setBounds] = useState<Bounds>();
  const [margin, setMargin] = useState('0');
  const [passes, setPasses] = useState<1 | 2>(2);
  const [sweepPasses, setSweepPasses] = useState<1 | 2>(1);
  const [operation, setOperation] = useState<Operation>('sequence');
  const [settings, setSettings] = useState<ExclusionSettings>({ route: 'slow' });
  const [drawing, setDrawing] = useState(false);
  const [preview, setPreview] = useState<LivingKitchenPreview>();
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const [runState, setRunState] = useState<RunState>();
  const runPhase = runState?.phase;
  const [override, setOverride] = useState<Record<string, 1 | 2>>({});
  const [levelOverrides, setLevelOverrides] = useState<Record<string, ShortcutLevels>>({});
  const supportsLevels = runState?.levelOverrides === true;
  const extendedOverrides = runState?.shortcutRunOverrides === true;
  const sweepRouteSupport = extendedOverrides && runState?.shortcutSweepRoute === true;
  const vacuumRoutes = sweepRouteSupport && snapshot.connection === 'online' ? snapshot.vacuumRoutes ?? [] : [];
  function resetLevels(id: string) {
    setLevelOverrides(old => { const next = {...old}; delete next[id]; return next; });
    setOverride(old => { const next = {...old}; delete next[id]; return next; });
  }
  function publishSaved(value: SavedLivingKitchen[], refreshed = false) {
    const changed = changedShortcutIds(publishedDefinitions.current, value);
    publishedDefinitions.current = value;
    if (changed.size) {
      setLevelOverrides(old => Object.fromEntries(Object.entries(old).filter(([id]) => !changed.has(id))));
      setOverride(old => Object.fromEntries(Object.entries(old).filter(([id]) => !changed.has(id))));
      if (refreshed) setNotice('planDefinitionsChanged');
    }
    setSaved(value);
  }
  const [problem, setProblem] = useState<TextKey>();
  const [notice, setNotice] = useState<TextKey>();
  const [draftRevision, setDraftRevision] = useState(map.revision);
  const held = runPhase === 'held';
  const active = snapshot.exclusionBusy === true || !runPhase || !['idle', 'completed', 'interrupted', 'held'].includes(runPhase);
  // Do not send the new settings to an older bridge which cannot manage them.
  const compatible = runState?.restriction !== undefined;
  const coordinated = snapshot.coordinationArmed === true;
  const locked = busy || readOnly || !mapReady || saved === undefined;
  const unavailable = locked || !compatible || active;
  const editLocked = locked || !coordinated && held && runState?.plan === editing;
  const resizeLimits: Bounds | undefined = bounds && Number.isInteger(Number(margin)) && Number(margin) >= 0
    ? [map.bounds[0] + Number(margin), map.bounds[1] + Number(margin), map.bounds[2] - Number(margin), map.bounds[3] - Number(margin)] : undefined;
  const hasSweep = operation !== 'mop';
  const hasMop = operation !== 'sweep';
  const owner = (entry: SavedLivingKitchen) => runState?.plan === entry.id && runState?.floor === map.id;
  const permanent = (entry: SavedLivingKitchen) => {
    const [a,b,c,d] = entry.calibration.tableExclusion;
    const m = entry.calibration.marginMm;
    return map.noGo.some(rect => containsExclusion(rect, [a-m,b-m,c+m,d+m]));
  };
  const mapChanged = draftRevision !== map.revision;
  const draft = !mapChanged ? livingKitchenCalibration(map, bounds, margin === '' ? NaN : Number(margin), operation === 'sweep' ? sweepPasses : passes, rooms) : undefined;
  const mode: ExclusionMode = operation === 'sweep' ? 'sweep' : 'mop';
  const validPreview = !!preview && (operation !== 'mop' ? preview.sweep.allRooms !== false : true) && (operation !== 'sweep' ? preview.mop.allRooms !== false : true);
  const roomNames = (ids: number[]) => ids.map(id => { const room = map.rooms.find(r => r.id === id); return room ? localizedRoom(room, false, t) : `#${id}`; }).join(' · ');

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const version = generation.current;
      // A failed read is retried even while the panel is closed: the engine answers
      // only once it has restarted and loaded the map, and nothing else asks again.
      let failed = false;
      try {
        const value = await read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && version === generation.current && !inFlight.current) {
          publishSaved(value, true);
          setProblem(old => old === 'planLoadFailed' || old === 'planBridgeUpdate' ? undefined : old);
        }
      } catch (error) {
        failed = !(error instanceof ApiError && error.status === 404);
        if (!controller.signal.aborted && version === generation.current && !inFlight.current) {
          setSaved(undefined);
          setProblem(error instanceof ApiError && error.status === 404 ? 'planBridgeUpdate' : 'planLoadFailed');
        }
      }
      if ((expanded || failed) && !controller.signal.aborted) timer = setTimeout(refresh, 3000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [endpoint, open, expanded]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const requestGeneration = generation.current;
      try {
        const result = await read(runEndpoint, decodeExclusionRun, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && requestGeneration === generation.current) setRunState(result);
      } catch { if (!controller.signal.aborted && requestGeneration === generation.current) setRunState(undefined); }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [runEndpoint, snapshot.exclusionBusy]);
  useEffect(() => { setPreview(undefined); setReviewed(false); setDrawing(false); }, [map.revision]);

  function clearMark() { setBounds(undefined); setDrawing(false); resetReview(); }
  function resetReview() { setReviewed(false); setPreview(undefined); setProblem(undefined); setNotice(undefined); }
  function choose(entry?: SavedLivingKitchen) {
    editedVersion.current = entry;
    resetReview(); setDrawing(false); setDraftRevision(map.revision); setEditing(entry?.id); setName(entry?.name ?? '');
    setOperation(entry?.sweepPasses ? 'sequence' : entry?.mode ?? 'sequence'); setPasses(entry?.mode === 'mop' ? entry.calibration.mopPasses : 2);
    setSweepPasses(entry?.mode === 'sweep' ? entry.calibration.mopPasses : entry?.sweepPasses ?? 1);
    setSettings(entry ? { ...entry.settings, route: entry.settings?.route ?? 'slow' } : {
      route: 'slow', suction: snapshot.suctionLevels.includes('standard') ? 'standard' : snapshot.suction,
      ...(typeof snapshot.wetness === 'number' ? { wetness: snapshot.wetness } : { water: snapshot.water ?? undefined }),
    });
    if (entry && (entry.calibration.revision === map.revision || entry.baseSignature) && entry.calibration.roomIds.every(id => map.rooms.some(room => room.id === id))) {
      setRooms([...entry.calibration.roomIds]); setBounds([...entry.calibration.tableExclusion]); setMargin(String(entry.calibration.marginMm));
    } else {
      setRooms([]); setBounds(undefined); setMargin('0');
      if (entry) setNotice('planMapChanged');
    }
    setExpanded(true); setOpen(true);
  }
  function toggleRoom(id: number) {
    if (editLocked || drawing || mapChanged) return;
    setRooms(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]); resetReview();
  }
  async function submit(action: 'preview' | 'save') {
    if (!draft || editLocked || drawing || inFlight.current || action === 'save' && (!validPreview || !reviewed || !name.trim())) return;
    inFlight.current = true; setBusy(true); setProblem(undefined); setNotice(undefined);
    generation.current++;
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', { action, calibration: draft,
        ...(action === 'save' && { previous: editing ?? null, expected: editedVersion.current, name: name.trim(), mode, sweepPasses: operation === 'sequence' ? sweepPasses : null, settings: { ...settings, sweepRoute: hasSweep ? settings.sweepRoute : undefined } }),
      }, csrf);
      publishSaved(result.saved); setPreview(result.preview ?? undefined); setReviewed(false);
      if (action === 'save') { if (editing) resetLevels(editing); setEditing(result.saved.find(entry => entry.name === name.trim())?.id); setNotice('planSaved'); setOpen(false); }
    } catch (error) { setProblem(error instanceof ApiError && error.status === 422 ? 'planInvalidTable' : error instanceof ApiError && error.status === 409 ? 'planConflict' : 'planLoadFailed'); }
    finally { generation.current++; inFlight.current = false; setBusy(false); }
  }
  async function remove(entry: SavedLivingKitchen) {
    if (locked || !coordinated && held && owner(entry) || inFlight.current || !window.confirm(`${t('removeShortcut')} ${entry.name}?`)) return;
    inFlight.current = true; setBusy(true); setProblem(undefined);
    generation.current++;
    try { const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', { action: 'remove', id: entry.id, expected: entry }, csrf); publishSaved(result.saved); resetLevels(entry.id); }
    catch { setProblem('planConflict'); } finally { generation.current++; inFlight.current = false; setBusy(false); }
  }
  async function rename() {
    if (!renaming || inFlight.current || !renameValue.trim() || renameValue.trim() === renaming.name) return;
    inFlight.current = true; setBusy(true); setProblem(undefined); setNotice(undefined);
    generation.current++;
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST',
        { action: 'rename', id: renaming.id, expected: renaming, name: renameValue }, csrf);
      publishSaved(result.saved); setRenaming(undefined); setNotice('planSaved');
    } catch { setProblem('planConflict'); }
    finally { generation.current++; inFlight.current = false; setBusy(false); }
  }
  function changeStage(stage: 'sweep' | 'mop') {
    const next = operation === 'sequence' ? (stage === 'sweep' ? 'mop' : 'sweep') : operation === stage ? operation : 'sequence';
    setOperation(next); resetReview();
  }
  async function perform(entry: SavedLivingKitchen, action: 'start' | 'apply' | 'remove') {
    if (unavailable || !canStart || inFlight.current || entry.format !== 2 || (held && !owner(entry)) ||
        (action === 'apply' && held) || (action === 'remove' && !held)) return;
    if (coordinated && (held || !map.revision || action === 'remove' ||
        (action === 'apply' ? !canHold || permanent(entry) : !canCoordinate))) return;
    const levels = shortcutStartLevels(entry, levelOverrides[entry.id]);
    const selectedRoute = shortcutLevels(entry, levelOverrides[entry.id]).sweepRoute;
    if (action === 'start' && selectedRoute !== undefined && !vacuumRoutes.includes(selectedRoute)) { setProblem('sweepRouteUnavailable'); return; }
    if (action === 'start' && (Object.keys(levels).length && !supportsLevels ||
        !extendedOverrides && (levels.water !== undefined || levels.wetness !== undefined || levels.sweepPasses !== undefined))) { setProblem('planBridgeUpdate'); return; }
    if (action === 'start' && (levels.wetness !== undefined && typeof snapshot.wetness !== 'number' ||
        levels.water !== undefined && !(snapshot.waterLevels ?? []).includes(levels.water))) { setProblem('planMoistureUnavailable'); return; }
    inFlight.current = true; setBusy(true); setProblem(undefined); setNotice(undefined);
    generation.current++;
    try {
      if (coordinated) {
        const request = { kind: 'coordinatedShortcut', floor: map.id, revision: map.revision!, shortcut: entry } as const;
        const receipt = await run(action === 'apply' ? { ...request, mapOnly: true, overrides: {} } :
          { ...request, overrides: { passes: override[entry.id] ?? entry.calibration.mopPasses, ...levels } });
        if (receipt?.status === 'submitted') {
          if (action === 'start') resetLevels(entry.id);
          setOpen(false);
        }
        return;
      }
      const result = await read(runEndpoint, decodeExclusionRun, 'POST', { id: entry.id, action,
        ...(action === 'start' ? { passes: override[entry.id] ?? entry.calibration.mopPasses, ...levels } : {}),
        ...(extendedOverrides && action !== 'remove' ? { expected: entry } : {}) }, csrf);
      generation.current++; setRunState(result); setOpen(false);
      if (action === 'start') resetLevels(entry.id);
    } catch {
      generation.current++; setProblem(action === 'start' ? 'planRunRejected' : 'planManualFailed');
      // The bridge may have accepted an operation even if the response was lost.
      setRunState(undefined);
    } finally { inFlight.current = false; setBusy(false); }
  }
  const suctionLevels = Array.from(new Set([...snapshot.suctionLevels, ...(settings.suction ? [settings.suction] : [])]));
  // Mopping routes are mode-dependent in the live snapshot (empty during vacuum).
  // Offer the documented mopping routes; the bridge verifies capability after switching.
  const routes: Route[] = ['slow', 'intensive', 'standard', 'quick'];
  const waterLevels = Array.from(new Set([...(snapshot.waterLevels ?? []), ...(settings.water ? [settings.water] : [])]));
  const patchSettings = (patch: Partial<ExclusionSettings>) => { setSettings(old => ({ ...old, ...patch })); resetReview(); };
  return <section className="control-group plan-card" aria-label={t('planTitle')}>
    <button type="button" className="plan-disclosure" aria-expanded={expanded} aria-controls={shortcutPanel} onClick={() => setExpanded(value => !value)}>
      <ListChecks size={21} aria-hidden="true"/><span>{t('planShortcuts')}</span>{saved !== undefined && <b className="plan-count" aria-hidden="true">{saved.length}</b>}
      {held && <MapPinOff className="plan-held-indicator" size={17} aria-hidden="true" />}
      <ChevronDown className="plan-chevron" size={19} aria-hidden="true"/>
    </button>
    <div className="plan-disclosure-content" id={shortcutPanel} hidden={!expanded}>
    {runPhase && runPhase !== 'idle' && <p className="plan-run-status" role="status">{t(held && runState?.restriction !== 'active' ? 'planHeldUnverified' : runLabels[runPhase])}</p>}
    {runPhase && active && !snapshot.sharedRun?.mapHold && <button type="button" className="secondary-button" disabled={!canStop} onClick={() => void cancel()}>{t('cancelWork')}</button>}
    {!runPhase && <p className="info-copy">{t('planRunUnavailable')}</p>}
    {runPhase && !compatible && <p role="alert" className="dialog-error">{t('planBridgeUpdate')}</p>}
    {held && runState?.floor !== map.id && <p role="status">{t('planHeldOtherFloor')}</p>}
    {saved?.length ? <div className="plan-quick-list">{saved.map(entry => {
      const count = override[entry.id] ?? entry.calibration.mopPasses;
      const selectedRoute = shortcutLevels(entry, levelOverrides[entry.id]).sweepRoute;
      const owns = owner(entry);
      const current = entry.format === 2 && (!!entry.baseSignature || entry.calibration.revision === map.revision || held && owns);
      const restriction = !runState || !mapReady ? 'unknown' : owns && (active || held) ? runState.restriction ?? 'unknown' : (active || held) ? 'unknown' : permanent(entry) ? 'permanent' : 'inactive';
      const canUse = !unavailable && canStart && current && (!held || owns);
      const canEdit = !locked && (coordinated || !(held && owns));
      const restrictionLabel: Record<string, TextKey> = { inactive: 'planRestrictionOff', active: 'planRestrictionOn', permanent: 'planRestrictionPermanent', unknown: 'planRestrictionUnknown' };
      return <article key={entry.id} className="plan-shortcut-tile">
        <div className="plan-tile-title"><strong dir="auto">{entry.name}</strong><button type="button" className="icon-button" disabled={!canEdit} aria-label={`${t('planEdit')} ${entry.name}`} onClick={() => choose(entry)}><PencilLine size={15}/></button><button type="button" className="icon-button" disabled={!canEdit} aria-label={`${t('removeShortcut')} ${entry.name}`} onClick={() => void remove(entry)}><Trash2 size={15}/></button></div>
        <button type="button" className="text-button" disabled={busy || !coordinated && held && owns}
          onClick={() => { setRenaming(entry); setRenameValue(entry.name); setProblem(undefined); }}>{t('planRename')}</button>
        <small>{roomNames(entry.calibration.roomIds)}</small>
        <ShortcutLevelControls entry={entry} levels={snapshot.suctionLevels} override={levelOverrides[entry.id]}
          disabled={!canUse || !supportsLevels} extended={extendedOverrides} vacuumRoutes={vacuumRoutes}
          wetnessAvailable={typeof snapshot.wetness === 'number'} waterLevels={snapshot.waterLevels ?? []}
          t={t} reset={() => resetLevels(entry.id)}
          change={patch => setLevelOverrides(old => ({...old, [entry.id]: {...old[entry.id], ...patch}}))}/>
        {!supportsLevels && compatible && <small>{t('planLevelsBridgeUpdate')}{engineVersion && <> · {t('engineVersion')}: <bdi>{engineVersion}</bdi></>}</small>}
        <div className="plan-stage-line"><span>{t(entry.mode === 'mop' ? 'planMopPasses' : 'planSweepPasses')}</span>
          <div className="plan-segment" role="group" aria-label={`${entry.name} ${t('passes')}`}>{([1,2] as const).map(n => <button type="button" key={n} disabled={unavailable || held && !owns} aria-pressed={count === n} onClick={() => setOverride(prev => ({...prev,[entry.id]:n}))}>×{n}</button>)}</div>
        </div>
        <div className="plan-restriction-state" data-state={restriction} role="status"><MapPinOff size={16}/>{t(restrictionLabel[restriction])}</div>
        <button type="button" className="primary-button plan-run-button" disabled={!canUse || coordinated && (!canCoordinate || held) || (selectedRoute !== undefined && !vacuumRoutes.includes(selectedRoute))} onClick={() => void perform(entry, 'start')}><Play size={15}/>{t('start')}</button>
        <div className="plan-manual-actions">
          <button type="button" className="secondary-button" disabled={!canUse || held || restriction !== 'inactive' || coordinated && !canHold} onClick={() => void perform(entry, 'apply')}><ShieldCheck size={16}/>{t('planManualApply')}</button>
          {!coordinated && <button type="button" className="secondary-button" disabled={!canUse || !held || !owns} onClick={() => void perform(entry, 'remove')}><ShieldOff size={16}/>{t('planManualRemove')}</button>}
        </div>
        {!current && <small>{t('planReview')}</small>}
      </article>;
    })}</div> : <p className="info-copy">{t('planSequence')}</p>}
    <button type="button" className="secondary-button" disabled={locked} onClick={() => choose()}><Plus size={15}/>{t('planNew')}</button>
    {coordinated && !canCoordinate && !active && <p className="info-copy">{t('coordinatedWaitingExecutor')}</p>}
    {coordinated && !canHold && !active && !snapshot.sharedRun && <p className="info-copy">{t(
      snapshot.coordinationUnknown ? 'coordinationUnknown' :
        canCoordinate ? 'mapHoldExecutorUpdate' : 'mapHoldUnavailable')}</p>}
    {!mapReady && <p className="info-copy">{t('planActiveMap')}</p>}
    {!open && problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
    {!open && notice && <p role="status">{t(notice)}</p>}
    </div>
    {!expanded && (held || (active && runPhase) || problem) && <div className="plan-compact-status" role={problem ? 'alert' : 'status'}>{t(problem ?? (held ? (runState?.restriction === 'active' ? 'planRestrictionOn' : 'planHeldUnverified') : runLabels[runPhase!]))}</div>}
    {!expanded && runPhase && active && !snapshot.sharedRun?.mapHold && <button type="button" className="secondary-button" disabled={!canStop} onClick={() => void cancel()}>{t('cancelWork')}</button>}
    {renaming && <Modal title={t('planRename')} closeLabel={t('close')} close={() => { if (!busy) setRenaming(undefined); }} className="plan-calibration">
      <form onSubmit={event => { event.preventDefault(); void rename(); }}>
        <div className="plan-fields"><label>{t('planName')}<input value={renameValue} maxLength={40} disabled={busy} onChange={event => setRenameValue(event.target.value)}/></label></div>
        {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
        {problem && saved?.find(entry => entry.id === renaming.id && entry !== renaming) &&
          <button type="button" className="secondary-button" onClick={() => {
            const latest = saved?.find(entry => entry.id === renaming.id);
            if (latest) { setRenaming(latest); setRenameValue(latest.name); setProblem(undefined); }
          }}>{t('planReloadName')}</button>}
        <button type="submit" className="primary-button" disabled={busy || !renameValue.trim() || renameValue.trim() === renaming.name}>{t('planSave')}</button>
      </form>
    </Modal>}
    {open && <Modal title={t('planTitle')} closeLabel={t('close')} close={() => setOpen(false)} className="plan-calibration">
      <p className="info-copy">{t('planSequence')}</p>
      {mapChanged && <div role="alert"><p>{t('planMapChanged')}</p><button className="secondary-button" type="button" onClick={() => choose(saved?.find(entry => entry.id === editing))}>{t('planCheckAgain')}</button></div>}
      <form onSubmit={event => { event.preventDefault(); void submit('preview'); }}>
        <div className="plan-fields"><label>{t('planName')}<input maxLength={40} value={name} disabled={editLocked} onChange={event => setName(event.target.value)}/></label>
        </div>
        <div className="plan-stage-picker" aria-label={t('mode')}>
          <div className="plan-stage-config" data-enabled={hasSweep}>
            <label className="plan-stage-toggle"><Wind size={20}/><strong>{t('sweep')}</strong><input type="checkbox" checked={hasSweep} disabled={editLocked || !hasMop} onChange={() => changeStage('sweep')}/></label>
            {hasSweep && <div className="plan-fields"><label>{t('planSweepPasses')}<select value={sweepPasses} disabled={editLocked} onChange={e => { const n = e.target.value === '2' ? 2 : 1; setSweepPasses(n); resetReview(); }}><option value="1">1</option><option value="2">2</option></select></label>
              <label>{t('suction')}<select value={settings.suction ?? ''} disabled={editLocked} onChange={e => patchSettings({suction: (e.target.value || undefined) as Level | undefined})}><option value="">{t('planDeviceLevel')}</option>{suctionLevels.map(level => <option key={level} value={level}>{t(suctionLabel(level, suctionLevels))}</option>)}</select></label>
              {(vacuumRoutes.length > 0 || settings.sweepRoute !== undefined) && <label>{t('sweepRoute')}<select value={settings.sweepRoute ?? ''} disabled={editLocked || !sweepRouteSupport} onChange={e => patchSettings({sweepRoute: (e.target.value || undefined) as VacuumRoute | undefined})}>
                <option value="">{t('planCurrentRoute')}</option>{Array.from(new Set([...vacuumRoutes, ...(settings.sweepRoute ? [settings.sweepRoute] : [])])).map(route => <option key={route} value={route} disabled={!vacuumRoutes.includes(route)}>{t(route)}</option>)}
              </select></label>}</div>}
          </div>
          <div className="plan-stage-config" data-enabled={hasMop}>
            <label className="plan-stage-toggle"><Droplets size={20}/><strong>{t('mop')}</strong><input type="checkbox" checked={hasMop} disabled={editLocked || !hasSweep} onChange={() => changeStage('mop')}/></label>
            {hasMop && <div className="plan-fields"><label>{t('planMopPasses')}<select value={passes} disabled={editLocked} onChange={e => {setPasses(e.target.value === '2' ? 2 : 1); resetReview();}}><option value="1">1</option><option value="2">2</option></select></label>
              <label>{t('planMopRoute')}<select value={settings.route ?? 'slow'} disabled={editLocked} onChange={e => patchSettings({route: e.target.value as Route})}>{routes.map(route => <option key={route} value={route}>{t(route)}</option>)}</select></label>
              {typeof snapshot.wetness === 'number' || settings.wetness !== undefined ? <label>{t('wetness')}<select value={settings.wetness ?? ''} disabled={editLocked} onChange={e => patchSettings({wetness: e.target.value === '' ? undefined : Number(e.target.value), water: undefined})}><option value="">{t('planDeviceLevel')}</option>{Array.from({length:32}, (_,i) => i+1).map(n => <option key={n} value={n}>{n}/32</option>)}</select></label> : <label>{t('water')}<select value={settings.water ?? ''} disabled={editLocked} onChange={e => patchSettings({water: (e.target.value || undefined) as Water | undefined, wetness: undefined})}><option value="">{t('planDeviceLevel')}</option>{waterLevels.map(level => <option key={level} value={level}>{t(level)}</option>)}</select></label>}
            </div>}
          </div>
        </div>
        {hasSweep && hasMop && <p className="plan-flow-hint"><Wind size={16}/> {t('sweep')} → <Droplets size={16}/> {t('mop')} · {t('planAutoSettings')}</p>}
        <p className="plan-map-hint"><strong>{t('planTapRooms')}</strong><span>{rooms.length} {t('selected')}{rooms.length ? ` · ${roomNames(rooms)}` : ''}</span></p>
        <div className="plan-fields"><label>{t('planMargin')}<input type="number" min={0} max={65535} step={1} value={margin} disabled={editLocked} onChange={e => {setMargin(e.target.value); resetReview();}}/></label></div>
        <div className="plan-actions"><button type="button" className="secondary-button" disabled={editLocked || mapChanged} aria-pressed={drawing} onClick={() => {setDrawing(!drawing); resetReview();}}>{t('planDraw')}</button>
          {bounds && <button type="button" className="secondary-button" disabled={editLocked} onClick={clearMark}>{t('planClear')}</button>}
          <button type="submit" className="primary-button" disabled={!draft || editLocked || drawing}>{t('planPreview')}</button></div>
        {drawing && <p role="status">{t('planDrawHint')}</p>}
        {!drawing && bounds && <p className="plan-resize-hint">{t('planResizeHint')}</p>}
        <MapView map={map} deviceId={`plan-${device}`} demo={false} scope={drawing ? 'zone' : 'rooms'} scopeLocked={editLocked || mapChanged} rooms={rooms} toggleRoom={toggleRoom} maps={[]} mapId={map.id} setMapId={() => undefined}
          canEdit={false} canSave={false} saveEdit={async () => undefined} t={t}
          planArea={{exclusion: preview?.exclusion ?? bounds, resize: !editLocked && !drawing && !mapChanged && bounds ? { bounds, limits: resizeLimits ?? map.bounds, onChange: area => {setBounds(area); resetReview();}, onRemove: clearMark } : undefined, path: preview?.[mode].path, onMark: !editLocked && drawing && !mapChanged ? area => {setBounds(area); setDrawing(false); resetReview();} : undefined}}/>
        {preview && <><p>{t('planPreviewLegend')}</p><p className="plan-report" data-ready={validPreview}>{t(validPreview ? 'planTemporaryReady' : 'planEmptyRoom')}</p>
          <label className="plan-confirm"><input type="checkbox" checked={reviewed} disabled={editLocked} onChange={e => setReviewed(e.target.checked)}/>{t('planConfirm')}</label>
          <button type="button" className="primary-button" disabled={editLocked || !reviewed || !validPreview || !draft || !name.trim()} onClick={() => void submit('save')}>{t('planSave')}</button></>}
        {busy && <p role="status">{t('loading')}</p>}{notice && <p role="status">{t(notice)}</p>}{problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
      </form>
    </Modal>}
  </section>;
}
