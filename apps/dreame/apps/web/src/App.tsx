import { StationMaintenanceControls } from './StationMaintenance';
import {
  decodeBootstrap,
  decodeSnapshot,
  decodeDevices,
  decodeLogout,
  decodeHistory,
  decodeHistoryMap,
  decodeSchedules,
  decodePhotos,
  decodeReceipt,
  decodeHealth,
} from '../../../packages/api-contracts/decode';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { HomeShortcutSettings, ShortcutCard } from '../../../../../shared/ui/react/HomeShortcuts';
import { shortcutMode } from '../../../../../shared/ui/home-shortcuts.js';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import {
  Activity,
  BatteryCharging,
  CalendarDays,
  CalendarClock,
  Camera,
  ChevronDown,
  Clock3,
  Globe2,
  House,
  Moon,
  Sun,
  Layers3,
  LayoutGrid,
  LogIn,
  PanelLeftClose,
  Pause,
  Play,
  Plug,
  Repeat2,
  ScanLine,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Waves,
  Wind,
} from 'lucide-react';
import type {
  Bounds,
  Command,
  History,
  MapEdit,
  Receipt,
  ReceiptRecord,
  SavedLivingKitchen,
  StationAction,
} from '../../../packages/api-contracts';
import type { Language, TextKey } from '../../../packages/i18n';
import { demoHistory, demoHistoryMaps, demoMaps, demoSnapshot, editDemoMap, runDemo } from './demo';
import { MapView } from './MapView';
import type { Scope } from './MapView';
import { PlanCalibration } from './PlanCalibration';
import { modeIcons } from './modeIcons';
import { NativeShortcuts } from './NativeShortcuts';
import { CleaningDefaults, useCleaningDefaults } from './CleaningDefaults';
import { RouteIcon } from './CleaningChoiceIcons';
import { Modal } from './Modal';
import { WorkConfirmation } from './WorkConfirmation';
import { stoppableDrying, yieldDrying } from './dryingYield';
import releaseManifest from '../../../package.json' with { type: 'json' };
import { Maintenance } from './Maintenance';
import { FaultAlerts } from './FaultAlerts';
import { CleaningProgress } from './CleaningProgress';
import { DryingProgress } from './DryingProgress';
import { cleaningView } from './cleaningView';
import { CleaningLevels } from './CleaningLevels';
import { useLiveMap } from './useLiveMap';
import { rememberChosenDevice, useDreameSession } from './useDreameSession';
import { DefaultRobot } from './DefaultRobot';
import { MapRepository } from './map-repository';
import { selectMaps, driveTargetMap } from './mapSelection';
import { appendCleaningZone, cleaningZoneCommand, replaceCleaningZone } from './cleaningZones';
import { boundedJson, viewOnlyPage } from '../../../../../shared/ui/react/device-client.ts';
import { usePageRole } from '../../../../../shared/ui/react/usePageRole.ts';
import { ApiError, isReceipt, loadLiveMap, mount, prefix, read, readReceipt, runtimePath } from './api';
import { CommandJournal } from './CommandJournal';
import { ManualDrive } from './ManualDrive';
import { RoomProfiles } from './RoomProfiles';
import { DashboardResize, readDashboardWidth } from './DashboardResize';
import { RoomShortcuts } from './RoomShortcuts';
import { IndependentPasses } from './IndependentPasses';
import { directIndependentCommand } from './cleaningPassPlan';
import type { PassCount } from './cleaningPassPlan';
import { resolvedTheme, subscribePresentation } from '../../../../../shared/ui/react/presentation';
import { FloatingNotice, NoticeStack } from '../../../../../shared/ui/react/FloatingNotice';
import { LazySection, lazyComponent } from './LazySection';
import { documentLanguage, useTranslations } from './useTranslations';

// Not part of the control dashboard: each loads when its screen is opened.
const CleaningHistory = lazyComponent(async () => (await import('./CleaningHistory')).CleaningHistory);
const Schedules = lazyComponent(async () => (await import('./Schedules')).Schedules);
const ObstaclePhotos = lazyComponent(async () => (await import('./ObstaclePhotos')).ObstaclePhotos);
const RobotSettings = lazyComponent(async () => (await import('./RobotSettings')).RobotSettings);
const VoiceSettings = lazyComponent(async () => (await import('./VoiceSettings')).VoiceSettings);
const CameraDiagnostics = lazyComponent(async () => (await import('./CameraDiagnostics')).CameraDiagnostics);
const HardwareValidation = lazyComponent(async () => (await import('./HardwareValidation')).HardwareValidation);

type Page = 'control' | 'station' | 'history' | 'schedules' | 'photos' | 'settings';
type Translator = (key: TextKey) => string;
type Confirmation =
  | { kind: 'command'; data: Command; deviceId?: string; interrupt: boolean }
  | { kind: 'drying'; deviceId?: string; program: string }
  | { kind: 'scope'; value: Scope; deviceId?: string; demo: boolean; reportedScope?: Scope | null; runId?: string };
const nav = [
  ['control', LayoutGrid],
  ['station', Plug],
  ['history', CalendarDays],
  ['schedules', CalendarClock],
  ['photos', Camera],
  ['settings', Settings2],
] as const;
const scopeItems = [
  ['all', House],
  ['rooms', LayoutGrid],
  ['zone', ScanLine],
] as const;
const geniusOptions = [
  ['routine', 'geniusRoutine', Sparkles],
  ['deep', 'geniusDeep', Layers3],
] as const;
const accountRegions = [
  ['us', 'regionAmericas'],
  ['eu', 'regionEurope'],
  ['sg', 'regionAsiaPacific'],
  ['cn', 'regionChina'],
  ['ru', 'regionRussia'],
  ['kr', 'regionKorea'],
  ['by', 'regionBelarus'],
] as const satisfies readonly (readonly [string, TextKey])[];
function readPreference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}
function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Keep the current choice for this page. */
  }
}
// The demonstration opens only when this browser chose it. A browser or origin
// without a saved choice (localStorage returns null) starts with the real vacuum.
const initialDemo = readPreference('dreame.mode') === 'demo';
// Progress and confirmations leave by themselves: the page keeps showing the live state of a run
// or a temporary zone in its own place. Every other notice is a fault and waits to be acknowledged.
const routineNotices: Partial<Record<TextKey, 'success' | 'info' | 'pending'>> = {
  verified: 'success',
  mapRefreshConfirmed: 'success',
  editSaved: 'success',
  nativeStartObserved: 'success',
  coordinatedControlConfirmed: 'success',
  accepted: 'info',
  submitted: 'info',
  coordinatedQueued: 'info',
  localExecutionQueued: 'info',
  editAccepted: 'info',
  mapHoldApplying: 'info',
  mapHoldRemoving: 'info',
  coordinatedControlAccepted: 'info',
  coordinatedStopAccepted: 'info',
  // Replaced by the answer to the stop itself, which always arrives.
  stopRequested: 'pending',
  dryingStopping: 'pending',
};

const loadDemoHistoryMap = async (id: string) => demoHistoryMaps[id as keyof typeof demoHistoryMaps] ?? null;
const noDemoPhotos = async () => [];

function RobotMark() {
  return (
    <span className="robot-mark" aria-hidden="true">
      <span>
        <i />
      </span>
    </span>
  );
}

function focusCommandJournal(workspace: HTMLElement | null) {
  const journal = workspace?.querySelector<HTMLElement>('#command-journal');
  journal?.focus({ preventScroll: true });
  journal?.scrollIntoView({ block: 'start', behavior: 'instant' });
}

export function App() {
  const shortcut = shortcutMode();
  const lang = useSyncExternalStore(subscribePresentation, documentLanguage);
  const texts = useTranslations(lang);
  const theme = useSyncExternalStore(subscribePresentation, resolvedTheme);
  const setLang = (value: Language) => window.homeHubPresentation?.set(value);
  const t: Translator = useCallback((key: TextKey) => texts[key] ?? key, [texts]);
  const [demo, setDemo] = useState(() => (shortcut ? false : initialDemo));
  const [demoState, setDemoState] = useState(demoSnapshot);
  const [demoGeometry, setDemoGeometry] = useState(demoMaps);
  const {
    realState,
    available,
    engineVersion,
    devices,
    setDevices,
    defaultDevice,
    setDefaultDevice,
    csrf,
    streamLost,
    applySession,
    showDevice,
    clearDevice,
    refreshSession,
    setMapVisible,
  } = useDreameSession();
  const [page, setPage] = useState<Page>('control');
  const workspaceRef = useRef<HTMLDivElement>(null);
  const pageEntryTarget = useRef<'journal' | undefined>(undefined);
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    // The same content element changes between desktop overflow and document
    // scrolling. Browsers can restore its old offset when overflow returns.
    // Reset only on navigation, not on live snapshots or settings updates.
    workspace.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });
    const target = pageEntryTarget.current;
    pageEntryTarget.current = undefined;
    if (page === 'settings' && target === 'journal') focusCommandJournal(workspace);
  }, [page]);
  const [driveHost, setDriveHost] = useState<HTMLDivElement | null>(null);
  const [stationHost, setStationHost] = useState<HTMLDivElement | null>(null);
  const [supervised, setSupervised] = useState<boolean>();
  useEffect(() => {
    if (demo || page !== 'settings' || !available || !engineVersion) return;
    const abort = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch(mount + '/health', {
          cache: 'no-store',
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
        });
        const health = decodeHealth(await boundedJson(response, 64 * 1024));
        if (!abort.signal.aborted && response.ok && health.service === 'dreame-bridge')
          setSupervised(health.supervised);
      } catch {
        /* The service connection has its own status indicator. */
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [available, demo, engineVersion, page]);
  const [dialog, setDialog] = useState(false);
  const [dialogError, setDialogError] = useState<TextKey>();
  const [authBusy, setAuthBusy] = useState(false);
  const [scope, setScope] = useState<Scope>('all');
  const [rooms, setRooms] = useState<number[]>([]);
  const toggleRoom = useCallback((id: number) => {
    setRooms(current => (current.includes(id) ? current.filter(room => room !== id) : [...current, id]));
  }, []);
  const [zones, setZones] = useState<Bounds[]>([]);
  const [showPlanCalibration, setShowPlanCalibration] = useState(false);
  const [areaChoice, setAreaChoice] = useState<{ view: string; floor: string; area: SavedLivingKitchen }>();
  const addZone = useCallback((bounds: Bounds) => {
    setZones(current => appendCleaningZone(current, bounds));
  }, []);
  const updateZone = useCallback((index: number, expected: Bounds, next: Bounds) => {
    setZones(current => replaceCleaningZone(current, index, expected, next));
  }, []);
  const removeZone = useCallback((index: number) => {
    setZones(current => current.filter((_, i) => i !== index));
  }, []);
  const clearZones = useCallback(() => setZones([]), []);
  const [passes, setPasses] = useState(1);
  const [separatePassesSelected, setSeparatePasses] = useState(false);
  const [sweepPasses, setSweepPasses] = useState<PassCount>(1);
  const [mopPasses, setMopPasses] = useState<PassCount>(2);
  const [floor, setFloor] = useState('');
  const [history, setHistory] = useState<{ deviceId: string; records?: History[]; failed?: boolean }>();
  const [historyAttempt, retryHistory] = useState(0);
  const [clock, setClock] = useState(Date.now);
  const [noticeState, setNoticeState] = useState<{ view: string; message: TextKey }>();
  const [, refreshCommands] = useState(0);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [collapsed, setCollapsed] = useState(() => readPreference('dreame.controls.collapsed') === 'yes');
  const [controlsWidth, setControlsWidth] = useState(readDashboardWidth);
  const commandFlights = useRef(new Map<string, { pending: boolean; stopping: boolean }>());
  const noticeSequence = useRef(0);
  const scopeContext = useRef(0);
  // A start that waits for the pad drying to stop, and what it must see: the newest render.
  const [yielding, setYielding] = useState(false);
  const nextStart = useRef<{ ready: boolean; drying: boolean; program: string; start: () => void }>(undefined);

  const snapshot = demo ? demoState : realState;
  const needsLogin = realState.connection === 'reauthRequired';
  const vaultMessage =
    realState.vaultIssue &&
    (
      {
        unreadable: 'vaultUnreadable',
        invalid: 'vaultInvalid',
        undecryptable: 'vaultUndecryptable',
        cleanupPending: 'vaultCleanupPending',
      } as const
    )[realState.vaultIssue];
  const selectedMaps = selectMaps(snapshot, floor);
  const mapId = selectedMaps.dashboard?.id ?? '';
  const revision = selectedMaps.dashboard?.revision ?? '';
  const deviceId = snapshot.device?.id;
  const cleaningDefaults = useCleaningDefaults(demo || !available ? undefined : deviceId, csrf);
  const runtimeGeneration = snapshot.runtimeGeneration;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runtimePath reads only the identity and generation of the snapshot.
  const scopedPath = useCallback((path: string) => runtimePath(path, snapshot), [deviceId, runtimeGeneration]);
  const loadHistoryMap = useCallback(
    (id: string, signal: AbortSignal) =>
      read(scopedPath(`/history/${encodeURIComponent(id)}/map`), decodeHistoryMap, 'GET', undefined, undefined, signal),
    [scopedPath],
  );
  const loadSchedules = useCallback(
    (signal: AbortSignal) => read(scopedPath('/schedules'), decodeSchedules, 'GET', undefined, undefined, signal),
    [scopedPath],
  );
  const loadPhotos = useCallback(
    (signal: AbortSignal) => read(scopedPath('/obstacles'), decodePhotos, 'GET', undefined, undefined, signal),
    [scopedPath],
  );
  const view = demo ? 'demo' : (deviceId ?? '') + ':' + (snapshot.runtimeGeneration ?? '');
  const currentView = useRef(view);
  const notice = noticeState?.view === view ? noticeState.message : undefined;
  const { pending = false, stopping = false } = commandFlights.current.get(view) ?? {};
  function setNotice(message?: TextKey) {
    if (currentView.current === view) setNoticeState(message ? { view, message } : undefined);
  }
  // An asynchronous stop result must never change another robot's draft.
  useLayoutEffect(() => {
    currentView.current = view;
    scopeContext.current++;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- A counter, not a node: the cleanup must raise its newest value.
      scopeContext.current++;
    };
  }, [view]);
  const [mapRepository] = useState(() => new MapRepository(loadLiveMap));
  const mapResource = useLiveMap(mapRepository, demo || shortcut ? undefined : deviceId, mapId, revision);
  const map = demo ? demoGeometry[mapId] : mapResource.map;
  const mapCurrent = demo || mapResource.current;
  // Point navigation uses the floor resolved by the bridge (including an
  // unambiguous single-floor catalog), independently of room-edit authority.
  const driveMapId = selectedMaps.drive?.id ?? '';
  const driveRevision = selectedMaps.drive?.revision ?? '';
  const driveMapResource = useLiveMap(
    mapRepository,
    !demo && !shortcut && driveMapId !== mapId ? deviceId : undefined,
    driveMapId,
    driveRevision,
  );
  const driveGeometry = driveMapId === mapId ? mapResource : driveMapResource;
  const driveLive =
    selectedMaps.navigation && driveGeometry.current && snapshot.live?.id === driveMapId ? snapshot.live : undefined;
  const driveTarget = driveTargetMap(selectedMaps.navigation, driveGeometry);

  const live = mapCurrent && snapshot.live?.id === mapId ? snapshot.live : undefined;
  const geometryTime = snapshot.freshness?.geometryAt;
  const progressTime = live ? snapshot.freshness?.progressAt : undefined;
  const mapTime = demo
    ? snapshot.updatedAt
    : mapCurrent
      ? Math.max(geometryTime ?? 0, progressTime ?? 0) || snapshot.updatedAt
      : undefined;
  const mapIsStale =
    !demo &&
    (snapshot.connection === 'stale' ||
      streamLost ||
      !available ||
      (geometryTime !== undefined && clock - geometryTime > 240_000));
  const liveProgressStale =
    !demo && Boolean(snapshot.cleaningJob) && (progressTime == null || clock - progressTime > 90_000);
  const onActiveMap = !!selectedMaps.active && selectedMaps.active.id === mapId;
  const dockReading =
    !demo &&
    !mapIsStale &&
    snapshot.liveDock &&
    snapshot.liveDock.id === snapshot.activeMap &&
    Math.abs(clock - snapshot.liveDock.observedAt) <= 240_000
      ? snapshot.liveDock
      : undefined;
  const liveDock =
    mapCurrent && dockReading?.id === mapId && dockReading.revision === revision ? dockReading : undefined;
  const [lastActiveFloor, setLastActiveFloor] = useState<{ view: string; id: string }>();
  const activeFloor = selectedMaps.active?.id;
  useEffect(() => {
    if (activeFloor) setLastActiveFloor({ view, id: activeFloor });
  }, [activeFloor, view]);
  const calibrationFloor =
    activeFloor ?? (lastActiveFloor?.view === view ? lastActiveFloor.id : undefined) ?? selectedMaps.dashboard?.id;
  const [refreshingMap, setRefreshingMap] = useState(false);
  async function refreshRobotMap() {
    if (!deviceId || !csrf || refreshingMap) return;
    setRefreshingMap(true);
    try {
      setNotice();
      const status = await read(
        scopedPath(`/devices/${encodeURIComponent(deviceId)}/map-refresh`),
        value => (typeof value === 'object' && value && 'status' in value ? value.status : undefined),
        'POST',
        {},
        csrf,
      );
      if (currentView.current !== view) return;
      refreshSession();
      mapResource.retry();
      if (status === 'confirmed') setNotice('mapRefreshConfirmed');
      if (status === 'unconfirmed') setNotice('mapRefreshUnconfirmed');
      if (status === 'unavailable') setNotice('mapLoadFailed');
    } catch {
      setNotice('mapLoadFailed');
    } finally {
      setRefreshingMap(false);
    }
  }
  const sharedRun = !demo && snapshot.coordinationArmed === true ? snapshot.sharedRun : undefined;
  const mapHold = sharedRun?.mapHold;
  const coordinationFresh =
    snapshot.coordinationUnknown !== true &&
    snapshot.coordinationUpdatedAt !== undefined &&
    Math.abs(clock - snapshot.coordinationUpdatedAt) < 16_000;
  const heldNative = coordinationFresh && mapHold === 'held' && sharedRun?.nativeHoldControl === true;
  const heldNativeStop = sharedRun?.nativeHoldControl === true && sharedRun.mapHeld === true;
  const exclusionBusy = !demo && !heldNative && (snapshot.exclusionBusy === true || Boolean(sharedRun));
  const durableControl = !mapHold && sharedRun?.durableControl === true && sharedRun.state !== 'cancel_review';
  const intent = sharedRun?.controlIntent;
  const controlPending =
    intent && (intent.status === 'pending' || intent.status === 'applying' || intent.status === 'unknown');
  const sharedRunNotice =
    !mapHold &&
    sharedRun &&
    (notice === 'coordinatedControlAccepted' ||
      notice === 'coordinatedControlConfirmed' ||
      notice === 'coordinatedStopAccepted')
      ? notice
      : undefined;
  const shortcutCanPause =
    exclusionBusy &&
    sharedRun?.state !== 'cancel_review' &&
    (durableControl ||
      snapshot.exclusionCanPause === true ||
      snapshot.localNativeActive === true ||
      sharedRun?.state === 'ready' ||
      (sharedRun?.state === 'dispatching' && (snapshot.phase === 'cleaning' || snapshot.phase === 'paused')));
  usePageRole();
  const readOnlyAccount = !demo && viewOnlyPage();
  const liveData = !authBusy && (demo || (available && !streamLost)) && snapshot.connection === 'online';
  const canControl = !readOnlyAccount && liveData;
  const canStop =
    !readOnlyAccount &&
    !authBusy &&
    (demo || (available && Boolean(csrf && deviceId))) &&
    (Boolean(sharedRun) || snapshot.connection === 'online' || snapshot.connection === 'stale');
  const phase = snapshot.phase;
  const active = snapshot.workActive ?? ['cleaning', 'paused', 'returning', 'stationBusy'].includes(phase);
  const canCancel = snapshot.canCancel ?? active;
  // The running job is read-only observation, never a draft to be submitted.
  // Keep the next-job selection independent, including when external updates arrive.
  const scopeLocked = !demo && (snapshot.cleaningJob ?? (phase === 'cleaning' || phase === 'paused'));
  const reportedScope = snapshot.cleaningScope;
  const displayedScope = scopeLocked ? reportedScope : scope;
  const jobLive = !mapIsStale && !liveProgressStale && onActiveMap ? live : undefined;
  const displayedRooms = scopeLocked ? (reportedScope === 'rooms' ? (jobLive?.activeRooms ?? []) : []) : rooms;
  const displayedZones = scopeLocked && reportedScope === 'zone' ? (jobLive?.activeZones ?? []) : [];
  const inactive = !active && (phase === 'docked' || phase === 'idle');
  const telemetryFaults =
    snapshot.faults ?? (snapshot.warning ? [{ code: snapshot.warning, meaning: snapshot.warning }] : []);
  const faults =
    snapshot.attention === undefined
      ? telemetryFaults
      : telemetryFaults.filter(fault => phase !== 'error' && [68, 114].includes(fault.meaning));
  const pausedWithoutReason =
    !demo &&
    scopeLocked &&
    phase === 'paused' &&
    !sharedRun &&
    snapshot.pauseReason !== 'docking' &&
    !snapshot.attention?.length &&
    !faults.length;
  async function acknowledgeNotice(id: string) {
    if (!deviceId || !csrf || readOnlyAccount) return;
    await read(
      scopedPath(`/devices/${encodeURIComponent(deviceId)}/attention/${encodeURIComponent(id)}/acknowledge`),
      value => {
        if (typeof value !== 'object' || !value || !('acknowledged' in value) || value.acknowledged !== true)
          throw new Error('acknowledgement unavailable');
        return value;
      },
      'POST',
      {},
      csrf,
    );
    if (currentView.current === view) refreshSession();
  }

  useEffect(() => {
    if (!shortcut) savePreference('dreame.controls.collapsed', collapsed ? 'yes' : 'no');
  }, [collapsed, shortcut]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);
  useLayoutEffect(() => {
    setRooms([]);
    setZones([]);
  }, [demo, mapId, revision, deviceId]);
  useEffect(() => {
    setFloor('');
    setScope('all');
    setPasses(1);
    setSeparatePasses(false);
    setSweepPasses(1);
    setMopPasses(2);
    setNoticeState(undefined);
    setConfirmation(undefined);
    noticeSequence.current++;
  }, [view]);
  useEffect(() => {
    if (page !== 'history' || demo || !deviceId) return;
    const controller = new AbortController();
    setHistory(undefined);
    read(runtimePath('/history', snapshot), decodeHistory, 'GET', undefined, undefined, controller.signal)
      .then(records => {
        if (!controller.signal.aborted) setHistory({ deviceId, records });
      })
      .catch(() => {
        if (!controller.signal.aborted) setHistory({ deviceId, failed: true });
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runtimePath reads only the identity and generation of the snapshot.
  }, [page, demo, deviceId, snapshot.runtimeGeneration, historyAttempt]);
  useEffect(() => {
    if (!demo || demoState.phase !== 'cleaning') return;
    const interval = window.setInterval(
      () =>
        setDemoState(current => {
          const area = (current.area ?? 0) + 1;
          const position = [158 + (area % 13) * 18, 162 + (Math.floor(area / 13) % 5) * 32];
          return {
            ...current,
            area,
            minutes: Math.ceil(area * 1.4),
            updatedAt: Date.now(),
            live: current.live && { ...current.live, robot: { x: position[0], y: position[1], angle: 0 } },
          };
        }),
      2300,
    );
    return () => clearInterval(interval);
  }, [demo, demoState.phase]);

  function changeMode(enabled: boolean, nextPage: Page = 'control') {
    savePreference('dreame.mode', enabled ? 'demo' : 'live');
    setDemo(enabled);
    setSeparatePasses(false);
    setFloor('');
    setNotice(undefined);
    setConfirmation(undefined);
    setScope('all');
    setRooms([]);
    setZones([]);
    setPage(nextPage);
  }
  async function openConnection() {
    if (
      demo &&
      !needsLogin &&
      (realState.device || realState.connection === 'connecting' || realState.connection === 'reconnecting')
    ) {
      changeMode(false);
      return;
    }
    setDialogError(undefined);
    setDialog(true);
    if (realState.connection !== 'selectDevice' || devices.length) return;
    setAuthBusy(true);
    try {
      const current = await read('/session', decodeBootstrap);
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
    if (!available || !csrf) {
      setDialogError('unavailable');
      return;
    }
    setDialogError(undefined);
    setAuthBusy(true);
    const data = new FormData(event.currentTarget);
    try {
      const found = await read('/login', decodeDevices, 'POST', Object.fromEntries(data), csrf);
      setDevices(found);
      if (!found.length) setDialogError('noDevices');
    } catch (error) {
      if (error instanceof Error && error.message === 'conflict') {
        try {
          const current = await read('/session', decodeBootstrap);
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
    } finally {
      setAuthBusy(false);
    }
  }
  async function chooseDevice(id: string, fromSettings = false) {
    if (authBusy || !csrf) return;
    setAuthBusy(true);
    setDialogError(undefined);
    try {
      const result = await read('/device', decodeSnapshot, 'POST', { id }, csrf);
      if (result.device?.id !== id) throw new Error('invalid robot selection');
      showDevice(result);
      rememberChosenDevice(id);
      changeMode(false, fromSettings ? 'settings' : 'control');
      setDialog(false);
    } catch (error) {
      // Selection may have committed before an HTTP response was lost. Read
      // the actual session instead of resending a possibly completed switch.
      if (!(error instanceof ApiError) || error.status >= 500) {
        const current = await read('/session', decodeBootstrap).catch(() => undefined);
        if (current?.snapshot.device?.id === id) {
          applySession(current);
          showDevice(current.snapshot);
          rememberChosenDevice(id);
          changeMode(false, fromSettings ? 'settings' : 'control');
          setDialog(false);
          return;
        }
      }
      const message = error instanceof Error && error.message === 'conflict' ? 'deviceSwitchBusy' : 'deviceSwitchError';
      if (fromSettings) setNotice(message);
      else setDialogError(message);
    } finally {
      setAuthBusy(false);
    }
  }
  async function disconnect() {
    if (!window.confirm(t('logoutPrompt'))) return;
    try {
      const result = await read('/logout', decodeLogout, 'POST', {}, csrf);
      clearDevice();
      mapRepository.clear();
      changeMode(true);
      if (result.vaultIssue === 'cleanupPending') setNotice('vaultCleanupPending');
    } catch {
      setNotice('unavailable');
    }
  }
  function bindStop(data: Command): Command {
    return data.kind === 'stop' && sharedRun && !mapHold ? { kind: 'coordinatedStop', run: sharedRun.id } : data;
  }
  async function command(
    request: Command,
    interrupt = false,
    held?: { request: string; refused: (reason?: TextKey) => void },
    expectedHold?: string,
  ): Promise<Receipt | undefined> {
    const data = bindStop(request);
    const stop = data.kind === 'stop' || data.kind === 'coordinatedStop';
    const remove = data.kind === 'removeMapHold';
    const shortcutControl =
      shortcutCanPause &&
      !interrupt &&
      (data.kind === 'pause' ||
        data.kind === 'resume' ||
        data.kind === 'coordinatedPause' ||
        data.kind === 'coordinatedResume');
    const independentStationStop = data.kind === 'stopDry' && !interrupt;
    const flight = commandFlights.current.get(view) ?? { pending: false, stopping: false };
    if (
      !(stop || remove ? canStop : canControl && (!exclusionBusy || shortcutControl || independentStationStop)) ||
      flight.stopping ||
      (flight.pending && !stop)
    )
      return;
    setNotice(stop ? 'stopRequested' : undefined);
    const id = held?.request ?? crypto.randomUUID();
    if (demo) {
      setDemoState(current => runDemo(interrupt ? runDemo(current, { kind: 'stop' }) : current, data));
      if (stop) setNotice('verified');
      return { id, status: 'verified' };
    }
    if (!deviceId) return;
    const action = stop ? 'stopping' : 'pending';
    flight[action] = true;
    commandFlights.current.set(view, flight);
    refreshCommands(value => value + 1);
    const sequence = ++noticeSequence.current;
    const show = (receipt: Receipt) => {
      if (receipt.status === 'runChanged') refreshSession();
      const runControl = data.kind === 'coordinatedPause' || data.kind === 'coordinatedResume';
      if (sequence === noticeSequence.current)
        setNotice(
          receipt.status === 'unknown'
            ? stop
              ? 'stopUnconfirmed'
              : 'unknownReceipt'
            : data.kind === 'coordinatedShortcut' && data.mapOnly && receipt.status === 'submitted'
              ? 'mapHoldApplying'
              : (remove || (data.kind === 'coordinatedStop' && mapHold)) && receipt.status === 'accepted'
                ? 'mapHoldRemoving'
                : (data.kind === 'coordinatedClean' || data.kind === 'coordinatedShortcut') &&
                    receipt.status === 'submitted'
                  ? snapshot.localExecution
                    ? 'localExecutionQueued'
                    : 'coordinatedQueued'
                  : runControl && receipt.status === 'accepted'
                    ? 'coordinatedControlAccepted'
                    : runControl && receipt.status === 'verified'
                      ? 'coordinatedControlConfirmed'
                      : stop && receipt.status === 'accepted'
                        ? 'coordinatedStopAccepted'
                        : data.kind === 'startNativeShortcut' && receipt.status === 'verified'
                          ? 'nativeStartObserved'
                          : data.kind === 'editMap' && receipt.status === 'verified'
                            ? 'editSaved'
                            : data.kind === 'editMap' && receipt.status === 'accepted'
                              ? 'editAccepted'
                              : receipt.status,
        );
      return receipt;
    };
    try {
      const outgoing =
        data.kind === 'coordinatedClean'
          ? {
              ...data,
              plan: { ...data.plan, format: 3, id, name: 'Cleaning plan' },
            }
          : data;
      const receipt = await read(
        runtimePath('/commands', snapshot),
        decodeReceipt,
        'POST',
        {
          id,
          deviceId,
          issuedAt: Date.now(),
          command: outgoing,
          ...(interrupt ? { interrupt } : {}),
          ...(expectedHold ? { expectedHold } : {}),
        },
        csrf,
      );
      if (!isReceipt(receipt, id)) throw new Error('invalid command receipt');
      return show(receipt);
    } catch (error) {
      // A refusal is not proof that nothing reached the robot: only the answer's own mark, the
      // service's reason, or a receipt record that says so can show it. Otherwise the record of
      // this command is asked what happened to it. A service that has no record of the id never
      // began to send it, because the record is written before any send.
      const refusal =
        error instanceof ApiError && (error.status < 500 || error.message === 'coordinationUnknown')
          ? error
          : undefined;
      const unsentProof = !!refusal && (refusal.notSent || refusal.message === 'coordinationUnknown');
      let prior: ReceiptRecord | undefined;
      let absent = false;
      if (!unsentProof) {
        try {
          prior = await readReceipt(id, AbortSignal.timeout(5000), snapshot);
        } catch (lookup) {
          absent = lookup instanceof ApiError && lookup.status === 404;
        }
      }
      if (isReceipt(prior, id)) return show(prior);
      if (refusal?.notSent || prior?.status === 'notDispatched') held?.refused(refusal?.message as TextKey | undefined);
      if (!refusal || !(unsentProof || absent || prior?.status === 'rejected' || prior?.status === 'notDispatched')) {
        if (sequence === noticeSequence.current)
          setNotice(
            prior?.status === 'rejected'
              ? 'commandError'
              : prior?.status === 'notDispatched'
                ? 'notDispatched'
                : stop
                  ? 'stopUnconfirmed'
                  : 'unknownReceipt',
          );
        return;
      }
      if (sequence === noticeSequence.current)
        setNotice(
          [403, 408, 409, 423, 429].includes(refusal.status) ||
            ['coordinationUnknown', 'nativeStartCheckFailed', 'nativeShortcutNotReady'].includes(refusal.message)
            ? (refusal.message as TextKey)
            : data.kind === 'zone'
              ? 'zoneRejected'
              : data.kind === 'editMap'
                ? data.edit.kind === 'splitRoom'
                  ? 'splitRoomRejected'
                  : data.edit.kind === 'mergeRooms'
                    ? 'mergeRoomsRejected'
                    : 'editError'
                : data.kind === 'wetness'
                  ? 'wetnessRejected'
                  : 'commandError',
        );
    } finally {
      flight[action] = false;
      if (!flight.pending && !flight.stopping) commandFlights.current.delete(view);
      refreshCommands(value => value + 1);
    }
  }
  function verifyShortcutStop(run: string) {
    if (snapshot.shortcutReview && sharedRun?.id === run && window.confirm(t('verifyShortcutStopConfirm'))) {
      void command({ kind: 'stop' }, false, undefined, run);
    }
  }
  function openJournal() {
    if (page === 'settings') focusCommandJournal(workspaceRef.current);
    else {
      pageEntryTarget.current = 'journal';
      setPage('settings');
    }
    setNotice(undefined);
  }
  function requestChange(request: Command, interrupt = active) {
    const data = bindStop(request);
    const stop = data.kind === 'stop' || data.kind === 'coordinatedStop';
    if (stop ? snapshot.phase === 'stationBusy' : interrupt) {
      setConfirmation({ kind: 'command', data, deviceId, interrupt: !stop });
    } else {
      void command(data);
    }
  }
  async function saveMapEdit(edit: MapEdit): Promise<Receipt | undefined> {
    if (
      !map ||
      !mapCurrent ||
      !onActiveMap ||
      !inactive ||
      !canControl ||
      exclusionBusy ||
      mapHold ||
      pending ||
      mapIsStale
    )
      return;
    if (demo) {
      setDemoGeometry(current => ({ ...current, [mapId]: editDemoMap(current[mapId], edit) }));
      setNotice('editSaved');
      return { id: crypto.randomUUID(), status: 'verified' };
    }
    return command({ kind: 'editMap', mapId, revision, edit });
  }

  function selectScope(value: Scope) {
    setScope(value);
    setZones([]);
    setRooms([]);
    setPasses(1);
  }
  const jobAction = (mapHold ? !heldNative : sharedRun?.state === 'cancel_review')
    ? undefined
    : durableControl && controlPending
      ? intent.action === 'pause'
        ? 'resume'
        : 'pause'
      : phase === 'cleaning'
        ? 'pause'
        : phase === 'paused'
          ? 'resume'
          : (durableControl || sharedRun?.state === 'ready') && sharedRun
            ? sharedRun.controlPaused
              ? 'resume'
              : 'pause'
            : undefined;
  function controlJob(action: 'pause' | 'resume') {
    return command(
      durableControl && sharedRun
        ? { kind: action === 'pause' ? 'coordinatedPause' : 'coordinatedResume', run: sharedRun.id }
        : { kind: action },
    );
  }
  function startNew() {
    if (scopeLocked || yielding) return;
    if (yieldStart) {
      setConfirmation({ kind: 'drying', deviceId, program: startProgram });
      return;
    }
    submitStart();
  }
  async function startAfterDrying(program: string) {
    const context = scopeContext.current;
    setYielding(true);
    setNotice('dryingStopping');
    try {
      const outcome = await yieldDrying({
        stop: async () => {
          const receipt = await command({ kind: 'stopDry' });
          if (receipt) setNotice('dryingStopping');
          return receipt;
        },
        drying: () => nextStart.current?.drying === true,
        ready: () => scopeContext.current === context && nextStart.current?.ready === true,
      });
      if (scopeContext.current !== context) return;
      // The approval was for this cleaning; a selection that changed meanwhile is not started.
      if (outcome === 'ready' && nextStart.current?.program === program) nextStart.current.start();
      else setNotice(outcome === 'stopFailed' ? 'dryingNotStopped' : 'dryingStartCancelled');
    } finally {
      setYielding(false);
    }
  }
  function submitStart() {
    if (needsPlanExecution) {
      if (coordinatedCommand && inactive && !disabled)
        void command(coordinatedCommand).then(receipt => {
          if (receipt?.status === 'submitted' && selectedArea)
            setAreaChoice(choice => (choice?.area === selectedArea ? undefined : choice));
        });
      return;
    }
    if (independent) {
      if (directPassCommand && inactive && !disabled && readyScope) requestChange(directPassCommand, false);
      return;
    }
    startNative();
  }
  function startNative() {
    if (scope === 'rooms') requestChange({ kind: 'rooms', rooms, mapId, revision, passes: passes || undefined });
    else if (scope === 'zone' && zones.length)
      requestChange(cleaningZoneCommand(zones, mapId, revision, passes || undefined));
    else if (scope === 'all') requestChange({ kind: 'start' });
  }
  const startLabel = jobAction ?? (active ? 'startNew' : 'start');
  const genius = snapshot.cleanGenius;
  const geniusActive = Boolean(genius && genius.level !== 'off');
  const separatePassesAvailable = snapshot.mode === 'sweepThenMop' && !geniusActive;
  const independent = separatePassesAvailable && separatePassesSelected;
  const selectedArea =
    independent && areaChoice?.view === view && areaChoice.floor === mapId ? areaChoice.area : undefined;
  useEffect(() => {
    if (!separatePassesAvailable) setSeparatePasses(false);
    if (!independent) setAreaChoice(undefined);
  }, [separatePassesAvailable, independent]);
  function toggleSeparatePasses() {
    if (!independent) setPasses(1);
    setSeparatePasses(!independent);
  }
  const readyScope =
    scope === 'all' ||
    (!geniusActive &&
      mapCurrent &&
      onActiveMap &&
      !mapIsStale &&
      (scope === 'rooms' ? rooms.length > 0 : zones.length > 0));
  const directPassCommand =
    independent &&
    !selectedArea &&
    (demo || snapshot.independentNativePassGuard === true) &&
    mapCurrent &&
    onActiveMap &&
    !mapIsStale
      ? directIndependentCommand({
          scope,
          mode: snapshot.mode,
          sweep: sweepPasses,
          mop: mopPasses,
          mapId,
          mapRevision: revision,
          rooms,
          zones,
          customized: snapshot.deviceSettings?.customizedCleaning,
          geniusActive,
        })
      : undefined;
  const armed = !demo && snapshot.coordinationArmed === true;
  const localExecution = !demo && snapshot.localExecution === true;
  const needsPlanExecution = (armed || localExecution) && independent && !directPassCommand;
  const planReady =
    localExecution ||
    (coordinationFresh &&
      snapshot.coordinatedPlansAvailable === true &&
      snapshot.coordinatedPlansReady === true &&
      (!selectedArea || snapshot.regularAreaReady === true));
  const plannedCommand: Command | undefined =
    needsPlanExecution &&
    !mapHold &&
    snapshot.mode &&
    mapId &&
    revision &&
    mapCurrent &&
    onActiveMap &&
    !mapIsStale &&
    readyScope &&
    snapshot.deviceSettings?.customizedCleaning === false &&
    !geniusActive
      ? {
          kind: 'coordinatedClean',
          floor: mapId,
          plan: {
            mode: snapshot.mode,
            mapRevision: revision,
            sweepPasses,
            mopPasses,
            ...(selectedArea ? { area: selectedArea } : {}),
            target: scope === 'rooms' ? { scope, rooms } : scope === 'zone' ? { scope, zones } : { scope },
          },
        }
      : undefined;
  const coordinatedCommand = planReady ? plannedCommand : undefined;
  // Separate passes start only on a free robot. While the pads are drying no computer reports
  // itself ready for them, so that is checked again after the drying has stopped.
  const canYield =
    !demo &&
    stoppableDrying(snapshot) &&
    !pending &&
    !stopping &&
    !exclusionBusy &&
    canControl &&
    (!mapHold || heldNative);
  const yieldStart =
    canYield &&
    independent &&
    readyScope &&
    Boolean(
      directPassCommand ||
      (plannedCommand && (localExecution || (coordinationFresh && snapshot.coordinatedPlansAvailable === true))),
    );
  const startProgram = JSON.stringify([
    mapId,
    scope,
    rooms,
    zones,
    snapshot.mode,
    sweepPasses,
    mopPasses,
    selectedArea ?? null,
  ]);
  const canStart =
    Boolean(jobAction) ||
    (!scopeLocked &&
      (needsPlanExecution
        ? Boolean(coordinatedCommand) && inactive
        : independent
          ? Boolean(directPassCommand) && inactive
          : inactive || canCancel) &&
      readyScope) ||
    yieldStart;
  const disabled = pending || stopping || exclusionBusy || !canControl;
  nextStart.current = {
    drying: stoppableDrying(snapshot),
    program: startProgram,
    start: submitStart,
    ready: !disabled && inactive && independent && readyScope && Boolean(directPassCommand ?? coordinatedCommand),
  };
  const jobDisabled = pending || stopping || !canControl || (exclusionBusy && !shortcutCanPause);
  const settingsDisabled = disabled || Boolean(mapHold) || (!inactive && !canCancel);
  const cleaningLevelsDisabled = disabled || (mapHold ? !inactive : !inactive && !canCancel);
  async function applyCleaningDefaults() {
    const defaults = cleaningDefaults.current?.value;
    if (
      !defaults ||
      active ||
      pending ||
      cleaningLevelsDisabled ||
      (defaults.mode && !snapshot.modes.includes(defaults.mode))
    )
      return;
    const mode = defaults.mode ?? snapshot.mode;
    if (defaults.mode && (defaults.mode !== snapshot.mode || geniusActive)) {
      const receipt = await command({ kind: 'mode', value: defaults.mode });
      if (receipt?.status !== 'verified' || currentView.current !== view) return;
    }
    setPasses(defaults.passes);
    setSweepPasses(defaults.sweepPasses);
    setMopPasses(defaults.mopPasses);
    setSeparatePasses(mode === 'sweepThenMop' && defaults.separate);
  }
  const stopPending = !canStop || stopping;
  const scopeNeedsStop = scopeLocked || (demo && Boolean(jobAction));
  const scopeChangeAvailable = !disabled && canCancel && canStop;
  function canSelectScope(value: Scope) {
    if (pending || stopping || (value !== 'all' && !map)) return false;
    return !scopeNeedsStop || (scopeChangeAvailable && value !== displayedScope);
  }
  function requestScopeChange(value: Scope) {
    if (!canSelectScope(value) || value === displayedScope) return;
    if (scopeNeedsStop) {
      setConfirmation({ kind: 'scope', value, deviceId, demo, reportedScope: displayedScope, runId: sharedRun?.id });
    } else selectScope(value);
  }
  // Revalidate at confirmation time: telemetry can change while the dialog is open.
  const scopeConfirmationAllowed =
    confirmation?.kind === 'scope' &&
    confirmation.deviceId === deviceId &&
    confirmation.demo === demo &&
    confirmation.runId === sharedRun?.id &&
    canSelectScope(confirmation.value) &&
    (scopeNeedsStop ? displayedScope === confirmation.reportedScope : inactive && !disabled);
  // The drying may also have ended by itself while the question was open.
  const dryingConfirmationAllowed =
    confirmation?.kind === 'drying' &&
    confirmation.deviceId === deviceId &&
    confirmation.program === startProgram &&
    !yielding &&
    (yieldStart || nextStart.current?.ready === true);
  async function confirmWork() {
    if (!confirmation || confirmation.deviceId !== deviceId) return;
    if (confirmation.kind === 'drying') {
      if (!dryingConfirmationAllowed) return;
      setConfirmation(undefined);
      await startAfterDrying(confirmation.program);
      return;
    }
    if (confirmation.kind === 'command') {
      if (confirmation.interrupt ? disabled : stopPending) return;
      setConfirmation(undefined);
      if (confirmation.data.kind === 'stop' && sharedRun && !heldNativeStop) {
        setNotice('runChanged');
        return;
      }
      await command(confirmation.data, confirmation.interrupt);
      return;
    }
    if (!scopeConfirmationAllowed) return;
    setConfirmation(undefined);
    if (!scopeNeedsStop) {
      selectScope(confirmation.value);
      return;
    }
    const context = scopeContext.current;
    // No new task is submitted here. The bridge verifies the stop before we
    // update the independent next-job draft; live telemetry still owns the map.
    const receipt = await command({ kind: 'stop' });
    if (receipt?.status === 'verified' && scopeContext.current === context) selectScope(confirmation.value);
  }
  const name = snapshot.device?.name || 'Dreame L20 Ultra';
  const linked = demo || snapshot.device;
  const locale = lang === 'he' ? 'he-IL' : 'en-GB';
  const dateFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Jerusalem',
  });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Asia/Jerusalem',
  });
  const connection = demo
    ? 'demo'
    : streamLost || !available
      ? 'bridgeOffline'
      : snapshot.connection === 'reconnecting' && snapshot.recovery
        ? snapshot.recovery.reason === 'network'
          ? 'reconnectingNetwork'
          : 'reconnectingCloud'
        : snapshot.connection;
  const connectionAction = needsLogin
    ? 'reauthRequired'
    : realState.device
      ? 'liveMode'
      : realState.connection === 'selectDevice'
        ? 'selectDevice'
        : 'connect';
  const recorded = demo ? demoHistory : history?.deviceId === deviceId ? history?.records : undefined;
  const directStation = snapshot.station;
  const stationAfterCancel: StationAction[] = (snapshot.stationAfterCancel ?? []).filter(
    action => action === 'dry' && !directStation.includes('stopDry'),
  );
  const stationActions = [...new Set([...directStation, ...stationAfterCancel])]
    .filter(action => !mapHold || action === 'stopDry' || (action === 'stopWash' && heldNative))
    .map(action => {
      const label =
        action === 'wash' && snapshot.stationStatus === 'stationPaused'
          ? 'resumeWash'
          : (phase === 'cleaning' || phase === 'paused') && action === 'wash'
            ? 'washDuringJob'
            : (phase === 'cleaning' || phase === 'paused') && action === 'empty'
              ? 'emptyDuringJob'
              : action;
      const Icon =
        action === 'empty' || action === 'dry'
          ? Wind
          : action === 'stopDry'
            ? Square
            : action === 'stopWash'
              ? Pause
              : Waves;
      const activeAction =
        directStation.includes(action) && (action === 'stopDry' || action === 'stopWash' || label === 'resumeWash');
      return (
        <button
          type="button"
          key={action}
          className="secondary-button"
          data-active-action={activeAction || undefined}
          disabled={mapHold && action === 'stopDry' ? !canControl || pending || stopping : disabled}
          onClick={() => requestChange({ kind: action }, !directStation.includes(action))}
        >
          <Icon size={15} aria-hidden="true" />
          {t(label)}
        </button>
      );
    });
  const canReplaceJob = !mapHold && !scopeLocked && canCancel && Boolean(jobAction);
  const dashboardExtras = (stationActions.length > 0 || canReplaceJob) && (
    <div className="dashboard-station" role="group" aria-label={t('station')}>
      {stationActions}
      {canReplaceJob && (
        <button
          type="button"
          className="secondary-button"
          disabled={disabled || independent || !readyScope}
          onClick={startNew}
        >
          <Play size={15} aria-hidden="true" />
          {t('startNew')}
        </button>
      )}
    </div>
  );
  const cancelButton = (mapHold
    ? heldNativeStop && canCancel
    : exclusionBusy || canCancel || (canStop && (snapshot.connection === 'stale' || streamLost))) && (
    <button
      type="button"
      className="secondary-button cancel-work"
      disabled={stopPending}
      onClick={() => requestChange({ kind: 'stop' })}
    >
      <Square size={16} />
      {t(mapHold ? 'stopNativeCleaning' : 'cancelWork')}
    </button>
  );
  const scopeStatus =
    phase === 'stationBusy' && snapshot.stationStatus && snapshot.stationStatus !== 'stationIdle'
      ? t(snapshot.stationStatus as TextKey)
      : t(phase);
  const statusAction =
    jobAction ??
    (directStation.includes('stopDry')
      ? 'stopDry'
      : directStation.includes('stopWash')
        ? 'stopWash'
        : directStation.includes('wash') && snapshot.stationStatus === 'stationPaused'
          ? 'resumeWash'
          : undefined);
  const StatusIcon =
    statusAction === 'stopDry'
      ? Square
      : statusAction === 'pause' || statusAction === 'stopWash'
        ? Pause
        : statusAction
          ? Play
          : Activity;
  const statusControl = linked && (
    <div className="map-status">
      <span className="map-status-caption">{t('robotState')}</span>
      {statusAction ? (
        <button
          type="button"
          className="control-state"
          data-phase={phase}
          disabled={jobAction ? jobDisabled : disabled}
          aria-label={`${scopeStatus} · ${t(statusAction)}`}
          title={t(statusAction)}
          onClick={() =>
            void (jobAction
              ? controlJob(jobAction)
              : command({ kind: statusAction === 'resumeWash' ? 'wash' : statusAction }))
          }
        >
          <StatusIcon size={15} aria-hidden="true" />
          <span>{scopeStatus}</span>
        </button>
      ) : (
        <span className="control-state" data-phase={phase}>
          <StatusIcon size={15} aria-hidden="true" />
          {scopeStatus}
        </span>
      )}
    </div>
  );
  // One line that says what Start will do with the separate counts, or what is missing.
  // Coordination problems are reported once, next to Start.
  const independentStatus: TextKey | undefined =
    !independent || jobAction
      ? undefined
      : scope === 'rooms' && !rooms.length
        ? 'independentSelectRooms'
        : scope === 'zone' && !zones.length
          ? 'independentSelectZone'
          : directPassCommand
            ? 'independentDirect'
            : coordinatedCommand
              ? localExecution
                ? 'independentLocal'
                : 'coordinatedStart'
              : needsPlanExecution && mapHold
                ? 'independentHeldArea'
                : !localExecution && selectedArea && snapshot.regularAreaReady !== true
                  ? 'mapHoldUnavailable'
                  : needsPlanExecution
                    ? undefined
                    : demo
                      ? 'independentDemo'
                      : 'independentNeedsCoordination';
  const coordinationNotice = yieldStart
    ? 'startStopsDrying'
    : needsPlanExecution &&
      !jobAction &&
      !sharedRun &&
      (!localExecution && !coordinationFresh
        ? 'coordinatedStatusStale'
        : !localExecution && !planReady && !selectedArea
          ? 'coordinatedWaitingExecutor'
          : snapshot.deviceSettings?.customizedCleaning === true
            ? 'coordinatedCustomizedOn'
            : snapshot.deviceSettings?.customizedCleaning !== false || geniusActive
              ? 'coordinatedSettingsUnavailable'
              : null);
  const actions = (
    <div className="action-group">
      {coordinationNotice && (
        <p className="info-copy" role="status">
          {t(coordinationNotice)}
        </p>
      )}
      <button
        className="primary-button"
        disabled={linked ? (jobAction ? jobDisabled : disabled) || !canStart || yielding : !available}
        onClick={linked ? (jobAction ? () => void controlJob(jobAction) : startNew) : openConnection}
      >
        {!linked ? <LogIn size={19} /> : phase === 'cleaning' ? <Pause size={19} /> : <Play size={19} />}
        {t(linked ? startLabel : connectionAction)}
      </button>
      <div className="secondary-row">
        <button
          className="secondary-button"
          disabled={disabled || (!canCancel && !['idle', 'error'].includes(phase))}
          onClick={() => requestChange({ kind: 'dock' })}
        >
          <House size={17} />
          {t('dock')}
        </button>
        {cancelButton}
      </div>
    </div>
  );

  const mapOnScreen = page === 'control' && !shortcut && !demo && Boolean(map || driveGeometry.map);
  useEffect(() => {
    const syncVisibility = () => setMapVisible(mapOnScreen && document.visibilityState === 'visible');
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => document.removeEventListener('visibilitychange', syncVisibility);
  }, [mapOnScreen, setMapVisible]);

  const drivePositionTime = driveLive?.robot ? snapshot.freshness?.progressAt : undefined;
  const drivePositionFormat = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Asia/Jerusalem',
  });
  const drivePositionFresh =
    drivePositionTime != null && clock - drivePositionTime <= 10_000 && connection === 'online';
  const driveControl = !demo && !readOnlyAccount && deviceId && csrf && (
    <ManualDrive
      key={view}
      device={deviceId}
      csrf={csrf}
      path={scopedPath('/drive')}
      online={connection === 'online' && !streamLost && !exclusionBusy}
      lang={lang}
      t={t}
      host={driveHost}
      stationHost={stationHost}
      targetMap={driveTarget}
      steeringBlocked={snapshot.coordinationArmed === true}
      canNavigate={!disabled && inactive && (snapshot.battery ?? 0) >= 20 && !mapIsStale}
      canStopNavigation={canStop}
      navigate={target => command({ kind: 'goTo', ...target })}
      stopNavigation={() => command({ kind: 'stop' })}
      canDock={!disabled && !active && phase === 'idle'}
      returningToDock={phase === 'returning'}
      atDock={phase === 'docked'}
      dock={() => command({ kind: 'dock' })}
      map={({ headerAction, targetSelection }) => (
        <>
          <MapView
            headerAction={headerAction}
            driveTarget={targetSelection}
            map={driveGeometry.map}
            live={driveLive}
            liveDock={
              driveGeometry.current && dockReading?.id === driveMapId && dockReading.revision === driveRevision
                ? dockReading
                : undefined
            }
            deviceId={deviceId}
            demo={false}
            scope="all"
            rooms={[]}
            toggleRoom={() => {}}
            maps={[]}
            mapId={driveMapId}
            setMapId={() => {}}
            t={t}
            readOnly
            drivePreview
            canEdit={false}
            canSave={false}
            saveEdit={async () => undefined}
            mapState={driveGeometry.error ? 'failed' : driveMapId && !driveGeometry.current ? 'loading' : undefined}
            retryMap={driveGeometry.retry}
          />
          <div className="drive-position" data-fresh={drivePositionFresh}>
            <i aria-hidden="true" />
            {drivePositionTime != null
              ? (lang === 'he' ? 'מיקום אחרון שהתקבל' : 'Last reported position') +
                ' · ' +
                drivePositionFormat.format(drivePositionTime)
              : driveLive?.robot
                ? lang === 'he'
                  ? 'מיקום שדווח ללא זמן עדכון'
                  : 'Reported position · update time unknown'
                : lang === 'he'
                  ? 'טרם התקבל מיקום עדכני של השואב'
                  : 'No reported robot position yet'}
            {!drivePositionFresh && drivePositionTime != null && (
              <span>{lang === 'he' ? ' · ייתכן שהמיקום השתנה' : ' · Position may have changed'}</span>
            )}
            {driveGeometry.map && !selectedMaps.navigation && (
              <span role="status">
                <bdi>{driveGeometry.map.name}</bdi> · {t('driveMapUnconfirmed')}
              </span>
            )}
            {driveGeometry.map && selectedMaps.navigation && !selectedMaps.active && (
              <span role="status">
                <bdi>{driveGeometry.map.name}</bdi> · {t('driveSingleMap')}
              </span>
            )}
            {driveGeometry.map && !driveGeometry.current && <span role="status">{t('mapStale')}</span>}
            {driveGeometry.map && driveGeometry.error && (
              <button type="button" className="text-button" onClick={driveGeometry.retry}>
                {t('retry')}
              </button>
            )}
          </div>
        </>
      )}
    />
  );

  const themeLabel =
    lang === 'he'
      ? theme === 'dark'
        ? 'מעבר למצב בהיר'
        : 'מעבר למצב כהה'
      : theme === 'dark'
        ? 'Switch to light mode'
        : 'Switch to dark mode';
  const themeButton = (
    <button
      type="button"
      className="icon-button dreame-theme-toggle"
      aria-label={themeLabel}
      title={themeLabel}
      onClick={() => {
        const presentation = window.homeHubPresentation;
        if (presentation) presentation.set(presentation.resolvedTheme === 'dark' ? 'light' : 'dark');
      }}
    >
      {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );
  const brand = (
    <>
      <a className="home-link" href={mount ? '/' : '/home'} aria-label={t('home')} title={t('home')}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" />
          <path d="M9 21v-8h6v8" />
        </svg>
      </a>
      <a
        className="brand"
        href="#"
        onClick={event => {
          event.preventDefault();
          setPage('control');
        }}
      >
        <strong dir="ltr">
          Dreame<span> Control</span>
        </strong>
      </a>
    </>
  );

  if (shortcut) {
    if (demo || deviceId !== shortcut)
      return <ShortcutCard name="Dreame" state={engineVersion ? 'השואב אינו מחובר כשואב הפעיל' : 'טוען…'} />;
    return (
      <ShortcutCard
        name={name}
        className="dreame-shortcut-card"
        state={t(connection)}
        notice={notice && t(notice)}
        icon={<RobotMark />}
      >
        <div className="shortcut-vacuum-status">
          <Metric
            label={t('battery')}
            value={snapshot.battery == null ? undefined : `${snapshot.battery}%`}
            icon={<BatteryCharging size={19} />}
          />
          <div className="shortcut-vacuum-scope">{scopeStatus}</div>
        </div>
        <div className="shortcut-vacuum-actions">
          <button
            className="primary-button"
            disabled={jobAction ? jobDisabled : disabled || !inactive || !canStart}
            onClick={jobAction ? () => void controlJob(jobAction) : startNew}
          >
            {jobAction === 'pause' ? <Pause size={17} /> : <Play size={17} />} {t(jobAction ?? 'start')}
          </button>
          <button
            className="secondary-button"
            disabled={disabled || !inactive || phase === 'docked'}
            onClick={() => void command({ kind: 'dock' })}
          >
            <House size={17} />
            {t('dock')}
          </button>
          {(mapHold ? heldNativeStop && canCancel : exclusionBusy || canCancel) && phase !== 'stationBusy' && (
            <button
              className="secondary-button cancel-work"
              disabled={stopPending}
              onClick={() => void command({ kind: 'stop' })}
            >
              <Square size={16} />
              {t(mapHold ? 'stopNativeCleaning' : 'cancelWork')}
            </button>
          )}
        </div>
      </ShortcutCard>
    );
  }
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <header className="sidebar-brand">{brand}</header>
        <div className="sidebar-content">
          <div className="nav-label">{t('sectionMain')}</div>
          <nav aria-label={t('workspace')}>
            {nav.map(([key, Icon]) => (
              <button
                key={key}
                className={page === key ? 'nav-active' : ''}
                aria-current={page === key ? 'page' : undefined}
                aria-label={t(key)}
                onClick={() => setPage(key)}
              >
                <Icon size={19} />
                <span>{t(key)}</span>
              </button>
            ))}
          </nav>
        </div>
        <div className="sidebar-bottom">
          <button className="device-shortcut" onClick={() => setPage('settings')}>
            <RobotMark />
            <span>
              <strong dir="auto">{name}</strong>
              <small>
                <i />
                {t(connection)}
              </small>
            </span>
          </button>
          <div className="sidebar-preferences">
            <button className="side-language" onClick={() => setLang(lang === 'he' ? 'en' : 'he')}>
              <Globe2 size={16} />
              {lang === 'he' ? t('english') : t('hebrew')}
            </button>
            {themeButton}
          </div>
        </div>
      </aside>

      <main>
        <header className="mobile-brand">
          {brand}
          {themeButton}
        </header>
        <div className="content" data-page={page} ref={workspaceRef}>
          {readOnlyAccount && (
            <div className="map-warning" data-note="true" role="status">
              {t('viewOnlyAccount')}
            </div>
          )}
          {localExecution && (
            <div className="map-warning" data-note="true" role="status">
              {t('localExecutionEnabled')}
            </div>
          )}
          {snapshot.exclusionBusy && !mapHold && (
            <div className="map-warning" data-note="true" role="status">
              {t('planCommandLock')}
            </div>
          )}
          {sharedRun && mapHold && (page !== 'control' || !deviceId || !calibrationFloor || !csrf) && (
            <div className="map-warning" data-note="true">
              <p role="status">
                {t(
                  !coordinationFresh
                    ? 'coordinatedStatusStale'
                    : snapshot.shortcutReview
                      ? 'shortcutReview'
                      : mapHold === 'held'
                        ? heldNative
                          ? 'mapHoldNative'
                          : 'mapHoldHeld'
                        : mapHold === 'removing'
                          ? 'mapHoldRemoving'
                          : mapHold === 'review'
                            ? 'mapHoldReview'
                            : 'mapHoldApplying',
                )}
              </p>
              {mapHold !== 'removing' && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={stopPending || !canStop}
                  onClick={() =>
                    void command({
                      kind: sharedRun.nativeHoldControl ? 'removeMapHold' : 'coordinatedStop',
                      run: sharedRun.id,
                    })
                  }
                >
                  {t('planManualRemove')}
                </button>
              )}
              {snapshot.shortcutReview && heldNativeStop && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={stopPending}
                  onClick={() => verifyShortcutStop(sharedRun.id)}
                >
                  {t('verifyShortcutStop')}
                </button>
              )}
            </div>
          )}
          {!sharedRun && snapshot.coordinationArmed && !coordinationFresh && (
            <div className="map-warning" data-note="true">
              <span role="status">{t('coordinationUnknown')}</span>
              <button type="button" className="text-button" onClick={refreshSession}>
                {t('retry')}
              </button>
            </div>
          )}
          {sharedRun && !mapHold && (
            <div className="map-warning" data-note="true" role="status">
              {t(
                !coordinationFresh
                  ? 'coordinatedStatusStale'
                  : sharedRun.state === 'cancel_review'
                    ? sharedRun.stopVerified
                      ? 'coordinatedStopVerified'
                      : sharedRun.stopUnconfirmed
                        ? 'coordinatedStopUnconfirmed'
                        : 'coordinatedStopping'
                    : sharedRun.stationPending
                      ? 'coordinatedStationPending'
                      : sharedRun.startUnconfirmed
                        ? 'coordinatedStartUnconfirmed'
                        : sharedRun.state === 'review'
                          ? 'coordinatedReview'
                          : phase === 'paused' || (sharedRun.state === 'ready' && sharedRun.controlPaused)
                            ? 'coordinatedPaused'
                            : sharedRun.state === 'ready'
                              ? 'coordinatedQueued'
                              : 'coordinatedExecuting',
              )}{' '}
              · {sharedRun.stage + 1}/{sharedRun.total}
              {coordinationFresh && controlPending && (
                <div>
                  {t(
                    intent.status === 'unknown'
                      ? 'coordinatedControlUnconfirmed'
                      : intent.action === 'pause'
                        ? 'coordinatedPausePending'
                        : 'coordinatedResumePending',
                  )}
                </div>
              )}
              {sharedRunNotice && <div>{t(sharedRunNotice)}</div>}
            </div>
          )}
          {page === 'control' ? (
            <div
              className={`dashboard ${collapsed ? 'collapsed' : ''}`}
              style={controlsWidth ? ({ '--controls-width': `${controlsWidth}px` } as CSSProperties) : undefined}
            >
              <MapView
                map={map}
                live={live}
                liveDock={liveDock}
                liveProgressStale={liveProgressStale}
                savedCatalogue={onActiveMap && snapshot.activeMapSource === 'savedCatalogue'}
                hideSavedRobot={!demo && (snapshot.activeMapSource === 'savedCatalogue' || !onActiveMap)}
                progress={
                  !demo &&
                  (cleaningView(snapshot, coordinationFresh) ? (
                    <CleaningProgress snapshot={snapshot} coordinatedFresh={coordinationFresh} t={t} />
                  ) : (
                    <DryingProgress snapshot={snapshot} t={t} />
                  ))
                }
                dockedOnMap={
                  onActiveMap &&
                  mapCurrent &&
                  !mapIsStale &&
                  snapshot.connection === 'online' &&
                  phase === 'docked' &&
                  snapshot.charging === true
                }
                deviceId={snapshot.device?.id ?? 'none'}
                demo={demo}
                scope={displayedScope ?? 'all'}
                rooms={displayedRooms}
                scopeLocked={scopeLocked}
                activeZones={displayedZones}
                cleaningJob={snapshot.cleaningJob ?? (phase === 'cleaning' || phase === 'paused')}
                zones={scopeLocked ? [] : zones}
                toggleRoom={toggleRoom}
                addZone={addZone}
                updateZone={updateZone}
                removeZone={removeZone}
                clearZones={clearZones}
                maps={snapshot.maps}
                mapId={mapId}
                setMapId={setFloor}
                t={t}
                connection={connection}
                updated={mapTime ? timeFormat.format(mapTime) : undefined}
                csrf={csrf}
                mapState={
                  !demo && mapId
                    ? mapResource.error
                      ? 'failed'
                      : !mapCurrent
                        ? 'loading'
                        : mapIsStale
                          ? 'stale'
                          : undefined
                    : undefined
                }
                retryMap={csrf && !readOnlyAccount ? () => void refreshRobotMap() : mapResource.retry}
                warning={
                  !demo && (
                    <>
                      <FaultAlerts
                        key={deviceId}
                        faults={faults}
                        attention={snapshot.attention}
                        lang={lang}
                        t={t}
                        acknowledge={deviceId && csrf && !readOnlyAccount ? acknowledgeNotice : undefined}
                      />
                      {!available && !faults.length && !snapshot.attention?.length && (
                        <div className="map-warning" role="status">
                          {t('unavailable')}
                        </div>
                      )}
                      {pausedWithoutReason && (
                        <div className="map-warning" data-note="true" role="status">
                          {t('pausedWithoutReason')}
                        </div>
                      )}
                    </>
                  )
                }
                headerAction={
                  <div className="map-header-controls">
                    {!demo && !readOnlyAccount && deviceId && csrf && (
                      <div className="drive-station-host" ref={setStationHost} />
                    )}
                    {statusControl}
                  </div>
                }
                driveAction={
                  !demo && !readOnlyAccount && deviceId && csrf && <div className="drive-host" ref={setDriveHost} />
                }
                metrics={
                  <div className="metrics" role="group" aria-label={t('metrics')}>
                    <Metric
                      label={t('battery')}
                      value={snapshot.battery == null ? undefined : `${snapshot.battery}%`}
                      icon={<BatteryCharging size={17} />}
                    />
                    <Metric label={t('area')} value={snapshot.area} unit={t('sqm')} icon={<ScanLine size={16} />} />
                    <Metric label={t('time')} value={snapshot.minutes} unit={t('mins')} icon={<Clock3 size={16} />} />
                  </div>
                }
                connect={
                  (!realState.device || demo || needsLogin) && (
                    <button className="secondary-button connect-button" onClick={openConnection}>
                      <LogIn size={15} />
                      {t(connectionAction)}
                    </button>
                  )
                }
                canEdit={
                  !!map &&
                  mapCurrent &&
                  onActiveMap &&
                  canControl &&
                  !exclusionBusy &&
                  !mapHold &&
                  !mapIsStale &&
                  !scopeLocked
                }
                canSave={mapCurrent && inactive && !settingsDisabled && !mapIsStale}
                saveEdit={saveMapEdit}
              />
              {!collapsed && <DashboardResize width={controlsWidth} change={setControlsWidth} t={t} />}
              {collapsed ? (
                <div className="panel compact-controls">
                  <button
                    className="icon-button"
                    onClick={() => setCollapsed(false)}
                    aria-label={t('expand')}
                    title={t('expand')}
                  >
                    <Settings2 size={20} />
                  </button>
                  {coordinatedCommand && !jobAction && !independent && (
                    <p className="info-copy">{t('coordinatedStart')}</p>
                  )}
                  {independent && !jobAction && !directPassCommand && !coordinatedCommand && (
                    <p className="info-copy">{t('independentExpand')}</p>
                  )}
                  {dashboardExtras}
                  {actions}
                </div>
              ) : (
                <section className="panel controls" aria-label={t('controls')}>
                  <div className="control-body">
                    <div className="control-group">
                      <div className="scope-header">
                        <h2>{t('scope')}</h2>
                        <div className="scope-status">
                          <button
                            className="icon-button collapse-button"
                            title={t('collapse')}
                            aria-label={t('collapse')}
                            onClick={() => setCollapsed(true)}
                          >
                            <PanelLeftClose size={17} />
                          </button>
                        </div>
                      </div>
                      <div className="segments scope-options" data-observing={scopeLocked || undefined}>
                        {scopeItems.map(([value, Icon]) => (
                          <button
                            type="button"
                            key={value}
                            aria-pressed={displayedScope === value}
                            aria-haspopup={
                              scopeNeedsStop && value !== displayedScope && canSelectScope(value) ? 'dialog' : undefined
                            }
                            disabled={!canSelectScope(value)}
                            onClick={() => requestScopeChange(value)}
                          >
                            <Icon size={15} aria-hidden="true" />
                            {t(value)}
                          </button>
                        ))}
                      </div>
                    </div>
                    {scopeLocked && (
                      <p className="info-copy" role="status">
                        {t(!reportedScope ? 'jobScopeUnknown' : 'jobScopeReported')}
                      </p>
                    )}
                    {scopeNeedsStop && scopeChangeAvailable && (
                      <p className="info-copy scope-change-hint">{t('scopeChangeHint')}</p>
                    )}
                    {scopeLocked && (reportedScope === 'rooms' || reportedScope === 'zone') && (
                      <p className="info-copy">
                        {reportedScope === 'rooms' && displayedRooms.length
                          ? `${displayedRooms.length} ${t('selected')} · `
                          : ''}
                        {reportedScope === 'zone' && displayedZones.length
                          ? `${displayedZones.length} ${t('zone')} · `
                          : ''}
                        {!(reportedScope === 'rooms' ? displayedRooms.length : displayedZones.length) &&
                          `${t('jobTargetsUnknown')} · `}
                        {t('jobPassesUnknown')}
                      </p>
                    )}
                    {scopeLocked && snapshot.deviceSettings?.customizedCleaning && (
                      <p className="info-copy">{t('jobCustomizedSettings')}</p>
                    )}
                    {!scopeLocked && scope !== 'all' && !demo && (!onActiveMap || !mapCurrent || mapIsStale) && (
                      <p className="info-copy" role="status">
                        {t(onActiveMap ? 'mapNeedsRefresh' : 'mapWarning')}
                      </p>
                    )}
                    {!demo && deviceId && csrf && !readOnlyAccount && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={refreshingMap}
                        onClick={() => void refreshRobotMap()}
                      >
                        {t(refreshingMap ? 'mapLoading' : 'refreshRobotMap')}
                      </button>
                    )}
                    {!scopeLocked && scope === 'rooms' && onActiveMap && map && mapCurrent && deviceId && (
                      <div className="room-tools">
                        {!demo && (
                          <RoomProfiles
                            key={deviceId + ':' + map.id + ':' + revision}
                            map={map}
                            device={deviceId}
                            disabled={disabled || !inactive || Boolean(mapHold)}
                            selected={rooms}
                            save={saveMapEdit}
                            t={t}
                          />
                        )}
                        <RoomShortcuts
                          key={`${deviceId}:${mapId}`}
                          device={deviceId}
                          csrf={csrf}
                          map={map}
                          rooms={rooms}
                          passes={passes}
                          demo={demo}
                          disabled={independent || mapIsStale || readOnlyAccount}
                          load={(selected, count) => {
                            setRooms(selected);
                            setPasses(count);
                          }}
                          t={t}
                        />
                      </div>
                    )}
                    {!demo && deviceId && (!calibrationFloor || !csrf) && (
                      <section className="control-group plan-card zone-card" aria-label={t('zoneTitle')}>
                        <div className="zone-row">
                          <button type="button" className="secondary-button zone-toggle" disabled>
                            <ShieldCheck size={17} aria-hidden="true" />
                            <span>{t('planManualApply')}</span>
                          </button>
                        </div>
                        <p className="info-copy">{t('planActiveMap')}</p>
                      </section>
                    )}
                    {!demo && deviceId && calibrationFloor && csrf && (
                      <PlanCalibration
                        key={`exclusion:${view}:${calibrationFloor}`}
                        device={deviceId}
                        floor={calibrationFloor}
                        map={map?.id === calibrationFloor ? map : undefined}
                        csrf={csrf}
                        t={t}
                        open={showPlanCalibration}
                        setOpen={setShowPlanCalibration}
                        snapshot={snapshot}
                        mapReady={onActiveMap && mapId === calibrationFloor && mapCurrent && !mapIsStale}
                        readOnly={readOnlyAccount}
                        canStart={inactive && !disabled && !mapHold}
                        canStop={canStop && !stopping}
                        canHold={coordinationFresh && snapshot.mapHoldReady === true}
                        canYield={canYield && !mapHold && !yielding}
                        verifyShortcutStop={heldNativeStop ? verifyShortcutStop : undefined}
                        canChooseArea={
                          independent &&
                          !mapHold &&
                          inactive &&
                          (localExecution || (armed && coordinationFresh && snapshot.regularAreaReady === true))
                        }
                        selectedArea={selectedArea}
                        chooseArea={area => setAreaChoice(area ? { view, floor: mapId, area } : undefined)}
                        run={command}
                        cancel={() => command({ kind: 'stop' })}
                      />
                    )}
                    {!demo && deviceId && (
                      <NativeShortcuts
                        key={`native:${view}`}
                        device={deviceId}
                        csrf={readOnlyAccount ? undefined : csrf}
                        map={mapCurrent ? map : undefined}
                        mapReady={onActiveMap && mapCurrent && !mapIsStale}
                        canStart={inactive && !disabled && !mapHold}
                        canStartHeld={inactive && !disabled && heldNative}
                        canYield={canYield && !yielding}
                        snapshot={snapshot}
                        coordinationFresh={coordinationFresh}
                        canStop={canStop && !stopping && (!mapHold || heldNativeStop)}
                        run={(data, held) => command(data, false, held)}
                        t={t}
                      />
                    )}
                    <div className="control-group">
                      <h3>{t('mode')}</h3>
                      {cleaningDefaults.current?.value && (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={
                            active ||
                            pending ||
                            cleaningLevelsDisabled ||
                            Boolean(
                              cleaningDefaults.current.value.mode &&
                              !snapshot.modes.includes(cleaningDefaults.current.value.mode),
                            )
                          }
                          onClick={() => void applyCleaningDefaults()}
                        >
                          {t('cleaningDefaultsApply')}
                        </button>
                      )}
                      <div className="segments mode-segments">
                        {snapshot.modes.length ? (
                          snapshot.modes.map(value => {
                            const Icon = modeIcons[value];
                            return (
                              <button
                                key={value}
                                disabled={cleaningLevelsDisabled}
                                aria-pressed={!geniusActive && snapshot.mode === value}
                                onClick={() => {
                                  if (geniusActive || snapshot.mode !== value) requestChange({ kind: 'mode', value });
                                }}
                              >
                                <Icon size={15} aria-hidden="true" />
                                {t(value)}
                              </button>
                            );
                          })
                        ) : (
                          <span className="info-copy">{t('unknown')}</span>
                        )}
                      </div>
                      {!scopeLocked && geniusActive && scope !== 'all' && (
                        <p className="info-copy" role="status">
                          {t('geniusWholeHome')}
                        </p>
                      )}
                      {!scopeLocked && (separatePassesAvailable || (scope !== 'all' && onActiveMap)) && (
                        <div className="independent-panel">
                          {scope !== 'all' && onActiveMap && (
                            <div className="pass-toolbar">
                              <p className="info-copy room-pass-hint">
                                {t(
                                  independent
                                    ? 'passesUsingSeparate'
                                    : scope === 'rooms'
                                      ? passes
                                        ? 'passesOverrideHint'
                                        : 'roomDefaultHint'
                                      : 'passes',
                                )}
                              </p>
                              <button
                                type="button"
                                className="secondary-button passes-button"
                                aria-label={`${t('passes')} · ${passes ? '×' + passes : t('roomDefault')}`}
                                title={t(passes ? 'passesOverrideHint' : 'roomDefaultHint')}
                                disabled={independent || cleaningLevelsDisabled}
                                onClick={() =>
                                  setPasses(current => (scope === 'rooms' ? (current + 1) % 4 : (current % 3) + 1))
                                }
                              >
                                {passes ? (
                                  <Repeat2 size={16} aria-hidden="true" />
                                ) : (
                                  <LayoutGrid size={16} aria-hidden="true" />
                                )}
                                {passes > 0 && (
                                  <b aria-hidden="true" dir="ltr">
                                    ×{passes}
                                  </b>
                                )}
                              </button>
                            </div>
                          )}
                          {separatePassesAvailable && (
                            <button
                              type="button"
                              className="secondary-button independent-toggle"
                              aria-expanded={independent}
                              disabled={cleaningLevelsDisabled || (!inactive && !canYield)}
                              onClick={toggleSeparatePasses}
                            >
                              <Repeat2 size={16} aria-hidden="true" />
                              {t(independent ? 'independentExit' : 'independentTitle')}
                            </button>
                          )}
                          {independent && (
                            <IndependentPasses
                              sweep={sweepPasses}
                              mop={mopPasses}
                              setSweep={setSweepPasses}
                              setMop={setMopPasses}
                              editable={(inactive || canYield) && !disabled}
                              status={independentStatus}
                              t={t}
                            />
                          )}
                        </div>
                      )}
                    </div>
                    {(displayedScope === 'all' || (scopeLocked && geniusActive)) && genius && (
                      <>
                        <div className="control-group genius-controls">
                          <h3>{t('cleanGenius')}</h3>
                          <div className="segments" role="group" aria-label={t('cleanGenius')}>
                            {geniusOptions.map(([value, label, Icon]) => {
                              const pressed = genius.level === value;
                              return (
                                <button
                                  type="button"
                                  key={value}
                                  disabled={settingsDisabled || !inactive}
                                  aria-pressed={pressed}
                                  onClick={() => {
                                    if (!pressed) void command({ kind: 'cleanGenius', value });
                                  }}
                                >
                                  <Icon size={15} aria-hidden="true" />
                                  {t(label)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        {geniusActive && genius.mode && (
                          <label className="setting-line">
                            <span>{t('geniusSequence')}</span>
                            <span className="small-select">
                              <select
                                value={genius.mode}
                                disabled={settingsDisabled || !inactive}
                                onChange={event =>
                                  void command({
                                    kind: 'cleanGeniusMode',
                                    value: event.target.value as 'both' | 'sweepThenMop',
                                  })
                                }
                              >
                                <option value="both">{t('both')}</option>
                                <option value="sweepThenMop">{t('sweepThenMop')}</option>
                              </select>
                            </span>
                          </label>
                        )}
                      </>
                    )}
                    {geniusActive ? (
                      <p className="info-copy" role="status">
                        {t('geniusManualLevels')}
                      </p>
                    ) : (
                      <>
                        <CleaningLevels
                          key={deviceId}
                          snapshot={snapshot}
                          disabled={cleaningLevelsDisabled}
                          change={requestChange}
                          t={t}
                        />
                        <div className="route-group">
                          <h3>{t(snapshot.mode === 'sweep' ? 'sweepRoute' : 'route')}</h3>
                          <p>{t(snapshot.mode === 'sweep' ? 'sweepRouteNote' : 'routeNote')}</p>
                          {snapshot.routes.length ? (
                            <div
                              className="route-choices"
                              role="group"
                              aria-label={t(snapshot.mode === 'sweep' ? 'sweepRoute' : 'route')}
                            >
                              {snapshot.routes.map(value => (
                                <button
                                  type="button"
                                  key={value}
                                  disabled={cleaningLevelsDisabled}
                                  aria-pressed={snapshot.route === value}
                                  onClick={() => {
                                    if (snapshot.route !== value) requestChange({ kind: 'route', value });
                                  }}
                                >
                                  <RouteIcon value={value} />
                                  {t(value)}
                                </button>
                              ))}
                            </div>
                          ) : (
                            <p className="info-copy">
                              {t(snapshot.mode === 'sweep' ? 'sweepRouteUnavailable' : 'routeUnavailable')}
                            </p>
                          )}
                        </div>
                      </>
                    )}
                    {dashboardExtras}
                  </div>
                  {actions}
                </section>
              )}
            </div>
          ) : (
            <>
              <header className="page-title">
                <h1 data-page-entry key={page}>
                  {t(page)}
                </h1>
                {page !== 'station' && canStop && cancelButton}
              </header>
              {page === 'station' && (
                <div className="secondary-content station-layout">
                  <div className="station-controls-column">
                    <section className="panel detail">
                      <h2>{t('station')}</h2>
                      {snapshot.stationStatus === 'stationDrying' ? (
                        <DryingProgress snapshot={snapshot} t={t} />
                      ) : (
                        snapshot.stationStatus && <p dir="auto">{t(snapshot.stationStatus as TextKey)}</p>
                      )}
                      {Boolean(snapshot.supplies?.length) && (
                        <dl>
                          {snapshot.supplies?.map(item => (
                            <div className="supply-line" key={item.name}>
                              <dt>{t(item.name as TextKey)}</dt>
                              <dd>{t(item.state as TextKey)}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {Boolean(stationActions.length || cancelButton) && (
                        <div className="station-actions">
                          {stationActions}
                          {cancelButton}
                        </div>
                      )}
                      {!stationActions.length && !cancelButton && <p>{t('noStation')}</p>}
                      {snapshot.autoEmptyFrequency != null && (
                        <label className="setting-line station-frequency">
                          <span>{t('emptyFrequency')}</span>
                          <span className="small-select">
                            <select
                              value={snapshot.autoEmptyFrequency}
                              disabled={settingsDisabled || !inactive}
                              onChange={event =>
                                void command({
                                  kind: 'setting',
                                  setting: { kind: 'autoEmptyFrequency', value: Number(event.target.value) },
                                })
                              }
                            >
                              {snapshot.autoEmptyFrequency === 0 && (
                                <option value="0" disabled>
                                  —
                                </option>
                              )}
                              {Array.from({ length: 10 }, (_, index) => (
                                <option key={index + 1}>{index + 1}</option>
                              ))}
                            </select>
                            <ChevronDown size={14} />
                          </span>
                        </label>
                      )}
                      {snapshot.autoEmptyFrequency != null && snapshot.freshness?.stationSettingsStale && (
                        <p className="info-copy" role="status">
                          {t('stationSettingAged')}
                        </p>
                      )}
                    </section>
                    <StationMaintenanceControls
                      key={`station-maintenance:${view}`}
                      actions={snapshot.stationMaintenance}
                      status={snapshot.stationStatus}
                      disabled={disabled || Boolean(mapHold) || !inactive}
                      t={t}
                      start={kind => command({ kind })}
                    />
                  </div>
                  <Maintenance
                    key={snapshot.device?.id ?? 'none'}
                    parts={snapshot.consumables}
                    disabled={settingsDisabled}
                    idle={inactive}
                    reset={id => command({ kind: 'resetConsumable', id })}
                    t={t}
                  />
                </div>
              )}
              {page === 'history' && (
                <LazySection key={`history:${snapshot.device?.id ?? 'none'}`} t={t}>
                  <CleaningHistory
                    records={recorded}
                    demo={demo}
                    waiting={!recorded && Boolean(snapshot.device)}
                    dateFormat={dateFormat}
                    failed={!demo && history?.deviceId === deviceId && history?.failed === true}
                    retry={() => retryHistory(value => value + 1)}
                    load={demo ? loadDemoHistoryMap : loadHistoryMap}
                    t={t}
                  />
                </LazySection>
              )}
              {page === 'schedules' && (
                <LazySection key={`schedules:${view}`} t={t}>
                  <Schedules
                    snapshot={snapshot}
                    demo={demo}
                    t={t}
                    load={loadSchedules}
                    mapRepository={mapRepository}
                    openJournal={openJournal}
                    save={(change, revision) => command({ kind: 'schedule', revision, change })}
                  />
                </LazySection>
              )}
              {page === 'photos' && (
                <LazySection key={`photos:${view}`} t={t}>
                  <ObstaclePhotos
                    online={demo || liveData}
                    scopedPath={scopedPath}
                    load={demo ? noDemoPhotos : loadPhotos}
                    t={t}
                  />
                </LazySection>
              )}
              {page === 'settings' && (
                <div className="settings-page">
                  <div className="voice-settings-column">
                    {!demo && available && engineVersion && engineVersion !== releaseManifest.version && (
                      <section className="panel detail" role="alert" aria-label={t('engineVersionMismatchTitle')}>
                        <h2>{t('engineVersionMismatchTitle')}</h2>
                        <p className="info-copy">{t('engineVersionMismatchHint')}</p>
                        <dl>
                          <dt>{t('engineVersion')}</dt>
                          <dd dir="ltr">{engineVersion}</dd>
                          <dt>{t('webVersion')}</dt>
                          <dd dir="ltr">{releaseManifest.version}</dd>
                        </dl>
                      </section>
                    )}
                    {/* Sibling panels need distinct identities, even for the same robot.
                Reuse the runtime view so a new session cannot inherit an old draft. */}
                    <LazySection key={`robot-settings:${view}`} t={t}>
                      <RobotSettings
                        settings={snapshot.deviceSettings}
                        disabled={settingsDisabled}
                        idle={inactive}
                        savedMapReady={
                          snapshot.navigationMap != null &&
                          snapshot.maps.some(floor => floor.id === snapshot.navigationMap)
                        }
                        t={t}
                        save={setting => command({ kind: 'setting', setting })}
                      />
                    </LazySection>
                    <StationMaintenanceControls
                      key={`settings-maintenance:${view}`}
                      actions={snapshot.stationMaintenance}
                      status={snapshot.stationStatus}
                      disabled={disabled || Boolean(mapHold) || !inactive}
                      t={t}
                      start={kind => command({ kind })}
                    />
                    {!demo && snapshot.deviceSettings?.volume != null && (
                      <section className="panel detail">
                        <h2>{t('locateRobot')}</h2>
                        <p className="info-copy">{t('locateRobotHint')}</p>
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={settingsDisabled || !inactive}
                          onClick={() => void command({ kind: 'locate' })}
                        >
                          {t('locateRobot')}
                        </button>
                      </section>
                    )}
                    {!demo && snapshot.device && csrf && (
                      <LazySection key={`voice-settings:${view}`} t={t}>
                        <VoiceSettings
                          device={snapshot.device.id}
                          model={snapshot.device.model}
                          csrf={csrf}
                          disabled={settingsDisabled}
                          docked={inactive && phase === 'docked'}
                          hebrew={lang === 'he'}
                        />
                      </LazySection>
                    )}
                  </div>
                  <div className="secondary-content">
                    <section className="panel detail">
                      <h2>{t('deviceSettings')}</h2>
                      {!demo && <HomeShortcutSettings devices={snapshot.device ? [snapshot.device] : []} />}
                      {!demo && !readOnlyAccount && deviceId && csrf && (
                        <div className="drive-host">
                          <div className="drive-station-host" ref={setStationHost} />
                          <div className="drive-host" ref={setDriveHost} />
                        </div>
                      )}
                      {devices.length > 1 && (
                        <label className="device-picker">
                          <span>{t('switchRobot')}</span>
                          <select
                            value={demo ? '' : (realState.device?.id ?? '')}
                            disabled={readOnlyAccount || authBusy || !available || !csrf}
                            onChange={event => void chooseDevice(event.target.value, true)}
                          >
                            {(demo || !realState.device) && (
                              <option value="" disabled>
                                {t('selectDevice')}
                              </option>
                            )}
                            {devices.map(device => (
                              <option key={device.id} value={device.id} dir="auto">
                                {device.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {!demo && devices.length > 1 && defaultDevice && csrf && (
                        <DefaultRobot
                          devices={devices}
                          value={defaultDevice}
                          csrf={csrf}
                          disabled={readOnlyAccount || !available}
                          t={t}
                          onChange={setDefaultDevice}
                          onNotice={setNotice}
                        />
                      )}
                      {!demo && deviceId && (
                        <CleaningDefaults
                          key={deviceId}
                          model={cleaningDefaults}
                          supported={snapshot.modes}
                          disabled={readOnlyAccount || !available || !csrf}
                          t={t}
                        />
                      )}
                      <dl>
                        <dt>{t('model')}</dt>
                        <dd dir="auto">{snapshot.device?.model || '—'}</dd>
                        <dt>{t('version')}</dt>
                        <dd dir="auto">{snapshot.device?.firmware || '—'}</dd>
                        {engineVersion && (
                          <>
                            <dt>{t('engineVersion')}</dt>
                            <dd dir="ltr">{engineVersion}</dd>
                          </>
                        )}
                        <dt>{t('webVersion')}</dt>
                        <dd dir="ltr">{releaseManifest.version}</dd>
                        {!demo && supervised != null && (
                          <>
                            <dt>{t('supervisor')}</dt>
                            <dd>{t(supervised ? 'supervisorActive' : 'supervisorInactive')}</dd>
                          </>
                        )}
                        {!demo && snapshot.freshness && (
                          <>
                            <dt>{t('robotLastData')}</dt>
                            <dd>{snapshot.freshness.robotAt ? dateFormat.format(snapshot.freshness.robotAt) : '—'}</dd>
                            <dt>{t('geometryLastData')}</dt>
                            <dd>
                              {snapshot.freshness.geometryAt ? dateFormat.format(snapshot.freshness.geometryAt) : '—'}
                            </dd>
                            <dt>HTTP</dt>
                            <dd dir="auto">{snapshot.freshness.http}</dd>
                            <dt>MQTT</dt>
                            <dd dir="auto">{snapshot.freshness.mqtt}</dd>
                          </>
                        )}
                      </dl>
                      <div className="station-actions">
                        {(!realState.device || needsLogin) && (
                          <button className="secondary-button" onClick={openConnection}>
                            {t(needsLogin ? 'reauthRequired' : 'connect')}
                          </button>
                        )}
                        {(realState.device || devices.length > 0) && (
                          <button className="secondary-button" onClick={() => void disconnect()}>
                            {t('logout')}
                          </button>
                        )}
                        <button className="secondary-button" onClick={() => changeMode(!demo)}>
                          {t(demo ? 'liveMode' : 'demoEnter')}
                        </button>
                        {!demo && available && (
                          <a
                            className="secondary-button"
                            href={prefix + scopedPath('/diagnostics')}
                            download="dreame-diagnostics.json"
                          >
                            {t('diagnostics')}
                          </a>
                        )}
                        {!demo && deviceId && liveData && (
                          <LazySection key={`camera-diagnostics:${view}`} t={t}>
                            <CameraDiagnostics path={scopedPath('/diagnostics/camera')} t={t} />
                          </LazySection>
                        )}
                        {!demo && snapshot.device && (
                          <LazySection key={`hardware:${view}:${snapshot.device.firmware}`} t={t}>
                            <HardwareValidation
                              device={snapshot.device}
                              path={scopedPath('/diagnostics/hardware')}
                              enabled={!disabled}
                              t={t}
                            />
                          </LazySection>
                        )}
                      </div>
                    </section>
                    {!demo && deviceId && available && csrf && (
                      <CommandJournal
                        key={view}
                        address={snapshot}
                        scopedPath={scopedPath}
                        busy={pending || stopping}
                        readOnly={readOnlyAccount}
                        csrf={csrf}
                        dateFormat={dateFormat}
                        t={t}
                      />
                    )}
                    <section className="panel detail">
                      <h2>{t('language')}</h2>
                      <div className="segments">
                        <button aria-pressed={lang === 'he'} onClick={() => setLang('he')}>
                          {t('hebrew')}
                        </button>
                        <button aria-pressed={lang === 'en'} onClick={() => setLang('en')}>
                          {t('english')}
                        </button>
                      </div>
                    </section>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        {confirmation && (
          <WorkConfirmation
            title={t(
              confirmation.kind === 'scope'
                ? 'changeScopeTitle'
                : confirmation.kind === 'drying'
                  ? 'stopDryingTitle'
                  : confirmation.interrupt
                    ? 'replaceWorkTitle'
                    : 'cancelWorkTitle',
            )}
            description={t(
              confirmation.kind === 'scope'
                ? 'changeScopeHelp'
                : confirmation.kind === 'drying'
                  ? 'stopDryingStartHelp'
                  : confirmation.interrupt
                    ? 'replaceWorkHelp'
                    : 'cancelWorkHelp',
            )}
            target={confirmation.kind === 'scope' ? t(confirmation.value) : undefined}
            targetLabel={t('newScope')}
            keepLabel={t(confirmation.kind === 'drying' ? 'keepDrying' : 'keepWork')}
            keepHint={t('keepWorkHint')}
            closeLabel={t('close')}
            confirmLabel={t(
              confirmation.kind === 'scope'
                ? 'confirmScopeChange'
                : confirmation.kind === 'drying'
                  ? 'stopDryingStart'
                  : confirmation.interrupt
                    ? 'confirmReplace'
                    : 'cancelWork',
            )}
            disabled={
              confirmation.kind === 'scope'
                ? !scopeConfirmationAllowed
                : confirmation.kind === 'drying'
                  ? !dryingConfirmationAllowed
                  : confirmation.interrupt
                    ? disabled
                    : stopPending
            }
            close={() => setConfirmation(undefined)}
            confirm={() => void confirmWork()}
          />
        )}
        <NoticeStack className="dreame-notices">
          <FloatingNotice
            message={notice && !sharedRunNotice ? t(notice) : undefined}
            kind={(notice && routineNotices[notice]) || 'warning'}
            ackLabel={t('acknowledgeNotice')}
            closeLabel={t('close')}
            action={
              !demo &&
              notice &&
              [
                'accepted',
                'submitted',
                'unknownReceipt',
                'stopUnconfirmed',
                'partial',
                'settingsChanged',
                'scheduleBlocked',
              ].includes(notice)
                ? { label: t('commandJournal'), run: openJournal }
                : undefined
            }
            onDismiss={() => setNotice(undefined)}
          />
        </NoticeStack>
      </main>

      {driveControl}
      {dialog && (
        <Modal
          title={t(devices.length && !needsLogin ? 'selectDevice' : 'signInTitle')}
          closeLabel={t('close')}
          close={() => {
            if (!authBusy) setDialog(false);
          }}
        >
          {!devices.length || needsLogin ? (
            <form onSubmit={event => void login(event)}>
              <p>{t('signInInfo')}</p>
              {vaultMessage && (
                <p className="dialog-error" role="alert">
                  {t(vaultMessage)}
                </p>
              )}
              <label>
                {t('email')}
                <input type="email" name="email" dir="ltr" required autoComplete="username" maxLength={254} />
              </label>
              <label>
                {t('password')}
                <input
                  type="password"
                  name="password"
                  dir="ltr"
                  required
                  autoComplete="current-password"
                  maxLength={256}
                />
              </label>
              <label>
                {t('region')}
                <select name="region">
                  <option value="">{t('auto')}</option>
                  {accountRegions.map(([code, label]) => (
                    <option value={code} key={code}>
                      {t(label)}
                    </option>
                  ))}
                </select>
              </label>
              {dialogError && (
                <p className="dialog-error" role="alert">
                  {t(dialogError)}
                </p>
              )}
              <button className="primary-button" disabled={authBusy}>
                {t(authBusy ? 'connecting' : 'signIn')}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={authBusy}
                onClick={() => {
                  changeMode(true);
                  setDialog(false);
                }}
              >
                {t('demoEnter')}
              </button>
            </form>
          ) : (
            <div className="choose-devices">
              {devices.map(device => (
                <button
                  className="secondary-button"
                  key={device.id}
                  disabled={authBusy}
                  onClick={() => void chooseDevice(device.id)}
                >
                  <RobotMark />
                  <span>
                    <b dir="auto">{device.name}</b>
                    <small dir="ltr">
                      {device.model} · {device.firmware || '—'}
                    </small>
                  </span>
                  <span>{t('choose')}</span>
                </button>
              ))}
              {dialogError && (
                <p className="dialog-error" role="alert">
                  {t(dialogError)}
                </p>
              )}
              <button className="text-button" disabled={authBusy} onClick={() => void disconnect()}>
                {t('logout')}
              </button>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  unit,
  icon,
}: {
  label: string;
  value?: string | number;
  unit?: string;
  icon: ReactNode;
}) {
  return (
    <div className="metric">
      <span className="metric-icon">{icon}</span>
      <div>
        <span>{label}</span>
        <div className="metric-value">
          <b dir="ltr">{value ?? '—'}</b>
          {unit && value != null && <small>{unit}</small>}
        </div>
      </div>
    </div>
  );
}
