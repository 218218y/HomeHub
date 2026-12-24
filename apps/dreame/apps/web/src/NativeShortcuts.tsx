import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  Droplets,
  ListOrdered,
  Pencil,
  Play,
  RefreshCw,
  Plus,
  Repeat2,
  ShieldCheck,
  ShieldOff,
  Tag,
  Trash2,
  Type,
  Wind,
} from 'lucide-react';
import type {
  Bounds,
  Command,
  MapData,
  NativeShortcutDetail,
  NativeShortcutEdit,
  NativeShortcutList,
  NativeShortcutTask,
  Receipt,
  SavedLivingKitchen,
  ShortcutAlias,
  ShortcutMark,
  Snapshot,
} from '../../../packages/api-contracts';
import {
  decodeNativeShortcut,
  decodeNativeShortcuts,
  decodeNativeShortcutWrite,
  decodeSavedLivingKitchen,
  decodeShortcutAliases,
  decodeShortcutAliasReport,
} from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { localizedRoom } from './map/roomNames';
import { Modal } from './Modal';
import { LazySection, lazyComponent } from './LazySection';
import { shortcutDraft, type NativeDraft } from './nativeShortcutDraft';
import {
  nativeShortcutCanStart,
  nativeShortcutObservationMatches,
  nativeShortcutStartCommand,
} from './nativeShortcutObservation';
import { RouteIcon, SuctionIcon } from './CleaningChoiceIcons';
import { ShortcutMapPreview } from './ShortcutMapPreview';
import { ShortcutMarkPicker, ShortcutMarks } from './ShortcutMarks';
import {
  mapZone,
  shortcutZonePreference,
  waitFor,
  zoneAfterDrying,
  zoneBlocks,
  zoneBounds,
  zoneCommand,
  zoneHeld,
  zoneNeedsDecision,
  zoneNeedsUpdate,
  zoneStatus,
  zoneSupported,
  type ZoneStatus,
} from './nativeShortcutZone';
import { stoppableDrying, yieldDrying } from './dryingYield';
import { useZonePreference } from './useZonePreference';

const NativeShortcutEditor = lazyComponent(async () => (await import('./NativeShortcutEditor')).NativeShortcutEditor);

export function NativeShortcuts({
  device,
  map,
  mapReady,
  csrf,
  canStart,
  canStartHeld,
  canYield,
  canStop,
  snapshot,
  coordinationFresh,
  run,
  t,
}: {
  device: string;
  map?: MapData;
  mapReady: boolean;
  csrf?: string;
  canStart: boolean;
  canStop: boolean;
  // The robot can take a start while a temporary zone is held on the map.
  canStartHeld: boolean;
  // The pads are drying and an approved start may stop that first.
  canYield: boolean;
  snapshot: Snapshot;
  coordinationFresh: boolean;
  run: (
    command: Command,
    held?: { request: string; refused: (reason?: TextKey) => void },
  ) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  // The shortcut whose start is waiting for the person's approval.
  const [confirming, setConfirming] = useState<number>();
  const [aliases, setAliases] = useState<ShortcutAlias[]>();
  const [aliasSync, setAliasSync] = useState<{ conflicts: number[]; pending: boolean; shared: boolean }>();
  const [aliasDraft, setAliasDraft] = useState<{
    text: string;
    marks: ShortcutMark[];
    expected: ShortcutAlias | null;
  }>();
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasFailed, setAliasFailed] = useState(false);
  const panelId = useId();
  const [selection, setSelection] = useState<number>();
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [receipt, setReceipt] = useState<TextKey>();
  const [receiptReason, setReceiptReason] = useState<TextKey>();
  const activeStart = useRef(false);
  const [starting, setStarting] = useState(false);
  const [removingZone, setRemovingZone] = useState(false);
  const [draft, setDraft] = useState<NativeDraft>();
  const [writing, setWriting] = useState(false);
  const [writeNotice, setWriteNotice] = useState<TextKey>();
  const activeWrite = useRef(false);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;
  const plansEndpoint = map?.id
    ? `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}/exclusion-plans`
    : undefined;
  const [plans, setPlans] = useState<SavedLivingKitchen[]>();
  const [plansFailed, setPlansFailed] = useState(false);
  // The one start flow that may be waiting for a hold; closed when this page goes away.
  const startFlight = useRef<AbortController | undefined>(undefined);
  const [preference, changePreference] = useZonePreference(device);
  const visible = expanded || editorOpen || confirming !== undefined || starting;
  const online = snapshot.connection === 'online';
  const aliasEndpoint = `/devices/${encodeURIComponent(device)}/shortcut-aliases`;
  // What a flow that waits for the hold to appear must see: the newest props and reads.
  const latest = useRef<{
    snapshot: Snapshot;
    coordinationFresh: boolean;
    canStart: boolean;
    canStartHeld: boolean;
    map?: MapData;
    mapReady: boolean;
    zoneNow?: ZoneStatus;
    run: typeof run;
    catalogue?: NativeShortcutList;
    details?: NativeShortcutDetail;
    loading: boolean;
    problem?: TextKey;
  }>({ snapshot, coordinationFresh, canStart, canStartHeld, mapReady, run, loading: false });

  useEffect(
    () => () => {
      const read = activeRead.current;
      activeRead.current = undefined;
      read?.abort();
    },
    [endpoint],
  );
  useEffect(() => {
    const cancel = () => startFlight.current?.abort();
    window.addEventListener('pagehide', cancel);
    return () => {
      cancel();
      window.removeEventListener('pagehide', cancel);
    };
  }, [device, snapshot.runtimeGeneration]);

  useEffect(() => {
    // Plans of another map or an earlier read are never shown while a new read is under way.
    setPlans(undefined);
    setPlansFailed(false);
    if (!visible || !plansEndpoint) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A restarting engine refuses until it has selected the robot and loaded the map,
    // so a failed read is asked again while this dialog stays open.
    const load = () =>
      read(plansEndpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal)
        .then(value => {
          if (!controller.signal.aborted) {
            setPlans(value);
            setPlansFailed(false);
          }
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setPlansFailed(true);
          timer = setTimeout(load, 3000);
        });
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [visible, plansEndpoint, map?.revision]);

  useEffect(() => {
    if (!online || aliasBusy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      read(aliasEndpoint + '?shared=true', decodeShortcutAliasReport, 'GET', undefined, undefined, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return;
          setAliases(value.aliases);
          setAliasSync(value);
          timer = setTimeout(load, 5000);
        })
        // An older engine has no nicknames; the page then shows the robot's names only.
        .catch(error => {
          if (!controller.signal.aborted && !(error instanceof ApiError && error.status === 404))
            timer = setTimeout(load, 3000);
        });
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [online, aliasEndpoint, aliasBusy]);

  const refresh = useCallback(
    async (id: number | undefined): Promise<boolean> => {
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
        const details = await read(
          `${endpoint}/${id}`,
          decodeNativeShortcut,
          'GET',
          undefined,
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return false;
        if (!nativeShortcutObservationMatches(list, details, id)) throw Error('shortcut observation changed');
        setSelected(details);
        return true;
      } catch (error) {
        if (!controller.signal.aborted)
          setProblem(
            error instanceof ApiError && error.status === 404 && id === undefined
              ? 'nativeUpdateBridge'
              : 'nativeReadFailed',
          );
      } finally {
        if (activeRead.current === controller) {
          activeRead.current = undefined;
          if (!controller.signal.aborted) setLoading(false);
        }
      }
      return false;
    },
    [endpoint],
  );

  useEffect(() => {
    if (online && !activeRead.current) void refresh(undefined);
  }, [online, refresh]);

  useEffect(() => {
    if (!visible) return;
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
  }, [visible, selection, refresh]);

  const details = selected?.shortcut.id === selection ? selected : undefined;
  const mapMatches = Boolean(map?.revision && map.id === details?.mapId);
  const chosen = selection === undefined ? preference : shortcutZonePreference(preference, selection);
  const {
    status: zoneNow,
    zones,
    zone,
  } = zoneStatus({
    preference: chosen,
    plans,
    failed: plansFailed,
    map: details && !mapMatches ? undefined : map,
    supported: mapReady && (canYield ? zoneAfterDrying : zoneSupported)(snapshot, coordinationFresh),
    busy: snapshot.workActive === true,
    onMap: mapZone(snapshot, coordinationFresh),
  });
  latest.current = {
    snapshot,
    coordinationFresh,
    canStart,
    canStartHeld,
    run,
    map,
    mapReady,
    zoneNow,
    catalogue,
    details,
    loading,
    problem,
  };
  // A zone the person already added stays as it is: the shortcut starts at once and cleans around it.
  const heldZone = zoneNow === 'held' ? snapshot.sharedRun?.id : undefined;
  const startable = heldZone ? canStartHeld || canYield : (canStart || canYield) && !zoneBlocks(zoneNow);
  const zoneOn = (id: number) => shortcutZonePreference(preference, id).enabled;
  const toggleZone = (id: number) =>
    changePreference({ ...preference, shortcuts: { ...preference.shortcuts, [id]: !zoneOn(id) } });
  // A nickname belongs to the robot name it was given to: another name under the
  // same number may be a different shortcut.
  const entryOf = (item: { id: number; name: string }) =>
    aliases?.find(entry => entry.id === item.id && entry.name === item.name);
  const aliasOf = (item: { id: number; name: string }) => entryOf(item)?.alias || undefined;
  const marksOf = (item: { id: number; name: string }) => entryOf(item)?.marks ?? [];
  const label = (item: { id: number; name: string }) => aliasOf(item) ?? item.name;
  const command = mapReady ? nativeShortcutStartCommand(catalogue, details, selection, map) : undefined;
  const waitingForLedger = snapshot.coordinationArmed === true && !coordinationFresh;
  const permitted =
    !!command && !waitingForLedger && !loading && !problem && startable && !starting && !writing && !draft;
  const nativeWork =
    catalogue?.shortcuts.some(item => item.activity === 'running') === true ||
    Boolean(snapshot.sharedRun?.mapHold && snapshot.workActive);
  const canStopShortcut = canStop && !catalogue?.writePending && (catalogue?.startBlocked || nativeWork);
  const canWrite =
    !!csrf &&
    mapReady &&
    !!map?.revision &&
    catalogue?.writeSupported === true &&
    !catalogue.writePending &&
    catalogue.status === 'online' &&
    !catalogue.startBlocked &&
    catalogue.shortcuts.every(item => item.activity === 'idle') &&
    !loading &&
    !problem &&
    canStart &&
    !starting &&
    !writing;
  const canRename = canWrite && mapMatches && !!details && details.shortcut.id >= 26 && details.shortcut.id <= 128;
  const canDelete = canRename && catalogue?.deleteSupported === true;
  const exclusion =
    chosen.enabled && zone && (zoneNow === 'ready' || zoneNow === 'covered' || zoneNow === 'held')
      ? zoneBounds(zone)
      : undefined;
  const canEdit = canRename && !!details?.tasks && details.tasks.length <= 6;
  const canCreate = canWrite && !!catalogue?.catalogueRevision && catalogue.shortcuts.length < 10;
  const draftStale =
    !!draft &&
    !loading &&
    !problem &&
    (draft.kind === 'create'
      ? draft.catalogueRevision !== catalogue?.catalogueRevision
      : draft.detail?.revision !== details?.revision || draft.detail?.shortcut.id !== details?.shortcut.id);

  function beginDraft(kind: NativeDraft['kind']) {
    if (!map || !catalogue || !(kind === 'create' ? canCreate : kind === 'rename' ? canRename : canEdit)) return;
    setWriteNotice(undefined);
    setDraft(shortcutDraft(kind, map, catalogue, details));
  }

  // No alias and no marks removes the entry.
  async function saveAlias(
    id: number,
    name: string,
    alias: string | null,
    marks: readonly ShortcutMark[],
    expected: ShortcutAlias | null = aliases?.find(entry => entry.id === id) ?? null,
  ): Promise<boolean> {
    if (!csrf) return false;
    setAliasBusy(true);
    setAliasFailed(false);
    try {
      setAliases(
        await read(
          aliasEndpoint,
          decodeShortcutAliases,
          'POST',
          { id, name, alias, marks, expected: { value: expected } },
          csrf,
        ),
      );
      return true;
    } catch {
      setAliasFailed(true);
      return false;
    } finally {
      setAliasBusy(false);
    }
  }

  function deleteShortcut() {
    if (
      !canDelete ||
      !details ||
      !map?.revision ||
      !window.confirm(`${t('nativeDeleteConfirm')}
${details.shortcut.name}`)
    )
      return;
    void save({
      operation: 'delete',
      id: details.shortcut.id,
      revision: details.revision,
      mapId: map.id,
      mapRevision: map.revision,
    });
  }

  async function save(edit: NativeShortcutEdit) {
    if (
      (edit.operation === 'delete' && !canDelete) ||
      !csrf ||
      activeWrite.current ||
      activeStart.current ||
      activeRead.current ||
      document.hidden ||
      (edit.operation !== 'reconcile' && (!canWrite || draftStale))
    )
      return;
    activeWrite.current = true;
    setWriting(true);
    setWriteNotice(undefined);
    let next = selection;
    const named =
      edit.operation === 'rename' || edit.operation === 'delete'
        ? catalogue?.shortcuts.find(item => item.id === edit.id)
        : undefined;
    const entry = named && entryOf(named);
    try {
      const result = await read(endpoint, decodeNativeShortcutWrite, 'POST', edit, csrf);
      if (result.status === 'verified') {
        next = result.deleted === true ? undefined : result.id;
        setSelection(next);
        setSelected(undefined);
        setDraft(undefined);
        setWriteNotice(result.deleted === true ? 'nativeDeleted' : 'nativeSaved');
        // The nickname and icons follow a rename made here and go with a deleted shortcut.
        if (entry && edit.operation === 'rename')
          await saveAlias(edit.id, edit.name, entry.alias || null, entry.marks ?? []);
        if (entry && edit.operation === 'delete') await saveAlias(edit.id, entry.name, null, []);
      } else {
        setDraft(undefined);
        setWriteNotice('nativeWritePending');
      }
    } catch (error) {
      // Only an answer that proves nothing was sent is a rejection. Any other failure may have
      // reached the robot, and the saved catalogue is read back before anything is claimed.
      if (error instanceof ApiError && error.notSent) {
        setWriteNotice(error.status === 403 ? (error.message as TextKey) : 'nativeSaveRejected');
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

  const startReceipt = (result: Receipt | undefined): TextKey =>
    result?.status === 'verified'
      ? 'nativeStartObserved'
      : result?.status === 'accepted'
        ? 'nativeAccepted'
        : 'nativeUncertain';

  // The page owns only live consent. The sealed run owns the start identity and
  // recovery. No outcome here, including an exception, authorizes map removal.
  async function startUnderZone(entry: SavedLivingKitchen, id: number, flight: AbortSignal): Promise<TextKey> {
    const before = latest.current.map;
    const apply = before && zoneCommand(before, entry);
    const approved = latest.current.details;
    const stages = approved?.tasks?.length;
    if (!before || !apply || !approved || approved.shortcut.id !== id || !stages) return 'nativeZoneNotApplied';
    const local = latest.current.snapshot.localExecution === true;
    const request = crypto.randomUUID();
    const deadline = performance.now() + 150_000;
    const valid = () => !flight.aborted && !document.hidden && performance.now() < deadline;
    setReceipt('nativeZoneApplying');
    const applied = await latest.current.run({
      ...apply,
      native: { request, shortcutId: id, revision: approved.revision, stages },
    });
    // A refused request already shows its reason at the top of the page.
    if (!applied) return 'nativeZoneNotApplied';
    if (applied.status !== 'submitted') return 'nativeZoneNotConfirmed';
    if (local) return 'localExecutionQueued';
    const hold = applied.id;
    const abandon = async (reason: TextKey): Promise<TextKey> => {
      // The ledger decides whether the exact hold may be cancelled. If this
      // request cannot reach the ledger, its server-side consent deadline
      // independently triggers recovery on an available executor.
      try {
        await latest.current.run({ kind: 'removeMapHold', run: hold });
      } catch {
        /* Reconciled by the executor. */
      }
      return reason;
    };
    const ours = () => {
      const current = latest.current;
      return (
        valid() &&
        current.mapReady &&
        current.map?.id === before.id &&
        !!current.map.revision &&
        current.map.revision !== before.revision &&
        zoneHeld(current.snapshot, current.coordinationFresh, hold)
      );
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
    if (!ours())
      return ended() ? 'nativeZoneEnded' : abandon(flight.aborted ? 'nativeZoneCancelled' : 'nativeZoneNotConfirmed');
    const read = await refresh(id);
    const finalStart = () => {
      const current = latest.current;
      if (
        !ours() ||
        current.loading ||
        current.problem ||
        !current.canStartHeld ||
        current.details?.revision !== approved.revision
      )
        return;
      return nativeShortcutStartCommand(current.catalogue, current.details, id, current.map);
    };
    const ready = read && (await waitFor(() => !!finalStart(), 20_000, flight));
    const start = ready && finalStart();
    if (!start) return abandon('nativeZoneCancelled');
    let refused = false;
    try {
      const result = await latest.current.run(
        { ...start, holdRun: hold, stages },
        {
          request,
          refused: reason => {
            refused = true;
            setReceiptReason(reason);
          },
        },
      );
      if (refused) return abandon('nativeZoneRefused');
      return result?.status === 'verified' || result?.status === 'accepted'
        ? startReceipt(result)
        : 'nativeZoneStartUnconfirmed';
    } catch {
      return 'nativeZoneStartUnconfirmed';
    }
  }

  // The approval covered the shortcut, its zone and the end of the drying. Anything that changed
  // while the drying was stopping ends the start; the zone is never dropped without asking.
  async function stopDryingFirst(
    id: number,
    approvedZone: ZoneStatus,
    hold: string | undefined,
    flight: AbortSignal,
  ): Promise<TextKey | ReturnType<typeof nativeShortcutStartCommand>> {
    const approved = latest.current.details;
    const drying = () => stoppableDrying(latest.current.snapshot);
    const free = () => {
      const current = latest.current;
      return (
        !document.hidden &&
        current.mapReady &&
        current.zoneNow === approvedZone &&
        (hold ? current.canStartHeld && current.snapshot.sharedRun?.id === hold : current.canStart)
      );
    };
    setReceipt('nativeStoppingDrying');
    const outcome = await yieldDrying({
      stop: () => latest.current.run({ kind: 'stopDry' }),
      drying,
      ready: free,
      signal: flight,
    });
    if (outcome === 'stopFailed') return 'nativeDryingNotStopped';
    if (outcome === 'notReady')
      return approvedZone === 'ready' && !flight.aborted ? 'nativeDryingZoneUnavailable' : 'nativeDryingStartCancelled';
    const start = () => {
      const current = latest.current;
      return free() &&
        !current.loading &&
        !current.problem &&
        approved &&
        current.details?.revision === approved.revision
        ? nativeShortcutStartCommand(current.catalogue, current.details, id, current.map)
        : undefined;
    };
    return (
      ((await refresh(id)) && (await waitFor(() => !!start(), 20_000, flight)) && start()) ||
      'nativeDryingStartCancelled'
    );
  }

  async function runShortcut(action: 'start' | 'stop') {
    if (document.hidden || (action === 'start' && activeRead.current) || activeStart.current || activeWrite.current)
      return;
    let request = action === 'start' ? permitted && command : canStopShortcut && { kind: 'stop' as const };
    if (!request) return;
    // The zone was asked for (it is on by default) but cannot be applied now: the shortcut
    // starts on the map as it is only when the person says so for this start.
    // A start is approved in the confirmation dialog, which states what happens to the zone.
    const underZone = action === 'start' && zoneNow === 'ready' ? zone : undefined;
    if (action === 'stop' && !window.confirm(t('nativeStopConfirm'))) return;
    activeStart.current = true;
    setStarting(true);
    setReceiptReason(undefined);
    setReceipt(action === 'start' ? 'nativeSending' : 'stopRequested');
    const flight = new AbortController();
    startFlight.current = flight;
    try {
      if (request.kind === 'startNativeShortcut' && canYield) {
        const next = await stopDryingFirst(request.shortcutId, zoneNow, heldZone, flight.signal);
        if (typeof next !== 'object') {
          setReceipt(next);
          return;
        }
        request = next;
        setReceipt('nativeSending');
      }
      if (action === 'start' && heldZone && request.kind === 'startNativeShortcut') {
        // Naming the hold lets the engine refuse if that zone is no longer the one on the map.
        let refused = false;
        const result = await latest.current.run(
          { ...request, holdRun: heldZone, ...(details?.tasks ? { stages: details.tasks.length } : {}) },
          {
            request: crypto.randomUUID(),
            refused: reason => {
              refused = true;
              setReceiptReason(reason);
            },
          },
        );
        setReceipt(refused ? 'nativeHeldRefused' : startReceipt(result));
      } else if (underZone)
        setReceipt(
          await startUnderZone(
            underZone,
            request.kind === 'startNativeShortcut' ? request.shortcutId : 0,
            flight.signal,
          ),
        );
      else {
        const result = await latest.current.run(request);
        setReceipt(
          action === 'stop' ? (result?.status === 'verified' ? 'verified' : 'stopUnconfirmed') : startReceipt(result),
        );
      }
    } catch {
      setReceipt(action === 'start' ? 'nativeUncertain' : 'stopUnconfirmed');
    } finally {
      if (startFlight.current === flight) startFlight.current = undefined;
      if (!document.hidden && !flight.signal.aborted) await refresh(selection);
      activeStart.current = false;
      setStarting(false);
    }
  }

  async function removeZone() {
    const hold = snapshot.sharedRun?.id;
    if (!hold || removingZone || activeStart.current || !canStop) return;
    setRemovingZone(true);
    try {
      await run({ kind: 'removeMapHold', run: hold });
    } finally {
      setRemovingZone(false);
    }
  }

  function select(id: number) {
    if (selection === id || activeRead.current || activeWrite.current || activeStart.current || draft) return;
    setSelected(undefined);
    setSelection(id);
    setAliasDraft(undefined);
    void refresh(id);
  }

  // Every start goes through this dialog, with a fresh read of what will run.
  function ask(id: number) {
    if (activeWrite.current || activeStart.current || draft) return;
    if (selection !== id) {
      setSelected(undefined);
      setSelection(id);
      setAliasDraft(undefined);
    }
    setReceipt(undefined);
    setReceiptReason(undefined);
    setConfirming(id);
    void refresh(id);
  }

  function confirmStart() {
    setConfirming(undefined);
    void runShortcut('start');
  }

  function toggleExpanded() {
    if (!expanded && !activeRead.current && !catalogue) void refresh(selection);
    setExpanded(value => !value);
  }

  function openEditor() {
    setEditorOpen(true);
    void refresh(selection);
  }

  function close() {
    if (activeWrite.current || activeStart.current) return;
    setDraft(undefined);
    setAliasDraft(undefined);
    activeRead.current?.abort();
    activeRead.current = undefined;
    setEditorOpen(false);
    setLoading(false);
  }

  const zonesExist = !!plans?.length;
  const zoneButton = (item: { id: number; name: string }) => (
    <button
      type="button"
      className="icon-button shortcut-zone"
      aria-pressed={zoneOn(item.id)}
      aria-label={`${t('nativeZoneToggle')}: ${label(item)}`}
      title={t('nativeZoneToggle')}
      disabled={starting}
      onClick={() => toggleZone(item.id)}
    >
      <ShieldCheck size={18} aria-hidden="true" />
    </button>
  );
  const zoneSwitch = (id: number) => (
    <button
      type="button"
      className="secondary-button native-zone-toggle"
      aria-pressed={zoneOn(id)}
      disabled={starting || writing}
      onClick={() => toggleZone(id)}
    >
      <ShieldCheck size={16} aria-hidden="true" />
      {t('nativeZoneToggle')}
    </button>
  );
  // Offered only where the zone on the map is what keeps the shortcut from starting.
  const zoneRemoval = !waitingForLedger &&
    (zoneNow === 'heldOff' || zoneNow === 'heldOther' || zoneNow === 'heldShortcut') &&
    !starting && (
      <button
        type="button"
        className="secondary-button zone-removal"
        disabled={!canStop || removingZone || (snapshot.workActive === true && !canYield)}
        onClick={() => void removeZone()}
      >
        <ShieldOff size={16} aria-hidden="true" />
        {t('planManualRemove')}
      </button>
    );
  const unresolved = (catalogue?.startBlocked || nativeWork) && !catalogue?.writePending && (
    <div className="native-save-confirm">
      {catalogue?.startBlocked && <p role="status">{t('nativeStartBlocked')}</p>}
      <button
        type="button"
        className="secondary-button"
        disabled={!canStopShortcut || writing || starting}
        onClick={() => void runShortcut('stop')}
      >
        {t(catalogue?.startBlocked ? 'nativeStopAndCheck' : 'stopNativeCleaning')}
      </button>
    </div>
  );
  // Going on without the zone is offered only when the start itself is possible.
  const asksToSkipZone = !waitingForLedger && mapReady && mapMatches && startable && zoneNeedsDecision(zoneNow);
  const asked = confirming === undefined ? undefined : catalogue?.shortcuts.find(item => item.id === confirming);
  const askedDetails = asked && details?.shortcut.id === asked.id ? details : undefined;

  return (
    <section className="control-group plan-card shortcuts-card" aria-label={t('nativeShortcutsTitle')}>
      <button
        type="button"
        className="shortcuts-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={toggleExpanded}
      >
        <ListOrdered size={18} aria-hidden="true" />
        <span>{t('nativeShortcutsTitle')}</span>
        <ChevronDown size={17} aria-hidden="true" />
      </button>
      {expanded && (
        <div id={panelId} className="shortcuts-panel">
          {loading && !catalogue && <p role="status">{t('loading')}</p>}
          {problem && !editorOpen && (
            <p role="alert" className="dialog-error">
              {t(problem)}
            </p>
          )}
          {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
          {catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && (
            <p role="status" className="info-copy">
              {t('nativeEmpty')}
            </p>
          )}
          {!!catalogue?.shortcuts.length && (
            <ul className="shortcut-run-list">
              {catalogue.shortcuts.map(item => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="secondary-button shortcut-run"
                    disabled={writing || starting || !!draft}
                    onClick={() => ask(item.id)}
                  >
                    <Play size={15} aria-hidden="true" />
                    <span className="native-card-copy">
                      <strong dir="auto">{label(item)}</strong>
                      {item.activity !== 'idle' && (
                        <small>{t(item.activity === 'running' ? 'nativeRunning' : 'nativeUnknownActivity')}</small>
                      )}
                      <ShortcutMarks marks={marksOf(item)} t={t} />
                    </span>
                  </button>
                  {zonesExist && zoneButton(item)}
                </li>
              ))}
            </ul>
          )}
          {!editorOpen && unresolved}
          {!editorOpen && receipt && (
            <p role="status">
              {t(receipt)}
              {receiptReason && ` ${t(receiptReason)}`}
            </p>
          )}
          <div className="shortcuts-footer">
            <button type="button" className="secondary-button" onClick={openEditor}>
              <Pencil size={16} aria-hidden="true" />
              {t('nativeEditShortcuts')}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={t('nativeRefresh')}
              title={t('nativeRefresh')}
              disabled={loading || writing || starting}
              onClick={() => void refresh(selection)}
            >
              <RefreshCw size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
      {editorOpen && (
        <Modal title={t('nativeTitle')} closeLabel={t('close')} close={close} className="native-shortcuts-modal">
          {!draft && (
            <>
              <div className="native-shortcuts-toolbar">
                {catalogue?.status === 'online' && (
                  <p className="info-copy">{t(catalogue.writeSupported ? 'nativeManageIntro' : 'nativeEditInApp')}</p>
                )}
                {catalogue?.writeSupported && (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={!canCreate || !!draft}
                    onClick={() => beginDraft('create')}
                  >
                    <Plus size={16} />
                    {t('nativeCreate')}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary-button"
                  disabled={loading || writing || starting || !!draft}
                  onClick={() => void refresh(selection)}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  {t('nativeRefresh')}
                </button>
              </div>
              {catalogue?.writeSupported && (
                <p className="native-count">
                  {catalogue.shortcuts.length} / 10 · {t('nativeTitle')}
                </p>
              )}
            </>
          )}
          {writing && <p role="status">{t('nativeSaving')}</p>}
          {writeNotice && (
            <p role="status" className="native-save-confirm">
              {t(writeNotice)}
            </p>
          )}
          {catalogue?.writePending && (
            <div className="native-save-confirm">
              <p>{t('nativeWritePending')}</p>
              <button
                type="button"
                className="secondary-button"
                disabled={writing || loading || !csrf}
                onClick={() => void save({ operation: 'reconcile' })}
              >
                {t('nativeReconcile')}
              </button>
            </div>
          )}
          {loading && <p role="status">{t('loading')}</p>}
          {problem && (
            <p role="alert" className="dialog-error">
              {t(problem)}
            </p>
          )}
          {unresolved}
          {!loading &&
            !problem &&
            !draft &&
            catalogue?.writeSupported &&
            !catalogue.startBlocked &&
            (!mapReady ||
              !map?.revision ||
              !canStart ||
              catalogue.shortcuts.some(item => item.activity !== 'idle') ||
              catalogue.shortcuts.length >= 10) && (
              <p role="status">
                {t(
                  !mapReady || !map?.revision
                    ? 'nativeMapNeeded'
                    : !canStart || catalogue.shortcuts.some(item => item.activity !== 'idle')
                      ? 'nativeRobotBusy'
                      : 'nativeCatalogueFull',
                )}
              </p>
            )}
          {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
          {!draft && catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && (
            <p role="status">{t('nativeEmpty')}</p>
          )}
          {!draft && !!catalogue?.shortcuts.length && (
            <ul className="native-shortcut-list">
              {catalogue.shortcuts.map(item => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="secondary-button"
                    aria-pressed={selection === item.id}
                    disabled={loading || writing || starting || !!draft}
                    onClick={() => select(item.id)}
                  >
                    <ListOrdered size={19} aria-hidden="true" />
                    <span className="native-card-copy">
                      <strong dir="auto">{label(item)}</strong>
                      {aliasOf(item) && <small dir="auto">{item.name}</small>}
                      <ShortcutMarks marks={marksOf(item)} t={t} />
                      {item.activity !== 'idle' && (
                        <small>{t(item.activity === 'running' ? 'nativeRunning' : 'nativeUnknownActivity')}</small>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {draft && map && (
            <LazySection t={t}>
              <NativeShortcutEditor
                initial={draft}
                map={map}
                disabled={!canWrite}
                writing={writing}
                stale={draftStale}
                save={edit => void save(edit)}
                cancel={() => setDraft(undefined)}
                t={t}
              />
            </LazySection>
          )}
          {draft && !map && (
            <div>
              <p role="alert">{t('nativeDraftStale')}</p>
              <button type="button" className="secondary-button" disabled={writing} onClick={() => setDraft(undefined)}>
                {t('nativeCancelEdit')}
              </button>
            </div>
          )}
          {details && !draft && (
            <section className="native-shortcut-detail" aria-label={label(details.shortcut)} aria-busy={loading}>
              <div className="native-detail-header">
                <div>
                  <h3 dir="auto">{label(details.shortcut)}</h3>
                  <ShortcutMarks marks={marksOf(details.shortcut)} t={t} />
                  {aliasOf(details.shortcut) && (
                    <p className="info-copy">
                      {t('nativeRobotName')} <bdi>{details.shortcut.name}</bdi>
                    </p>
                  )}
                  <p className="info-copy">
                    {details.mapId ? `${t('map')} · ${mapMatches ? map?.name : details.mapId}` : t('nativeMapUnknown')}
                  </p>
                </div>
                {details.tasks && (
                  <span className="native-stage-count">
                    <bdi dir="ltr">{details.tasks.length}</bdi> {t('nativeStages')}
                  </span>
                )}
              </div>
              {aliasSync?.conflicts.length ? (
                <p role="alert" className="dialog-error">
                  {t('nativeAliasConflict')}
                </p>
              ) : null}
              {aliasSync?.shared && aliasSync.pending && (
                <p className="info-copy" role="status">
                  {t('nativeAliasPending')}
                </p>
              )}
              {csrf &&
                aliases &&
                (aliasDraft === undefined ? (
                  <button
                    type="button"
                    className="secondary-button native-alias-open"
                    onClick={() => {
                      setAliasFailed(false);
                      setAliasDraft({
                        text: aliasOf(details.shortcut) ?? '',
                        marks: marksOf(details.shortcut),
                        expected: aliases.find(entry => entry.id === details.shortcut.id) ?? null,
                      });
                    }}
                  >
                    <Tag size={15} aria-hidden="true" />
                    {t(entryOf(details.shortcut) ? 'nativeAliasEdit' : 'nativeAliasAdd')}
                  </button>
                ) : (
                  <form
                    className="native-alias-form"
                    onSubmit={event => {
                      event.preventDefault();
                      const { id, name } = details.shortcut;
                      const text = aliasDraft.text.trim();
                      if (text || aliasDraft.marks.length)
                        void saveAlias(id, name, text || null, aliasDraft.marks, aliasDraft.expected).then(saved => {
                          if (saved) setAliasDraft(undefined);
                        });
                    }}
                  >
                    <label>
                      {t('nativeAlias')}
                      <input
                        autoFocus
                        maxLength={40}
                        dir="auto"
                        value={aliasDraft.text}
                        disabled={aliasBusy}
                        onChange={event => setAliasDraft({ ...aliasDraft, text: event.target.value })}
                      />
                    </label>
                    <ShortcutMarkPicker
                      marks={aliasDraft.marks}
                      disabled={aliasBusy}
                      change={marks => setAliasDraft({ ...aliasDraft, marks })}
                      t={t}
                    />
                    <div>
                      <button
                        type="submit"
                        className="primary-button"
                        disabled={aliasBusy || !(aliasDraft.text.trim() || aliasDraft.marks.length)}
                      >
                        {t('nativeAliasSave')}
                      </button>
                      {entryOf(details.shortcut) && (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={aliasBusy}
                          onClick={() => {
                            const { id, name } = details.shortcut;
                            void saveAlias(id, name, null, [], aliasDraft.expected).then(saved => {
                              if (saved) setAliasDraft(undefined);
                            });
                          }}
                        >
                          {t('nativeAliasRemove')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={aliasBusy}
                        onClick={() => setAliasDraft(undefined)}
                      >
                        {t('cancelEdit')}
                      </button>
                    </div>
                    <p className="info-copy">{t('nativeAliasHint')}</p>
                    {aliasFailed && (
                      <p role="alert" className="dialog-error">
                        {t('nativeAliasFailed')}
                      </p>
                    )}
                  </form>
                ))}
              <div className="native-detail-actions">
                {nativeShortcutCanStart(details) && (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={!permitted}
                    onClick={() => ask(details.shortcut.id)}
                  >
                    <Play size={16} aria-hidden="true" />
                    {t('nativeStart')}
                  </button>
                )}
                {nativeShortcutCanStart(details) && mapMatches && zoneNow !== 'none' && zoneSwitch(details.shortcut.id)}
                {catalogue?.writeSupported && (
                  <>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!canEdit}
                      onClick={() => beginDraft('content')}
                    >
                      <Pencil size={16} />
                      {t('nativeEdit')}
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!canRename}
                      onClick={() => beginDraft('rename')}
                    >
                      <Type size={16} />
                      {t('nativeRename')}
                    </button>
                  </>
                )}
                {catalogue?.deleteSupported && (
                  <button type="button" className="secondary-button" disabled={!canDelete} onClick={deleteShortcut}>
                    <Trash2 size={16} aria-hidden="true" />
                    {t('nativeDelete')}
                  </button>
                )}
              </div>
              {nativeShortcutCanStart(details) && mapMatches && (
                <div className="native-zone-choice">
                  {(zones.length > 1 || zoneNow === 'missing') && (
                    <label>
                      {t('nativeZoneChoose')}
                      <select
                        value={zone?.id ?? ''}
                        disabled={!chosen.enabled || starting}
                        onChange={event => changePreference({ ...preference, plan: event.target.value })}
                      >
                        {!zone && (
                          <option value="" disabled>
                            {t('nativeZoneChoose')}
                          </option>
                        )}
                        {zones.map(entry => (
                          <option key={entry.id} value={entry.id}>
                            {entry.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <p className="info-copy" role="status">
                    {waitingForLedger
                      ? t('mapHoldCoordinationReconnect')
                      : zoneNotice(zoneNow, zone, zoneNeedsUpdate(snapshot), t)}
                  </p>
                  {zoneRemoval}
                </div>
              )}
              {(!mapMatches || !mapReady) && (
                <p role="status">{t(mapMatches ? 'nativeMapAwaitingVerification' : 'nativeActiveMap')}</p>
              )}
              {!nativeShortcutCanStart(details) && (
                <p role="status" className="info-copy">
                  {t(
                    details.startSupported === undefined &&
                      catalogue?.trialEnabled === false &&
                      catalogue.writeSupported
                      ? 'nativeUpdateBridge'
                      : 'nativeStartUnsupported',
                  )}
                </p>
              )}
              {details.tasks ? (
                <div className="native-plan-stage-grid">
                  {details.tasks.map((stage, index) => (
                    <StageCard
                      key={index}
                      stage={stage}
                      stageIndex={index}
                      map={mapMatches ? map : undefined}
                      device={device}
                      exclusion={exclusion}
                      t={t}
                    />
                  ))}
                </div>
              ) : (
                <p role="status">{t('nativeUnknownTasks')}</p>
              )}
            </section>
          )}
          {receipt && (
            <p role="status">
              {t(receipt)}
              {receiptReason && ` ${t(receiptReason)}`}
            </p>
          )}
        </Modal>
      )}
      {asked && (
        <Modal
          title={t('nativeStartTitle')}
          closeLabel={t('close')}
          close={() => setConfirming(undefined)}
          className="shortcut-confirm"
        >
          <div className="shortcut-confirm-name">
            <strong dir="auto">{label(asked)}</strong>
            <ShortcutMarks marks={marksOf(asked)} t={t} />
            {aliasOf(asked) && (
              <span className="info-copy">
                {t('nativeRobotName')} <bdi>{asked.name}</bdi>
              </span>
            )}
          </div>
          {loading && <p role="status">{t('loading')}</p>}
          {problem && (
            <p role="alert" className="dialog-error">
              {t(problem)}
            </p>
          )}
          {askedDetails && (!mapMatches || !mapReady) && (
            <p role="status">{t(mapMatches ? 'nativeMapAwaitingVerification' : 'nativeActiveMap')}</p>
          )}
          {askedDetails && !nativeShortcutCanStart(askedDetails) && <p role="status">{t('nativeStartUnsupported')}</p>}
          {askedDetails && nativeShortcutCanStart(askedDetails) && mapMatches && (
            <div className="shortcut-confirm-zone" data-state={zoneNow}>
              {zoneNow !== 'none' && (
                <div className="shortcut-confirm-zone-actions">
                  {zoneSwitch(askedDetails.shortcut.id)}
                  {zoneRemoval}
                </div>
              )}
              <p role="status">
                {waitingForLedger
                  ? t('mapHoldCoordinationReconnect')
                  : zoneNotice(zoneNow, zone, zoneNeedsUpdate(snapshot), t, false)}
                {asksToSkipZone && <strong> {t('nativeZoneSkipConfirm')}</strong>}
              </p>
            </div>
          )}
          {askedDetails?.tasks?.map((stage, index) => (
            <article key={index} className="shortcut-confirm-stage">
              <ShortcutMapPreview
                map={mapMatches ? map : undefined}
                deviceId={device}
                rooms={stage.map(task => task.roomId)}
                exclusion={exclusion}
                t={t}
              />
              <div>
                <h4>
                  {t('nativeStage')} {index + 1}
                </h4>
                <ul>
                  {stage.map(task => (
                    <li key={task.roomId}>
                      <bdi>{roomName(mapMatches ? map : undefined, task.roomId, t)}</bdi>{' '}
                      <small>
                        {t(task.mode)} · <bdi dir="ltr">×{task.passes}</bdi>
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            </article>
          ))}
          {askedDetails && canYield && startable && !waitingForLedger && (
            <p role="status" className="native-save-confirm">
              {t('nativeDryingFirst')}
            </p>
          )}
          {askedDetails &&
            mapReady &&
            !startable &&
            !zoneBlocks(zoneNow) &&
            zoneNow !== 'busy' &&
            !waitingForLedger && (
              <p role="status" className="info-copy">
                {t('nativeRobotBusy')}
              </p>
            )}
          {catalogue?.startBlocked && <p role="status">{t('nativeStartBlocked')}</p>}
          <div className="shortcut-confirm-actions">
            <button type="button" className="secondary-button" onClick={() => setConfirming(undefined)}>
              {t('cancelEdit')}
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={!permitted || askedDetails === undefined}
              onClick={confirmStart}
            >
              <Play size={16} aria-hidden="true" />
              {t(asksToSkipZone ? 'nativeStartWithoutZone' : canYield ? 'nativeStopDryingStart' : 'nativeStartAction')}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function roomName(map: MapData | undefined, id: number, t: (key: TextKey) => string) {
  const room = map?.rooms.find(item => item.id === id);
  return room ? localizedRoom(room, false, t) : `#${id}`;
}

// `asksLater` adds that a start will ask; the approval dialog is itself that question.
function zoneNotice(
  status: ZoneStatus,
  zone: SavedLivingKitchen | undefined,
  needsUpdate: boolean,
  t: (key: TextKey) => string,
  asksLater = true,
): ReactNode {
  switch (status) {
    case 'ready':
      return (
        <>
          {t('nativeZoneOn')} <bdi dir="auto">{zone?.name}</bdi>
        </>
      );
    case 'off':
      return t('nativeZoneOff');
    case 'covered':
      return t('nativeZonePermanent');
    case 'held':
      return t('nativeZoneHeld');
    case 'heldOff':
      return t('nativeZoneHeldOff');
    case 'heldOther':
      return t('nativeZoneHeldOther');
    case 'heldShortcut':
      return t('nativeZoneHeldShortcut');
    case 'heldChanging':
      return t('nativeZoneHeldChanging');
    case 'none':
      return t('nativeZoneNoShortcut');
    case 'loading':
      return t('nativeZoneLoading');
    case 'error':
      return t('nativeZoneReadFailed');
    case 'missing':
      return t('nativeZoneMissing');
    case 'busy':
      return t('nativeZoneBusy');
    case 'unavailable':
      return `${t(needsUpdate ? 'mapHoldExecutorUpdate' : 'mapHoldUnavailable')}${asksLater ? ` ${t('nativeZoneAsksFirst')}` : ''}`;
  }
}

function StageCard({
  stage,
  stageIndex,
  map,
  device,
  exclusion,
  t,
}: {
  stage: NativeShortcutTask[];
  stageIndex: number;
  map?: MapData;
  device: string;
  exclusion?: Bounds;
  t: (key: TextKey) => string;
}) {
  const headingId = useId();
  const roomIds = stage.map(task => task.roomId);
  const stageModes = [...new Set(stage.map(task => task.mode))].map(mode => t(mode));
  return (
    <article className="native-plan-stage-card" aria-labelledby={headingId}>
      <div className="native-plan-stage-card-header">
        <div>
          <h4 id={headingId}>
            {t('nativeStage')} {stageIndex + 1}
          </h4>
          <small>
            {stage.length} · {t('nativeSelectedRooms')}
            {stageModes.length ? ` · ${stageModes.join(' / ')}` : ''}
          </small>
        </div>
        <span className="native-stage-number">{stageIndex + 1}</span>
      </div>
      <div className="native-plan-stage-card-body">
        <ShortcutMapPreview map={map} deviceId={device} rooms={roomIds} exclusion={exclusion} t={t} />
        <div className="native-plan-room-list">
          {stage.map((task, roomIndex) => (
            <RoomPlanCard key={task.roomId} task={task} map={map} order={roomIndex + 1} t={t} />
          ))}
        </div>
      </div>
    </article>
  );
}

function RoomPlanCard({
  task,
  map,
  order,
  t,
}: {
  task: NativeShortcutTask;
  map?: MapData;
  order: number;
  t: (key: TextKey) => string;
}) {
  return (
    <div className="native-plan-room-card">
      <div className="native-plan-room-heading">
        <strong dir="auto">{roomName(map, task.roomId, t)}</strong>
        <span className="native-plan-order">{order}</span>
      </div>
      <div className="native-plan-choices" role="list">
        <PlanChoice label={t(task.mode)} hint={t('mode')}>
          {task.mode !== 'mop' && <Wind size={task.mode === 'sweep' ? 20 : 16} />}
          {task.mode !== 'sweep' && <Droplets size={task.mode === 'mop' ? 20 : 16} />}
        </PlanChoice>
        <PlanChoice label={`×${task.passes}`} hint={t('passes')} ltr>
          <Repeat2 size={20} />
        </PlanChoice>
        {task.mode !== 'mop' && (
          <PlanChoice label={t(task.suction)} hint={t('suction')}>
            <SuctionIcon value={task.suction} size={22} />
          </PlanChoice>
        )}
        {task.wetness != null && (
          <PlanChoice label={`${t('wetness')} ${task.wetness}`} hint={t('wetness')}>
            <Droplets size={20} />
          </PlanChoice>
        )}
        {task.route && (
          <PlanChoice label={t(task.route)} hint={t(task.mode === 'mop' ? 'planMopRoute' : 'sweepRoute')}>
            <RouteIcon value={task.route} size={26} />
          </PlanChoice>
        )}
      </div>
    </div>
  );
}

/** What the saved shortcut will do, drawn like a selected option of the cleaning controls. */
function PlanChoice({
  label,
  hint,
  ltr,
  children,
}: {
  label: string;
  hint: string;
  ltr?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="native-plan-choice" role="listitem" title={hint}>
      <span className="native-plan-choice-icon" aria-hidden="true">
        {children}
      </span>
      <span className="native-plan-choice-label" dir={ltr ? 'ltr' : undefined}>
        {label}
      </span>
    </span>
  );
}
