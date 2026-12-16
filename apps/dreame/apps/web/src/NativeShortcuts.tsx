import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Droplets, ListOrdered, Pencil, Play, RefreshCw, Plus, Type } from 'lucide-react';
import type { Command, MapData, NativeShortcutDetail, NativeShortcutEdit, NativeShortcutList, NativeShortcutTask, Receipt } from '../../../packages/api-contracts';
import { decodeNativeShortcut, decodeNativeShortcuts, decodeNativeShortcutWrite, decodeNativeTrialConsent } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { localizedRoom } from './MapView';
import { Modal } from './Modal';
import { LazySection, lazyComponent } from './LazySection';
import { shortcutDraft, type NativeDraft } from './nativeShortcutDraft';
import { nativeShortcutObservationMatches, nativeShortcutStartCommand } from './nativeShortcutObservation';
import { RouteIcon, SuctionIcon } from './CleaningChoiceIcons';

const NativeShortcutEditor = lazyComponent(async () => (await import('./NativeShortcutEditor')).NativeShortcutEditor);

export function NativeShortcuts({ device, map, csrf, canStart, run, t }: {
  device: string; map?: MapData; csrf?: string; canStart: boolean;
  run: (command: Command) => Promise<Receipt | undefined>; t: (key: TextKey) => string;
}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<number>();
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [receipt, setReceipt] = useState<TextKey>();
  const dispatched = useRef(false);
  const [draft, setDraft] = useState<NativeDraft>();
  const [writing, setWriting] = useState(false);
  const [writeNotice, setWriteNotice] = useState<TextKey>();
  const activeWrite = useRef(false);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;

  useEffect(() => () => { activeRead.current?.abort(); }, [endpoint]);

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
        if (!activeWrite.current) void refresh(selection);
      }
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [open, selection, refresh]);

  const details = selected?.shortcut.id === selection ? selected : undefined;
  const mapMatches = Boolean(map?.revision && map.id === details?.mapId);
  const command = nativeShortcutStartCommand(catalogue, details, selection, map);
  const permitted = !!command && !loading && !problem && !receipt && canStart && !writing && !draft;
  const canWrite = !!csrf && !!map?.revision && catalogue?.writeSupported === true && !catalogue.writePending
    && catalogue.status === 'online' && !catalogue.startBlocked && catalogue.shortcuts.every(item => item.activity === 'idle')
    && !loading && !problem && !receipt && canStart && !writing;
  const canEdit = canWrite && mapMatches && !!details?.tasks && details.shortcut.id >= 26 && details.shortcut.id <= 128;
  const canCreate = canWrite && !!catalogue?.catalogueRevision && catalogue.shortcuts.length < 10;
  const draftStale = !!draft && !loading && !problem && (draft.kind === 'create'
    ? draft.catalogueRevision !== catalogue?.catalogueRevision
    : draft.detail?.revision !== details?.revision || draft.detail?.shortcut.id !== details?.shortcut.id);

  function beginDraft(kind: NativeDraft['kind']) {
    if (!map || !catalogue || (kind === 'create' ? !canCreate : !canEdit)) return;
    setWriteNotice(undefined);
    setDraft(shortcutDraft(kind, map, catalogue, details));
  }

  async function save(edit: NativeShortcutEdit) {
    if (!csrf || activeWrite.current || activeRead.current || document.hidden || (edit.operation !== 'reconcile' && (!canWrite || draftStale))) return;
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
    } catch {
      setDraft(undefined);
      setWriteNotice('nativeSaveUncertain');
    } finally {
      activeWrite.current = false;
      setWriting(false);
      await refresh(next);
    }
  }

  async function configureTrial(enabled: boolean) {
    if (!csrf || activeWrite.current || activeRead.current || document.hidden || !canWrite) return;
    if (enabled && !window.confirm(t('nativeEnableTrialConfirm'))) return;
    activeWrite.current = true;
    setWriting(true);
    setWriteNotice(undefined);
    try {
      const result = await read(`${endpoint}/trial`, decodeNativeTrialConsent, 'POST', { enabled }, csrf);
      setWriteNotice(result.enabled === enabled ? (enabled ? 'nativeTrialEnabled' : 'nativeTrialDisabled') : 'nativeTrialEnv');
    } catch { setWriteNotice('nativeSaveUncertain'); }
    finally { activeWrite.current = false; setWriting(false); await refresh(selection); }
  }

  async function start() {
    if (!permitted || !command || document.hidden || activeRead.current || dispatched.current || !window.confirm(t('nativeStartConfirm'))) return;
    dispatched.current = true;
    setReceipt('nativeSending');
    try {
      const result = await run(command);
      setReceipt(result?.status === 'verified' ? 'nativeStartObserved'
        : result?.status === 'accepted' ? 'nativeAccepted' : 'nativeUncertain');
    } catch { setReceipt('nativeUncertain'); }
  }

  function select(id: number) {
    if (selection === id || activeRead.current || activeWrite.current || draft) return;
    setSelected(undefined);
    setSelection(id);
    void refresh(id);
  }

  function close() {
    if (activeWrite.current) return;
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
        <p className="info-copy">{t(catalogue?.writeSupported ? 'nativeManageIntro' : 'nativeEditInApp')}</p>
        {catalogue?.writeSupported && <button type="button" className="primary-button" disabled={!canCreate || !!draft} onClick={() => beginDraft('create')}><Plus size={16}/>{t('nativeCreate')}</button>}
        <button type="button" className="secondary-button" disabled={loading || writing || !!draft} onClick={() => void refresh(selection)}>
          <RefreshCw size={15} aria-hidden="true"/>{t('nativeRefresh')}
        </button>
      </div>
      {catalogue?.writeSupported && catalogue.trialEnabled !== undefined && <div className="native-trial-settings">
        <span>{t(catalogue.trialEnabled ? 'nativeTrialEnabled' : 'nativeTrialOff')}</span>
        <button type="button" className="secondary-button" disabled={!canWrite || !!draft} onClick={() => void configureTrial(!catalogue.trialEnabled)}>{t(catalogue.trialEnabled ? 'nativeDisableTrial' : 'nativeEnableTrial')}</button>
      </div>}
      {catalogue?.writeSupported && <p className="native-count">{catalogue.shortcuts.length} / 10 · {t('nativeTitle')}</p>}</>}
      {writing && <p role="status">{t('nativeSaving')}</p>}
      {writeNotice && <p role="status" className="native-save-confirm">{t(writeNotice)}</p>}
      {catalogue?.writePending && <div className="native-save-confirm"><p>{t('nativeWritePending')}</p><button type="button" className="secondary-button" disabled={writing || loading || !csrf} onClick={() => void save({ operation: 'reconcile' })}>{t('nativeReconcile')}</button></div>}
      {loading && <p role="status">{t('loading')}</p>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
      {!loading && !problem && catalogue?.startBlocked && !catalogue.writePending && <p role="status">{t('nativeStartBlocked')}</p>}
      {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
      {!draft && catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && <p role="status">{t('nativeEmpty')}</p>}
      {!draft && !!catalogue?.shortcuts.length && <ul className="native-shortcut-list">
        {catalogue.shortcuts.map(item => <li key={item.id}>
          <button type="button" className="secondary-button" aria-pressed={selection === item.id} disabled={loading || writing || !!draft} onClick={() => select(item.id)}>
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
          {details.trialStart && <button type="button" className="primary-button" disabled={!permitted} onClick={() => void start()}>
            <Play size={16} aria-hidden="true"/>{t('nativeStartTrial')}
          </button>}
          {catalogue?.writeSupported && <>
            <button type="button" className="secondary-button" disabled={!canEdit || (details.tasks?.length ?? 0) > 6} onClick={() => beginDraft('content')}><Pencil size={16}/>{t('nativeEdit')}</button>
            <button type="button" className="secondary-button" disabled={!canEdit} onClick={() => beginDraft('rename')}><Type size={16}/>{t('nativeRename')}</button>
          </>}
        </div>
        {details.trialStart ? (!mapMatches && <p role="status">{t('nativeActiveMap')}</p>) : <p role="status" className="info-copy">{t(catalogue?.trialEnabled ? 'nativeTrialModeUnsupported' : 'nativeAwaitTrial')}</p>}
        {details.tasks ? <div className="native-plan-stage-grid">
          {details.tasks.map((stage, index) => <StageCard key={index} stage={stage} stageIndex={index} map={mapMatches ? map : undefined} t={t}/>)}
        </div> : <p role="status">{t('nativeUnknownTasks')}</p>}
      </section>}
      {receipt && <p role="status">{t(receipt)}</p>}
    </Modal>}
  </section>;
}

function StageCard({ stage, stageIndex, map, t }: {
  stage: NativeShortcutTask[]; stageIndex: number; map?: MapData; t: (key: TextKey) => string;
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
      <StageMiniMap map={map} roomIds={roomIds} t={t}/>
      <div className="native-plan-room-list">
        {stage.map((task, roomIndex) => <RoomPlanCard key={task.roomId} task={task} map={map} order={roomIndex + 1} t={t}/>)}
      </div>
    </div>
  </article>;
}

function StageMiniMap({ map, roomIds, t }: { map?: MapData; roomIds: number[]; t: (key: TextKey) => string }) {
  const picked = useMemo(() => new Set(roomIds), [roomIds]);
  if (!map) return <div className="native-plan-mini-map native-plan-mini-map-empty"><span>{t('nativeMapUnknown')}</span></div>;
  const [x0, y0, x1, y1] = map.bounds;
  return <div className="native-plan-mini-map" aria-hidden="true">
    <svg viewBox={`${x0} ${y0} ${x1 - x0} ${y1 - y0}`} preserveAspectRatio="xMidYMid meet">
      <rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} className="native-plan-map-floor" rx="18" ry="18"/>
      {map.shapes.map(shape => {
        const selected = shape.id > 0 && picked.has(shape.id);
        return <path key={shape.id || `shape-${shape.d}`} d={shape.d} data-native-room-shape={shape.id} data-selected={selected || undefined} className={selected ? 'native-plan-map-room selected' : 'native-plan-map-room'} />;
      })}
      {map.rooms.filter(room => picked.has(room.id)).map(room => <g key={room.id} transform={`translate(${room.center[0]} ${room.center[1]})`}>
        <circle r="16" className="native-plan-map-badge"/>
        <text textAnchor="middle" dominantBaseline="central" className="native-plan-map-badge-text">{roomIds.indexOf(room.id) + 1}</text>
      </g>)}
    </svg>
  </div>;
}

function RoomPlanCard({ task, map, order, t }: { task: NativeShortcutTask; map?: MapData; order: number; t: (key: TextKey) => string }) {
  const room = map?.rooms.find(item => item.id === task.roomId);
  const roomName = room ? localizedRoom(room, false, t) : `#${task.roomId}`;
  return <div className="native-plan-room-card">
    <div className="native-plan-room-heading">
      <strong dir="auto">{roomName}</strong>
      <span className="native-plan-order">{order}</span>
    </div>
    <div className="native-plan-pills">
      <PlanPill>{t(task.mode)}</PlanPill>
      <PlanPill>×{task.passes}</PlanPill>
      {task.mode !== 'mop' && <PlanPill><SuctionIcon value={task.suction} size={14}/>{t(task.suction)}</PlanPill>}
      {task.wetness != null && <PlanPill><Droplets size={14} aria-hidden="true"/>{t('wetness')} {task.wetness}</PlanPill>}
      {task.route && <PlanPill><RouteIcon value={task.route} size={18}/>{t(task.route)}</PlanPill>}
    </div>
  </div>;
}

function PlanPill({ children }: { children: ReactNode }) {
  return <span className="native-plan-pill">{children}</span>;
}
