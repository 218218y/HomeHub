import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Droplets, ListOrdered, Pencil, Play, RefreshCw, Plus, Repeat2, ShieldCheck, Type, Wind } from 'lucide-react';
import type { Command, MapData, NativeShortcutDetail, NativeShortcutEdit, NativeShortcutList, NativeShortcutTask, Receipt, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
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
import { chosenZone, readZonePreference, usableZones, waitFor, writeZonePreference, zoneCommand, zoneCovered, zoneHeld, zoneSupported, type ZonePreference } from './nativeShortcutZone';

const NativeShortcutEditor = lazyComponent(async () => (await import('./NativeShortcutEditor')).NativeShortcutEditor);

export function NativeShortcuts({ device, map, csrf, canStart, canStartHeld, canStop, snapshot, coordinationFresh, run, t }: {
  device: string; map?: MapData; csrf?: string; canStart: boolean; canStop: boolean;
  // The robot can take a start while the shortcut's own temporary zone is held.
  canStartHeld: boolean; snapshot: Snapshot; coordinationFresh: boolean;
  run: (command: Command) => Promise<Receipt | undefined>; t: (key: TextKey) => string;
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
  const [preference, setPreference] = useState<ZonePreference>(() => readZonePreference(device));
  // What a flow that waits for the hold to appear must see: the newest props and reads.
  const latest = useRef<{ snapshot: Snapshot; coordinationFresh: boolean; canStartHeld: boolean; map?: MapData;
    catalogue?: NativeShortcutList; details?: NativeShortcutDetail; loading: boolean }>(
    { snapshot, coordinationFresh, canStartHeld, loading: false });

  useEffect(() => () => { activeRead.current?.abort(); }, [endpoint]);

  useEffect(() => {
    if (!open || !plansEndpoint) { setPlans(undefined); return; }
    const controller = new AbortController();
    read(plansEndpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPlans(value); })
      .catch(() => { if (!controller.signal.aborted) setPlans(undefined); });
    return () => controller.abort();
  }, [open, plansEndpoint, map?.revision]);

  const refresh = useCallback(async (id: number | undefined) => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    setLoading(true);
    setProblem(undefined);
    try {
      const list = await read(endpoint, decodeNativeShortcuts, 'GET', undefined, undefined, controller.signal);
      if (controller.signal.aborted) return;
      setCatalogue(list);
      if (id === undefined) return;
      if (!list.shortcuts.some(item => item.id === id)) {
        setSelected(undefined);
        setSelection(undefined);
        return;
      }
      const details = await read(`${endpoint}/${id}`, decodeNativeShortcut, 'GET', undefined, undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (!nativeShortcutObservationMatches(list, details, id)) throw Error('shortcut observation changed');
      setSelected(details);
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 404 && id === undefined
        ? 'nativeUpdateBridge' : 'nativeReadFailed');
    } finally {
      if (activeRead.current === controller) {
        activeRead.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [endpoint]);

  useEffect(() => {
    if (!open) return;
    const visibility = () => {
      if (document.hidden) {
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
  latest.current = { snapshot, coordinationFresh, canStartHeld, map, catalogue, details, loading };
  const zones = usableZones(plans, map);
  const zone = chosenZone(zones, preference);
  const zoneReady = zoneSupported(snapshot, coordinationFresh);
  const zoneCovers = !!zone && !!map && zoneCovered(zone, map);
  const zoneOn = preference.enabled && !!zone && zoneReady && mapMatches;
  const changePreference = (next: ZonePreference) => { setPreference(next); writeZonePreference(device, next); };
  const command = nativeShortcutStartCommand(catalogue, details, selection, map);
  const permitted = !!command && !loading && !problem && canStart && !starting && !writing && !draft;
  const canWrite = !!csrf && !!map?.revision && catalogue?.writeSupported === true && !catalogue.writePending
    && catalogue.status === 'online' && !catalogue.startBlocked && catalogue.shortcuts.every(item => item.activity === 'idle')
    && !loading && !problem && canStart && !starting && !writing;
  const canRename = canWrite && mapMatches && !!details && details.shortcut.id >= 26 && details.shortcut.id <= 128;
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

  async function save(edit: NativeShortcutEdit) {
    if (!csrf || activeWrite.current || activeStart.current || activeRead.current || document.hidden || (edit.operation !== 'reconcile' && (!canWrite || draftStale))) return;
    activeWrite.current = true;
    setWriting(true);
    setWriteNotice(undefined);
    let next = selection;
    try {
      const result = await read(endpoint, decodeNativeShortcutWrite, 'POST', edit, csrf);
      if (result.status === 'verified') {
        next = result.id;
        setSelection(next);
        setSelected(undefined);
        setDraft(undefined);
        setWriteNotice('nativeSaved');
      } else {
        setDraft(undefined);
        setWriteNotice('nativeWritePending');
      }
    } catch (error) {
      if (error instanceof ApiError && [400, 401, 403, 409, 413, 422, 429].includes(error.status)) {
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

  /**
   * Adds the shortcut's temporary zone to the map, starts the cloud shortcut on the changed
   * map, and leaves the removal to the engine: it asks for it once the cleaning has ended,
   * so closing this page or losing the connection does not leave the map changed.
   * Nothing physical is sent until the zone is confirmed on the map and the shortcut has
   * been read again against the new map revision.
   */
  async function startUnderZone(entry: SavedLivingKitchen, id: number): Promise<TextKey> {
    const before = latest.current.map;
    const apply = before && zoneCommand(before, entry);
    if (!before || !apply) return 'nativeZoneNotApplied';
    setReceipt('nativeZoneApplying');
    if ((await run(apply))?.status !== 'submitted') return 'nativeZoneNotApplied';
    const held = await waitFor(() => {
      const current = latest.current;
      return zoneHeld(current.snapshot, current.coordinationFresh) && !!current.map?.revision && current.map.revision !== before.revision;
    }, 120_000);
    if (!held) return 'nativeZoneNotConfirmed';
    // Removal asks for the original map back as soon as the robot is idle. It never
    // touches a map under a robot that is cleaning, so asking is safe even when it
    // is not known whether the start went through.
    const withdraw = async (reason: TextKey): Promise<TextKey> => {
      const hold = latest.current.snapshot.sharedRun;
      if (hold) await run({ kind: 'removeMapHold', run: hold.id });
      return reason;
    };
    if (document.hidden) return withdraw('nativeZoneCancelled');
    await refresh(id);
    const ready = await waitFor(() => {
      const current = latest.current;
      return !current.loading && current.canStartHeld && zoneHeld(current.snapshot, current.coordinationFresh) &&
        !!nativeShortcutStartCommand(current.catalogue, current.details, id, current.map);
    }, 20_000);
    const current = latest.current;
    const start = ready && !document.hidden ? nativeShortcutStartCommand(current.catalogue, current.details, id, current.map) : undefined;
    if (!start) return withdraw('nativeZoneCancelled');
    const result = await run(start);
    return result?.status === 'verified' || result?.status === 'accepted' ? startReceipt(result) : withdraw('nativeZoneStartUnconfirmed');
  }

  async function runShortcut(action: 'start' | 'stop') {
    if (document.hidden || activeRead.current || activeStart.current || activeWrite.current) return;
    const request = action === 'start' ? permitted && command
      : canStop && catalogue?.startBlocked && !catalogue.writePending && { kind: 'stop' as const };
    const underZone = action === 'start' && zoneOn && !zoneCovers ? zone : undefined;
    if (!request || !window.confirm(t(action === 'stop' ? 'nativeStopConfirm' : underZone ? 'nativeStartZoneConfirm' : 'nativeStartConfirm'))) return;
    activeStart.current = true;
    setStarting(true);
    setReceipt(action === 'start' ? 'nativeSending' : 'stopRequested');
    try {
      if (underZone) setReceipt(await startUnderZone(underZone, request.kind === 'startNativeShortcut' ? request.shortcutId : 0));
      else {
        const result = await run(request);
        setReceipt(action === 'stop' ? (result?.status === 'verified' ? 'verified' : 'stopUnconfirmed') : startReceipt(result));
      }
    } catch { setReceipt(action === 'start' ? 'nativeUncertain' : 'stopUnconfirmed'); }
    finally {
      if (!document.hidden) await refresh(selection);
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
      {!loading && !problem && catalogue?.startBlocked && !catalogue.writePending && <div className="native-save-confirm">
        <p role="status">{t('nativeStartBlocked')}</p>
        <button type="button" className="secondary-button" disabled={!canStop || writing || starting} onClick={() => void runShortcut('stop')}>{t('nativeStopAndCheck')}</button>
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
          {nativeShortcutCanStart(details) && mapMatches && !!zone && <button type="button" className="secondary-button native-zone-toggle"
            aria-pressed={zoneOn} disabled={!zoneReady || starting || writing}
            onClick={() => changePreference({ ...preference, enabled: !preference.enabled })}>
            <ShieldCheck size={16} aria-hidden="true"/>{t('nativeZoneToggle')}
          </button>}
          {catalogue?.writeSupported && <>
            <button type="button" className="secondary-button" disabled={!canEdit} onClick={() => beginDraft('content')}><Pencil size={16}/>{t('nativeEdit')}</button>
            <button type="button" className="secondary-button" disabled={!canRename} onClick={() => beginDraft('rename')}><Type size={16}/>{t('nativeRename')}</button>
          </>}
        </div>
        {nativeShortcutCanStart(details) && mapMatches && !!zone && <div className="native-zone-choice">
          {zones.length > 1 && <label>{t('nativeZoneChoose')}
            <select value={zone.id} disabled={!zoneOn || starting} onChange={event => changePreference({ ...preference, plan: event.target.value })}>
              {zones.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </label>}
          <p className="info-copy" role="status">{!zoneReady ? t(snapshot.coordinationArmed === true && coordinationFresh && !snapshot.sharedRun ? 'mapHoldExecutorUpdate' : 'mapHoldUnavailable')
            : !preference.enabled ? t('nativeZoneOff') : zoneCovers ? t('nativeZonePermanent') : <>{t('nativeZoneOn')} <bdi dir="auto">{zone.name}</bdi></>}</p>
        </div>}
        {!mapMatches && <p role="status">{t('nativeActiveMap')}</p>}
        {!nativeShortcutCanStart(details) && <p role="status" className="info-copy">{t(
          details.startSupported === undefined && catalogue?.trialEnabled === false && catalogue.writeSupported ? 'nativeUpdateBridge' : 'nativeStartUnsupported'
        )}</p>}
        {details.tasks ? <div className="native-plan-stage-grid">
          {details.tasks.map((stage, index) => <StageCard key={index} stage={stage} stageIndex={index} map={mapMatches ? map : undefined} device={device} t={t}/>)}
        </div> : <p role="status">{t('nativeUnknownTasks')}</p>}
      </section>}
      {receipt && <p role="status">{t(receipt)}</p>}
    </Modal>}
  </section>;
}

function StageCard({ stage, stageIndex, map, device, t }: {
  stage: NativeShortcutTask[]; stageIndex: number; map?: MapData; device: string; t: (key: TextKey) => string;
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
      <ShortcutMapPreview map={map} deviceId={device} rooms={roomIds} t={t}/>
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
