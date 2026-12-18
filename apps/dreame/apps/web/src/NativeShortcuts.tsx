import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Droplets, ListOrdered, Pencil, Play, RefreshCw, Plus, Repeat2, ShieldCheck, Trash2, Type, Wind } from 'lucide-react';
import type { Bounds, Command, MapData, NativeShortcutDetail, NativeShortcutEdit, NativeShortcutList, NativeShortcutTask, Receipt, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
import { decodeNativeShortcut, decodeNativeShortcuts, decodeNativeShortcutWrite, decodeSavedLivingKitchen } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { localizedRoom } from './MapView';
import { Modal } from './Modal';
import { LazySection, lazyComponent } from './LazySection';
import { shortcutDraft, type NativeDraft } from './nativeShortcutDraft';
import { nativeShortcutCanStart, nativeShortcutObservationMatches, nativeShortcutStartCommand } from './nativeShortcutObservation';
import { RouteIcon, SuctionIcon } from './CleaningChoiceIcons';
import { ShortcutMapPreview } from './ShortcutMapPreview';
import { readZonePreference, waitFor, writeZonePreference, zoneBounds, zoneCommand, zoneHeld, zoneNeedsDecision, zoneStatus, zoneSupported, type ZonePreference, type ZoneStatus } from './nativeShortcutZone';

const NativeShortcutEditor = lazyComponent(async () => (await import('./NativeShortcutEditor')).NativeShortcutEditor);

export function NativeShortcuts({ device, map, csrf, canStart, canStartHeld, canStop, snapshot, coordinationFresh, run, t }: {
  device: string; map?: MapData; csrf?: string; canStart: boolean; canStop: boolean;
  // The robot can take a start while the shortcut's own temporary zone is held.
  canStartHeld: boolean; snapshot: Snapshot; coordinationFresh: boolean;
  run: (command: Command, held?: { request: string; refused: () => void }) => Promise<Receipt | undefined>; t: (key: TextKey) => string;
}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<number>();
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [receipt, setReceipt] = useState<TextKey>();
  const activeStart = useRef(false);
  const [starting, setStarting] = useState(false);
  const [draft, setDraft] = useState<NativeDraft>();
  const [writing, setWriting] = useState(false);
  const [writeNotice, setWriteNotice] = useState<TextKey>();
  const activeWrite = useRef(false);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;
  const plansEndpoint = map?.id ? `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}/exclusion-plans` : undefined;
  const [plans, setPlans] = useState<SavedLivingKitchen[]>();
  const [plansFailed, setPlansFailed] = useState(false);
  // The one start flow that may be waiting for a hold; closed when this page goes away.
  const startFlight = useRef<AbortController | undefined>(undefined);
  const [preference, setPreference] = useState<ZonePreference>(() => readZonePreference(device));
  // What a flow that waits for the hold to appear must see: the newest props and reads.
  const latest = useRef<{ snapshot: Snapshot; coordinationFresh: boolean; canStartHeld: boolean; map?: MapData;
    run: typeof run; catalogue?: NativeShortcutList; details?: NativeShortcutDetail; loading: boolean; problem?: TextKey }>(
    { snapshot, coordinationFresh, canStartHeld, run, loading: false });

  useEffect(() => () => { activeRead.current?.abort(); }, [endpoint]);
  useEffect(() => {
    const cancel = () => startFlight.current?.abort();
    window.addEventListener('pagehide', cancel);
    return () => { cancel(); window.removeEventListener('pagehide', cancel); };
  }, [device, snapshot.runtimeGeneration]);

  useEffect(() => {
    // Plans of another map or an earlier read are never shown while a new read is under way.
    setPlans(undefined);
    setPlansFailed(false);
    if (!open || !plansEndpoint) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A restarting engine refuses until it has selected the robot and loaded the map,
    // so a failed read is asked again while this dialog stays open.
    const load = () => read(plansEndpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setPlans(value); setPlansFailed(false); } })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPlansFailed(true);
        timer = setTimeout(load, 3000);
      });
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, plansEndpoint, map?.revision]);

  const refresh = useCallback(async (id: number | undefined): Promise<boolean> => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    setLoading(true);
    setProblem(undefined);
    try {
      const list = await read(endpoint, decodeNativeShortcuts, 'GET', undefined, undefined, controller.signal);
      if (controller.signal.aborted) return false;
      setCatalogue(list);
      if (id === undefined) return true;
      if (!list.shortcuts.some(item => item.id === id)) {
        setSelected(undefined);
        setSelection(undefined);
        return false;
      }
      const details = await read(`${endpoint}/${id}`, decodeNativeShortcut, 'GET', undefined, undefined, controller.signal);
      if (controller.signal.aborted) return false;
      if (!nativeShortcutObservationMatches(list, details, id)) throw Error('shortcut observation changed');
      setSelected(details);
      return true;
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 404 && id === undefined
        ? 'nativeUpdateBridge' : 'nativeReadFailed');
    } finally {
      if (activeRead.current === controller) {
        activeRead.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    return false;
  }, [endpoint]);

  useEffect(() => {
    if (!open) return;
    const visibility = () => {
      if (document.hidden) {
        startFlight.current?.abort();
        activeRead.current?.abort();
        activeRead.current = undefined;
        setLoading(true);
      } else if (!activeRead.current) {
        if (!activeWrite.current && !activeStart.current) void refresh(selection);
      }
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [open, selection, refresh]);

  const details = selected?.shortcut.id === selection ? selected : undefined;
  const mapMatches = Boolean(map?.revision && map.id === details?.mapId);
  latest.current = { snapshot, coordinationFresh, canStartHeld, run, map, catalogue, details, loading, problem };
  const { status: zoneNow, zones, zone } = zoneStatus({ preference, plans, failed: plansFailed, map, supported: zoneSupported(snapshot, coordinationFresh) });
  const changePreference = (next: ZonePreference) => { setPreference(next); writeZonePreference(device, next); };
  const command = nativeShortcutStartCommand(catalogue, details, selection, map);
  const permitted = !!command && !loading && !problem && canStart && !starting && !writing && !draft;
  const nativeWork = catalogue?.shortcuts.some(item => item.activity === 'running') === true ||
    Boolean(snapshot.sharedRun?.mapHold && snapshot.workActive);
  const canStopShortcut = canStop && !catalogue?.writePending && (catalogue?.startBlocked || nativeWork);
  const canWrite = !!csrf && !!map?.revision && catalogue?.writeSupported === true && !catalogue.writePending
    && catalogue.status === 'online' && !catalogue.startBlocked && catalogue.shortcuts.every(item => item.activity === 'idle')
    && !loading && !problem && canStart && !starting && !writing;
  const canRename = canWrite && mapMatches && !!details && details.shortcut.id >= 26 && details.shortcut.id <= 128;
  const canDelete = canRename && catalogue?.deleteSupported === true;
  const exclusion = preference.enabled && zone && (zoneNow === 'ready' || zoneNow === 'covered') ? zoneBounds(zone) : undefined;
  const canEdit = canRename && !!details?.tasks && details.tasks.length <= 6;
  const canCreate = canWrite && !!catalogue?.catalogueRevision && catalogue.shortcuts.length < 10;
  const draftStale = !!draft && !loading && !problem && (draft.kind === 'create'
    ? draft.catalogueRevision !== catalogue?.catalogueRevision
    : draft.detail?.revision !== details?.revision || draft.detail?.shortcut.id !== details?.shortcut.id);

  function beginDraft(kind: NativeDraft['kind']) {
    if (!map || !catalogue || !(kind === 'create' ? canCreate : kind === 'rename' ? canRename : canEdit)) return;
    setWriteNotice(undefined);
    setDraft(shortcutDraft(kind, map, catalogue, details));
  }

  function deleteShortcut() {
    if (!canDelete || !details || !map?.revision ||
        !window.confirm(`${t('nativeDeleteConfirm')}
${details.shortcut.name}`)) return;
    void save({ operation: 'delete', id: details.shortcut.id, revision: details.revision, mapId: map.id, mapRevision: map.revision });
  }

  async function save(edit: NativeShortcutEdit) {
    if ((edit.operation === 'delete' && !canDelete) || !csrf || activeWrite.current || activeStart.current || activeRead.current || document.hidden || (edit.operation !== 'reconcile' && (!canWrite || draftStale))) return;
    activeWrite.current = true;
    setWriting(true);
    setWriteNotice(undefined);
    let next = selection;
    try {
      const result = await read(endpoint, decodeNativeShortcutWrite, 'POST', edit, csrf);
      if (result.status === 'verified') {
        next = result.deleted === true ? undefined : result.id;
        setSelection(next);
        setSelected(undefined);
        setDraft(undefined);
        setWriteNotice(result.deleted === true ? 'nativeDeleted' : 'nativeSaved');
      } else {
        setDraft(undefined);
        setWriteNotice('nativeWritePending');
      }
    } catch (error) {
      // Only an answer that proves nothing was sent is a rejection. Any other failure may have
      // reached the robot, and the saved catalogue is read back before anything is claimed.
      if (error instanceof ApiError && error.notSent) {
        setWriteNotice(error.status === 403 ? error.message as TextKey : 'nativeSaveRejected');
      } else {
        setDraft(undefined);
        setWriteNotice('nativeSaveUncertain');
      }
    } finally {
      activeWrite.current = false;
      setWriting(false);
      await refresh(next);
    }
  }

  const startReceipt = (result: Receipt | undefined): TextKey => result?.status === 'verified' ? 'nativeStartObserved'
    : result?.status === 'accepted' ? 'nativeAccepted' : 'nativeUncertain';

  // The page owns only live consent. The sealed run owns the start identity and
  // recovery. No outcome here, including an exception, authorizes map removal.
  async function startUnderZone(entry: SavedLivingKitchen, id: number, flight: AbortSignal): Promise<TextKey> {
    const before = latest.current.map;
    const apply = before && zoneCommand(before, entry);
    const approved = latest.current.details;
    const stages = approved?.tasks?.length;
    if (!before || !apply || !approved || approved.shortcut.id !== id || !stages) return 'nativeZoneNotApplied';
    const request = crypto.randomUUID();
    const deadline = performance.now() + 150_000;
    const valid = () => !flight.aborted && !document.hidden && performance.now() < deadline;
    setReceipt('nativeZoneApplying');
    const applied = await run({ ...apply, native: { request, shortcutId: id, revision: approved.revision, stages } });
    // A refused request already shows its reason at the top of the page.
    if (!applied) return 'nativeZoneNotApplied';
    if (applied.status !== 'submitted') return 'nativeZoneNotConfirmed';
    const hold = applied.id;
    const abandon = async (reason: TextKey): Promise<TextKey> => {
      // The ledger decides whether the exact hold may be cancelled. If this
      // request cannot reach the ledger, its server-side consent deadline
      // independently triggers recovery on an available executor.
      try { await latest.current.run({ kind: 'removeMapHold', run: hold }); } catch { /* Reconciled by the executor. */ }
      return reason;
    };
    const ours = () => {
      const current = latest.current;
      return valid() && current.map?.id === before.id && !!current.map.revision && current.map.revision !== before.revision &&
        zoneHeld(current.snapshot, current.coordinationFresh, hold);
    };
    // The computer that runs the robot ends a hold it cannot make, so a hold that was
    // seen and is gone again will never be confirmed.
    let seen = false;
    const ended = () => {
      const current = latest.current;
      if (!current.coordinationFresh) return false;
      if (current.snapshot.sharedRun?.id === hold) seen = true;
      return seen && current.snapshot.sharedRun?.id !== hold;
    };
    await waitFor(() => ours() || ended(), 120_000, flight);
    if (!ours()) return ended() ? 'nativeZoneEnded' : abandon(flight.aborted ? 'nativeZoneCancelled' : 'nativeZoneNotConfirmed');
    const read = await refresh(id);
    const finalStart = () => {
      const current = latest.current;
      if (!ours() || current.loading || current.problem || !current.canStartHeld || current.details?.revision !== approved.revision) return;
      return nativeShortcutStartCommand(current.catalogue, current.details, id, current.map);
    };
    const ready = read && await waitFor(() => !!finalStart(), 20_000, flight);
    const start = ready && finalStart();
    if (!start) return abandon('nativeZoneCancelled');
    let refused = false;
    try {
      const result = await latest.current.run({ ...start, holdRun: hold, stages }, { request, refused: () => { refused = true; } });
      if (refused) return abandon('nativeZoneRefused');
      return result?.status === 'verified' || result?.status === 'accepted' ? startReceipt(result) : 'nativeZoneStartUnconfirmed';
    } catch { return 'nativeZoneStartUnconfirmed'; }
  }

  async function runShortcut(action: 'start' | 'stop') {
    if (document.hidden || action === 'start' && activeRead.current || activeStart.current || activeWrite.current) return;
    const request = action === 'start' ? permitted && command
      : canStopShortcut && { kind: 'stop' as const };
    if (!request) return;
    // The zone was asked for (it is on by default) but cannot be applied now: the shortcut
    // starts on the map as it is only when the person says so for this start.
    const askedButNotReady = action === 'start' && zoneNeedsDecision(zoneNow);
    const underZone = action === 'start' && zoneNow === 'ready' ? zone : undefined;
    if (!window.confirm(t(action === 'stop' ? 'nativeStopConfirm' : underZone ? 'nativeStartZoneConfirm' : askedButNotReady ? 'nativeZoneSkipConfirm' : 'nativeStartConfirm'))) return;
    activeStart.current = true;
    setStarting(true);
    setReceipt(action === 'start' ? 'nativeSending' : 'stopRequested');
    const flight = new AbortController();
    startFlight.current = flight;
    try {
      if (underZone) setReceipt(await startUnderZone(underZone, request.kind === 'startNativeShortcut' ? request.shortcutId : 0, flight.signal));
      else {
        const result = await run(request);
        setReceipt(action === 'stop' ? (result?.status === 'verified' ? 'verified' : 'stopUnconfirmed') : startReceipt(result));
      }
    } catch { setReceipt(action === 'start' ? 'nativeUncertain' : 'stopUnconfirmed'); }
    finally {
      if (startFlight.current === flight) startFlight.current = undefined;
      if (!document.hidden && !flight.signal.aborted) await refresh(selection);
      activeStart.current = false;
      setStarting(false);
    }
  }

  function select(id: number) {
    if (selection === id || activeRead.current || activeWrite.current || activeStart.current || draft) return;
    setSelected(undefined);
    setSelection(id);
    void refresh(id);
  }

  function close() {
    if (activeWrite.current || activeStart.current) return;
    setDraft(undefined);
    activeRead.current?.abort();
    activeRead.current = undefined;
    setOpen(false);
    setLoading(false);
  }

  return <section className="control-group">
    <button type="button" className="secondary-button" onClick={() => { setOpen(true); void refresh(selection); }}>
      <ListOrdered size={16} aria-hidden="true"/>{t('nativeTitle')}
    </button>
    {open && <Modal title={t('nativeTitle')} closeLabel={t('close')} close={close} className="native-shortcuts-modal">
      {!draft && <><div className="native-shortcuts-toolbar">
        {catalogue?.status === 'online' && <p className="info-copy">{t(catalogue.writeSupported ? 'nativeManageIntro' : 'nativeEditInApp')}</p>}
        {catalogue?.writeSupported && <button type="button" className="primary-button" disabled={!canCreate || !!draft} onClick={() => beginDraft('create')}><Plus size={16}/>{t('nativeCreate')}</button>}
        <button type="button" className="secondary-button" disabled={loading || writing || starting || !!draft} onClick={() => void refresh(selection)}>
          <RefreshCw size={15} aria-hidden="true"/>{t('nativeRefresh')}
        </button>
      </div>
      {catalogue?.writeSupported && <p className="native-count">{catalogue.shortcuts.length} / 10 · {t('nativeTitle')}</p>}</>}
      {writing && <p role="status">{t('nativeSaving')}</p>}
      {writeNotice && <p role="status" className="native-save-confirm">{t(writeNotice)}</p>}
      {catalogue?.writePending && <div className="native-save-confirm"><p>{t('nativeWritePending')}</p><button type="button" className="secondary-button" disabled={writing || loading || !csrf} onClick={() => void save({ operation: 'reconcile' })}>{t('nativeReconcile')}</button></div>}
      {loading && <p role="status">{t('loading')}</p>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
      {(catalogue?.startBlocked || nativeWork) && !catalogue?.writePending && <div className="native-save-confirm">
        {catalogue?.startBlocked && <p role="status">{t('nativeStartBlocked')}</p>}
        <button type="button" className="secondary-button" disabled={!canStopShortcut || writing || starting} onClick={() => void runShortcut('stop')}>{t(catalogue?.startBlocked ? 'nativeStopAndCheck' : 'stopNativeCleaning')}</button>
      </div>}
      {!loading && !problem && !draft && catalogue?.writeSupported && !catalogue.startBlocked &&
        (!map?.revision || !canStart || catalogue.shortcuts.some(item => item.activity !== 'idle') || catalogue.shortcuts.length >= 10) &&
        <p role="status">{t(!map?.revision ? 'nativeMapNeeded' : !canStart || catalogue.shortcuts.some(item => item.activity !== 'idle')
          ? 'nativeRobotBusy' : 'nativeCatalogueFull')}</p>}
      {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
      {!draft && catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && <p role="status">{t('nativeEmpty')}</p>}
      {!draft && !!catalogue?.shortcuts.length && <ul className="native-shortcut-list">
        {catalogue.shortcuts.map(item => <li key={item.id}>
          <button type="button" className="secondary-button" aria-pressed={selection === item.id} disabled={loading || writing || starting || !!draft} onClick={() => select(item.id)}>
            <ListOrdered size={19} aria-hidden="true"/><span className="native-card-copy"><strong dir="auto">{item.name}</strong>
            {item.activity !== 'idle' && <small>{t(item.activity === 'running' ? 'nativeRunning' : 'nativeUnknownActivity')}</small>}</span>
          </button>
        </li>)}
      </ul>}
      {draft && map && <LazySection t={t}><NativeShortcutEditor initial={draft} map={map} disabled={!canWrite} writing={writing} stale={draftStale} save={edit => void save(edit)} cancel={() => setDraft(undefined)} t={t}/></LazySection>}
      {draft && !map && <div><p role="alert">{t('nativeDraftStale')}</p><button type="button" className="secondary-button" disabled={writing} onClick={() => setDraft(undefined)}>{t('nativeCancelEdit')}</button></div>}
      {details && !draft && <section className="native-shortcut-detail" aria-label={details.shortcut.name} aria-busy={loading}>
        <div className="native-detail-header">
          <div>
            <h3 dir="auto">{details.shortcut.name}</h3>
            <p className="info-copy">{details.mapId ? `${t('map')} · ${mapMatches ? map?.name : details.mapId}` : t('nativeMapUnknown')}</p>
          </div>
          {details.tasks && <span className="native-stage-count"><bdi dir="ltr">{details.tasks.length}</bdi> {t('nativeStages')}</span>}
        </div>
        <div className="native-detail-actions">
          {nativeShortcutCanStart(details) && <button type="button" className="primary-button" disabled={!permitted} onClick={() => void runShortcut('start')}>
            <Play size={16} aria-hidden="true"/>{t('nativeStart')}
          </button>}
          {nativeShortcutCanStart(details) && mapMatches && zoneNow !== 'none' && <button type="button" className="secondary-button native-zone-toggle"
            aria-pressed={preference.enabled} disabled={starting || writing}
            onClick={() => changePreference({ ...preference, enabled: !preference.enabled })}>
            <ShieldCheck size={16} aria-hidden="true"/>{t('nativeZoneToggle')}
          </button>}
          {catalogue?.writeSupported && <>
            <button type="button" className="secondary-button" disabled={!canEdit} onClick={() => beginDraft('content')}><Pencil size={16}/>{t('nativeEdit')}</button>
            <button type="button" className="secondary-button" disabled={!canRename} onClick={() => beginDraft('rename')}><Type size={16}/>{t('nativeRename')}</button>
          </>}
          {catalogue?.deleteSupported && <button type="button" className="secondary-button" disabled={!canDelete} onClick={deleteShortcut}>
            <Trash2 size={16} aria-hidden="true"/>{t('nativeDelete')}
          </button>}
        </div>
        {nativeShortcutCanStart(details) && mapMatches && <div className="native-zone-choice">
          {(zones.length > 1 || zoneNow === 'missing') && <label>{t('nativeZoneChoose')}
            <select value={zone?.id ?? ''} disabled={!preference.enabled || starting} onChange={event => changePreference({ ...preference, plan: event.target.value })}>
              {!zone && <option value="" disabled>{t('nativeZoneChoose')}</option>}
              {zones.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </label>}
          <p className="info-copy" role="status">{zoneNotice(zoneNow, zone, snapshot.coordinationArmed === true && coordinationFresh && !snapshot.sharedRun, t)}</p>
        </div>}
        {!mapMatches && <p role="status">{t('nativeActiveMap')}</p>}
        {!nativeShortcutCanStart(details) && <p role="status" className="info-copy">{t(
          details.startSupported === undefined && catalogue?.trialEnabled === false && catalogue.writeSupported ? 'nativeUpdateBridge' : 'nativeStartUnsupported'
        )}</p>}
        {details.tasks ? <div className="native-plan-stage-grid">
          {details.tasks.map((stage, index) => <StageCard key={index} stage={stage} stageIndex={index} map={mapMatches ? map : undefined} device={device} exclusion={exclusion} t={t}/>)}
        </div> : <p role="status">{t('nativeUnknownTasks')}</p>}
      </section>}
      {receipt && <p role="status">{t(receipt)}</p>}
    </Modal>}
  </section>;
}

function zoneNotice(status: ZoneStatus, zone: SavedLivingKitchen | undefined, executorOnly: boolean, t: (key: TextKey) => string): ReactNode {
  switch (status) {
    case 'ready': return <>{t('nativeZoneOn')} <bdi dir="auto">{zone?.name}</bdi></>;
    case 'off': return t('nativeZoneOff');
    case 'covered': return t('nativeZonePermanent');
    case 'none': return t('nativeZoneNoShortcut');
    case 'loading': return t('nativeZoneLoading');
    case 'error': return t('nativeZoneReadFailed');
    case 'missing': return t('nativeZoneMissing');
    case 'unavailable': return `${t(executorOnly ? 'mapHoldExecutorUpdate' : 'mapHoldUnavailable')} ${t('nativeZoneAsksFirst')}`;
  }
}

function StageCard({ stage, stageIndex, map, device, exclusion, t }: {
  stage: NativeShortcutTask[]; stageIndex: number; map?: MapData; device: string; exclusion?: Bounds; t: (key: TextKey) => string;
}) {
  const headingId = useId();
  const roomIds = stage.map(task => task.roomId);
  const stageModes = [...new Set(stage.map(task => task.mode))].map(mode => t(mode));
  return <article className="native-plan-stage-card" aria-labelledby={headingId}>
    <div className="native-plan-stage-card-header">
      <div>
        <h4 id={headingId}>{t('nativeStage')} {stageIndex + 1}</h4>
        <small>{stage.length} · {t('nativeSelectedRooms')}{stageModes.length ? ` · ${stageModes.join(' / ')}` : ''}</small>
      </div>
      <span className="native-stage-number">{stageIndex + 1}</span>
    </div>
    <div className="native-plan-stage-card-body">
      <ShortcutMapPreview map={map} deviceId={device} rooms={roomIds} exclusion={exclusion} t={t}/>
      {exclusion && <small className="info-copy">{t('nativeZonePreview')}</small>}
      <div className="native-plan-room-list">
        {stage.map((task, roomIndex) => <RoomPlanCard key={task.roomId} task={task} map={map} order={roomIndex + 1} t={t}/>)}
      </div>
    </div>
  </article>;
}

function RoomPlanCard({ task, map, order, t }: { task: NativeShortcutTask; map?: MapData; order: number; t: (key: TextKey) => string }) {
  const room = map?.rooms.find(item => item.id === task.roomId);
  const roomName = room ? localizedRoom(room, false, t) : `#${task.roomId}`;
  return <div className="native-plan-room-card">
    <div className="native-plan-room-heading">
      <strong dir="auto">{roomName}</strong>
      <span className="native-plan-order">{order}</span>
    </div>
    <div className="native-plan-choices" role="list">
      <PlanChoice label={t(task.mode)} hint={t('mode')}>
        {task.mode !== 'mop' && <Wind size={task.mode === 'sweep' ? 20 : 16}/>}{task.mode !== 'sweep' && <Droplets size={task.mode === 'mop' ? 20 : 16}/>}
      </PlanChoice>
      <PlanChoice label={`×${task.passes}`} hint={t('passes')} ltr><Repeat2 size={20}/></PlanChoice>
      {task.mode !== 'mop' && <PlanChoice label={t(task.suction)} hint={t('suction')}><SuctionIcon value={task.suction} size={22}/></PlanChoice>}
      {task.wetness != null && <PlanChoice label={`${t('wetness')} ${task.wetness}`} hint={t('wetness')}><Droplets size={20}/></PlanChoice>}
      {task.route && <PlanChoice label={t(task.route)} hint={t(task.mode === 'mop' ? 'planMopRoute' : 'sweepRoute')}><RouteIcon value={task.route} size={26}/></PlanChoice>}
    </div>
  </div>;
}

/** What the saved shortcut will do, drawn like a selected option of the cleaning controls. */
function PlanChoice({ label, hint, ltr, children }: { label: string; hint: string; ltr?: boolean; children: ReactNode }) {
  return <span className="native-plan-choice" role="listitem" title={hint}>
    <span className="native-plan-choice-icon" aria-hidden="true">{children}</span>
    <span className="native-plan-choice-label" dir={ltr ? 'ltr' : undefined}>{label}</span>
  </span>;
}
