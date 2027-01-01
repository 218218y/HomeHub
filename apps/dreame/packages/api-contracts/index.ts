export type Point = [number, number];
export type Bounds = [number, number, number, number];
// Application limit, not a claim about every firmware's maximum.
export const maxCleaningZones = 4;
export type Pose = { x: number; y: number; angle: number };
export type MapPreference = { zoom: number; offset: Point; rotation: number; changedAt?: number };
export type CameraDiagnostic = {
  model: string;
  firmware: string;
  provider: 'alibaba' | 'agora' | 'tencent' | null;
  candidateProvider?: 'alibaba';
  providerSource: 'robot' | 'cloudCache' | null;
  providerReadCode: number | null;
  providerInitialized: boolean | null;
  cameraStatusReadable: boolean;
  cameraStatusCode?: number | null;
  vendorValueShape?: string;
  cacheValueShape?: string;
  robotProbe?: 'replied' | 'unavailable' | 'timeout';
  cacheProbe?: 'replied' | 'unavailable' | 'timeout';
  knownModelFlags?: boolean;
};
export type Room = {
  id: number;
  name: string;
  type?: number;
  nameIndex?: number;
  center: Point;
  /** Place in the cleaning order that the robot keeps. Absent when it chooses the order by itself. */
  order?: number;
  neighbours?: number[];
};
export type RoomProfileValues = { suction: number; water: number; passes: number; route?: number };
export type RoomProfile = RoomProfileValues & { roomId: number; routes: number[] };
export type RoomProfilesReport = {
  profileRevision?: string;
  waterMin?: number;
  waterMax?: number;
  profiles: RoomProfile[];
};
export type GeniusLevel = 'off' | 'routine' | 'deep';
export type GeniusMode = 'both' | 'sweepThenMop';
export type PassTarget = { scope: 'all' } | { scope: 'rooms'; rooms: number[] } | { scope: 'zone'; zones: Bounds[] };
export type PassPreset = {
  format: 1;
  id: string;
  name: string;
  mode: GeniusMode;
  sweepPasses: 1 | 2 | 3;
  mopPasses: 1 | 2 | 3;
  mapRevision: string;
  target: PassTarget;
};
export type MapData = {
  id: string;
  name: string;
  revision?: string;
  overlayRevision?: string;
  rotation: number;
  bounds: Bounds;
  rooms: Room[];
  contentBounds?: Bounds;
  gridSize?: number;
  shapes: { id: number; d: string }[];
  savedCarpet?: Bounds[];
  /** Centre coordinates and full diameters in map units. */
  carpetEllipses?: Bounds[];
  ignoredCarpet?: Bounds[];
  carpet: Bounds[];
  noGo: Bounds[];
  noMop?: Bounds[];
  walls: [number, number, number, number][];
  thresholds?: [number, number, number, number][];
  impassableThresholds?: [number, number, number, number][];
  ramps?: { bounds: Bounds; angle: number }[];
  layerRevision?: string;
  furnitureRevision?: string;
  furnitureItems?: FurnitureItem[];
  dock?: Pose;
  savedRobot?: Pose;
};
export type Coverage = { sweep: string; mop: string };
export type CleaningTotals = { minutes?: number; jobs?: number; area?: number };
export type NativeShortcut = { id: number; name: string; activity: 'idle' | 'running' | 'unknown' };
export type NativeShortcutList = {
  status: 'online' | 'unsupported';
  shortcuts: NativeShortcut[];
  startBlocked?: boolean;
  writeSupported?: boolean;
  deleteSupported?: boolean;
  trialEnabled?: boolean;
  writePending?: boolean;
  catalogueRevision?: string;
};
// HomeHub's own name for a robot shortcut; the robot keeps its name.
export type ShortcutMark = { mode: Mode; passes: number };
/** A private nickname, icons, or both. `alias` is empty when only icons were chosen. */
export type ShortcutAlias = { id: number; name: string; alias: string; marks?: ShortcutMark[] };
export type NativeShortcutTask = {
  roomId: number;
  mode: Mode;
  passes: number;
  suction: 'quiet' | 'standard' | 'strong' | 'turbo';
  wetness: number | null;
  route: 'standard' | 'intensive' | 'slow' | 'quick' | null;
};
export type NativeShortcutStage = { source?: number; rooms: NativeShortcutTask[] };
export type NativeShortcutEdit =
  | {
      operation: 'create';
      name: string;
      catalogueRevision: string;
      mapId: string;
      mapRevision: string;
      stages: NativeShortcutStage[];
    }
  | {
      operation: 'content';
      id: number;
      revision: string;
      mapId: string;
      mapRevision: string;
      stages: NativeShortcutStage[];
    }
  | { operation: 'rename'; id: number; revision: string; mapId: string; mapRevision: string; name: string }
  | { operation: 'delete'; id: number; revision: string; mapId: string; mapRevision: string }
  | { operation: 'reconcile' };
export type NativeShortcutWriteResult = { status: 'verified' | 'pending'; id: number; deleted?: boolean };
export type NativeShortcutDetail = {
  shortcut: NativeShortcut;
  mapId: string | null;
  revision: string;
  tasks: NativeShortcutTask[][] | null;
  startSupported?: boolean;
  trialStart?: boolean;
};
export type LivingKitchenCalibration = {
  revision: string;
  roomIds: number[];
  tableExclusion: Bounds;
  marginMm: number;
  mopPasses: 1 | 2;
};
export type ExclusionMode = 'sweep' | 'mop';
export type VacuumRoute = 'standard' | 'quick';
export type ExclusionSettings = {
  suction?: Level;
  route?: Route;
  sweepRoute?: VacuumRoute;
  water?: Water;
  wetness?: number;
};
export type SavedLivingKitchen = {
  format: 1 | 2;
  id: string;
  name: string;
  mode: ExclusionMode;
  sweepPasses?: 1 | 2;
  settings?: ExclusionSettings;
  baseSignature?: string;
  strategy: 'zones' | 'rooms' | null;
  calibration: LivingKitchenCalibration;
};
export type LivingKitchenStage = { path: string; minimumZones: number; zones: Bounds[] | null; allRooms?: boolean };
export type LivingKitchenPreview = {
  exclusion: Bounds;
  sweep: LivingKitchenStage;
  mop: LivingKitchenStage;
  zoneLimit: number;
  nativeRooms: boolean;
};
export type MapLive = {
  id: string;
  robot?: Pose;
  path?: string;
  coverage?: Coverage;
  activeRooms: number[];
  activeZones?: Bounds[];
  /** Type of the newest stroke the robot drew. */
  activity?: FloorActivity | null;
};
export type LiveDock = { id: string; revision: string; pose: Pose | null; observedAt: number };
export type AttentionNotice =
  | { id: string; since: number; kind: 'fault'; fault: FaultAlert }
  | { id: string; since: number; kind: 'dockingInterrupted' };
export type Phase = 'idle' | 'docked' | 'cleaning' | 'paused' | 'returning' | 'error' | 'stationBusy' | 'unknown';
export type CleaningScope = 'all' | 'rooms' | 'zone';
export type Mode = 'sweep' | 'mop' | 'both' | 'sweepThenMop';
export type FloorActivity = Exclude<Mode, 'sweepThenMop'>;
export const specialPrograms = ['shortcut', 'schedule', 'cleanGenius', 'customized'] as const;
/** The robot's own running program. `stage` counts from 1 and stays null while it is unknown.
    `stageDone`: that stage ended and the robot has not started the next one yet. */
export type CleaningTask = {
  program: Mode | (typeof specialPrograms)[number] | null;
  activity: FloorActivity | null;
  stage: number | null;
  stages: number | null;
  stageDone: boolean;
  /** What every stage of a shortcut does; null when its rooms differ. */
  stageActivities?: (FloorActivity | null)[];
};
export type Route = 'quick' | 'standard' | 'intensive' | 'slow';
export type Level = 'quiet' | 'standard' | 'strong' | 'turbo' | 'max';
export type Water = 'low' | 'medium' | 'high';
export type StationAction = 'wash' | 'dry' | 'empty' | 'stopWash' | 'stopDry';
export type StationMaintenanceAction = 'drainRobotWater' | 'cleanStation';
export type StationMaintenance = { kind: StationMaintenanceAction; available: boolean };
/** The engine can take photos with the robot's own camera (`camera`) and show its live video (`video`). */
export type Device = { id: string; name: string; model: string; firmware: string; camera?: boolean; video?: boolean };
export type FaultAlert = { code: number; meaning: number };
export type ScheduleRoomSettings = { room: number; passes: number; suction: number; mode: number; wetness: number };
export type Schedule = {
  id: number;
  time: string;
  days: boolean[];
  weekly: boolean;
  enabled: boolean;
  rooms: number[] | null;
  timingEditable?: boolean;
  roomTasks?: ScheduleRoomSettings[];
};
export type ScheduleList = {
  supported: boolean;
  blocked?: boolean;
  revision?: string;
  roomCreationSettings?: boolean;
  items: Schedule[];
};
export type ScheduleDraft = {
  floor: string;
  mapRevision: string;
  rooms: number[];
  time: string;
  days: boolean[];
  weekly: boolean;
  passes: number;
  suction: number;
  mode: number;
  wetness: number;
  roomTasks?: ScheduleRoomSettings[];
};
export type ScheduleChange =
  | { kind: 'add'; draft: ScheduleDraft }
  | { kind: 'toggle'; id: number; enabled: boolean }
  | { kind: 'editTiming'; id: number; time: string; days: boolean[] }
  | { kind: 'editRooms'; id: number; tasks: ScheduleRoomSettings[] }
  | { kind: 'delete'; id: number };
export type ObstaclePhoto = { id: string; pet: boolean };
export type CameraAccess = {
  state: 'open' | 'codeNeeded' | 'codeRefused' | 'locked' | 'noCode' | 'full' | 'keyNeeded' | 'keyRefused' | 'keySaved';
  session?: string;
  triesLeft?: number;
};
export type CameraTalk = { state: 'open' | 'ended' };
/** `takenAt` is zero when the cloud does not tell the time. */
export type CameraPhoto = { id: string; takenAt: number };
export type CameraAlbum = { photos: CameraPhoto[]; storage: { used: number; total: number } | null };
export type DeviceSwitch =
  | 'childLock'
  | 'carpetBoost'
  | 'resumeCleaning'
  | 'customizedCleaning'
  | 'selfClean'
  | 'autoDry'
  | 'mopExtend'
  | 'sideReach'
  | 'collisionAvoidance'
  | 'floorDirection'
  | 'intensiveCarpet'
  | 'gapCleaning'
  | 'mopUnderFurniture'
  | 'smartDrying'
  | 'fillLight'
  | 'petFocusedCleaning'
  | 'smartMopWashing'
  | 'silentDrying'
  | 'cleanCarpetsFirst'
  | 'sideBrushCarpetRotate'
  | 'autoMountMop'
  | 'autoAddDetergent'
  | 'moppingWithDetergent'
  | 'hotWashing'
  | 'stainAvoidance'
  | 'ultraCleanMode'
  | 'dndDisableResumeCleaning'
  | 'dndDisableAutoEmpty'
  | 'dndReduceVolume';
/** The settings that the robot takes only while it is free. All others change during a job too. */
export const idleOnlySettings: ReadonlySet<string> = new Set([
  'customizedCleaning',
  'mopExtendFrequency',
  'mopPadSwing',
  'mopPressure',
  'mopTemperature',
  'autoRecleaning',
  'autoRewashing',
]);
export const carpetStrategies = ['avoid', 'adaptive', 'removeMop'] as const;
export type CarpetStrategy = (typeof carpetStrategies)[number];
export const carpetSensitivityLevels = ['low', 'medium', 'high'] as const;
export type CarpetSensitivityLevel = (typeof carpetSensitivityLevels)[number];
export const mopExtendFrequencies = ['standard', 'intelligent', 'high'] as const;
export type MopExtendFrequency = (typeof mopExtendFrequencies)[number];
export const mopPadSwingModes = ['off', 'auto', 'daily', 'weekly'] as const;
export type MopPadSwingMode = (typeof mopPadSwingModes)[number];
export const secondCleaningModes = ['off', 'deepMode', 'allModes'] as const;
export type SecondCleaningMode = (typeof secondCleaningModes)[number];
export const waterTemperatures = ['normal', 'mild', 'warm', 'hot'] as const;
export type WaterTemperature = (typeof waterTemperatures)[number];
export const mopWashLevels = ['waterSaving', 'daily', 'deep'] as const;
export type MopWashLevel = (typeof mopWashLevels)[number];
export const autoEmptyModes = ['off', 'standard', 'high', 'low'] as const;
export type AutoEmptyMode = (typeof autoEmptyModes)[number];
export type ChargingWindow = { enabled: boolean; start: string; end: string };
export type DndSchedule = ChargingWindow & { source: 'legacy' | 'task' };
export type DndTask = ChargingWindow & { id: number; weekdays: number };
export type DndTaskList = { revision: string; tasks: DndTask[]; managementSupported?: boolean };
export type DndTaskEdit = { id: number; revision: string; window: ChargingWindow };
export type DndTaskAdd = { revision: string; window: ChargingWindow };
export type DndTaskDelete = { id: number; revision: string };
export const isClockTime = (value: string): boolean => /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
export type WashFrequency =
  { method: 'area' | 'time'; interval: number } | { method: 'room' | 'smart'; interval: null };
export const mopPressures = ['light', 'normal'] as const;
export type MopPressure = (typeof mopPressures)[number];
export const mopTemperatures = ['normal', 'warm'] as const;
export type MopTemperature = (typeof mopTemperatures)[number];
export const batteryChargeLimits = [80, 90, 100] as const;
/** Why there are no quiet hours to show: never reported, reported too long ago, or not readable. */
export const dndUnavailable = ['notReported', 'stale', 'unreadable'] as const;
export type DeviceSettings = {
  dndUnavailable?: (typeof dndUnavailable)[number] | null;
  mopPressure?: MopPressure | null;
  mopTemperature?: MopTemperature | null;
  batteryChargeLimit?: number | null;
  dryingTime?: number | null;
  storedDryingTime?: number;
  storedMopWashLevel?: MopWashLevel;
  autoEmptyMode?: AutoEmptyMode | null;
  washFrequency?: WashFrequency | null;
  dndTaskList?: DndTaskList | null;
  dndTaskEmptyRevision?: string | null;
  dndSchedule?: DndSchedule | null;
  offPeakCharging?: ChargingWindow | null;
  mopPadSwing?: MopPadSwingMode | null;
  waterTemperature?: WaterTemperature | null;
  mopWashLevel?: MopWashLevel | null;
  carpetStrategy?: CarpetStrategy | null;
  carpetSensitivity?: CarpetSensitivityLevel | null;
  autoRecleaning?: SecondCleaningMode | null;
  autoRewashing?: SecondCleaningMode | null;
  volume?: number | null;
  mopExtendFrequency?: MopExtendFrequency | null;
} & Partial<Record<DeviceSwitch, boolean | null>>;
// A separate empty-list revision keeps older v1 clients compatible with the
// original nonempty dndTaskList contract. Never infer support from absence.
export function observedDndTaskList(settings?: DeviceSettings): DndTaskList | undefined {
  if (settings?.dndTaskList) return settings.dndTaskList;
  if (settings?.dndTaskEmptyRevision)
    return { revision: settings.dndTaskEmptyRevision, tasks: [], managementSupported: true };
  return undefined;
}
// Policy switches are shared by all enabled windows, not just the daily view.
export function dndPolicyAvailable(settings?: DeviceSettings): boolean {
  const list = observedDndTaskList(settings);
  const valid = (window: ChargingWindow) =>
    window.enabled && isClockTime(window.start) && isClockTime(window.end) && window.start !== window.end;
  if (list) return list.tasks.some(valid) && list.tasks.every(task => !task.enabled || valid(task));
  return settings?.dndSchedule != null && valid(settings.dndSchedule);
}
export type DeviceSetting =
  | { kind: 'dndTaskAdd'; value: DndTaskAdd }
  | { kind: 'dndTaskDelete'; value: DndTaskDelete }
  | { kind: 'dndTaskEdit'; value: DndTaskEdit }
  | { kind: 'dndTaskWindow'; value: ChargingWindow }
  | { kind: 'dndEnabled'; value: boolean }
  | { kind: 'dndStart' | 'dndEnd'; value: string }
  | { kind: 'offPeakCharging'; value: ChargingWindow }
  | { kind: 'mopPadSwing'; value: MopPadSwingMode }
  | { kind: 'waterTemperature'; value: WaterTemperature }
  | { kind: 'mopWashLevel'; value: MopWashLevel }
  | { kind: 'autoEmptyMode'; value: AutoEmptyMode }
  | { kind: 'mopPressure'; value: MopPressure }
  | { kind: 'mopTemperature'; value: MopTemperature }
  | { kind: 'volume' | 'autoEmptyFrequency' | 'dryingTime' | 'batteryChargeLimit'; value: number }
  | { kind: DeviceSwitch; value: boolean }
  | { kind: 'carpetStrategy'; value: CarpetStrategy }
  | { kind: 'carpetSensitivity'; value: CarpetSensitivityLevel }
  | { kind: 'mopExtendFrequency'; value: MopExtendFrequency }
  | { kind: 'autoRecleaning' | 'autoRewashing'; value: SecondCleaningMode };
export type Consumable = {
  id: number;
  name: string;
  percent?: number | null;
  hours?: number | null;
  canReset: boolean;
};
export type RestrictionKind = 'noGo' | 'noMop' | 'wall';
export type FurnitureItem = { kind: number; center: Point; width: number; height: number; angle: number };
export type FurnitureChange =
  | { action: 'add'; item: FurnitureItem }
  | { action: 'update'; index: number; item: FurnitureItem }
  | { action: 'remove'; index: number };
export type FloorLayer = 'savedCarpet' | 'ignoredCarpet' | 'thresholds' | 'impassableThresholds' | 'ramps';
export type MapEdit =
  | {
      kind: 'floorLayer';
      layerRevision: string;
      change:
        | { action: 'add'; layer: FloorLayer; points: Bounds; angle?: number }
        | { action: 'remove'; layer: FloorLayer; index: number };
    }
  | { kind: 'furniture'; furnitureRevision: string; change: FurnitureChange }
  | { kind: 'renameRoom'; roomId: number; name: string }
  | { kind: 'noGo' | 'noMop'; bounds: Bounds }
  | { kind: 'wall'; points: Bounds }
  | { kind: 'removeRestriction'; restriction: RestrictionKind; index: number }
  | { kind: 'roomProfile'; roomId: number; profileRevision: string; values: RoomProfileValues }
  | { kind: 'mergeRooms'; roomId: number; otherRoomId: number }
  | { kind: 'splitRoom'; roomId: number; points: Bounds };
export const vaultIssues = ['unreadable', 'invalid', 'undecryptable', 'cleanupPending'] as const;
export type VaultIssue = (typeof vaultIssues)[number];

export type Snapshot = {
  vaultIssue?: VaultIssue;
  connection: 'signedOut' | 'selectDevice' | 'connecting' | 'online' | 'stale' | 'reconnecting' | 'reauthRequired';
  recovery?: { reason: 'network' | 'cloud'; nextAttemptAt: number };
  freshness?: {
    http: string;
    mqtt: string;
    httpAt?: number;
    mqttAt?: number;
    robotAt?: number;
    geometryAt?: number;
    progressAt?: number | null;
    capabilities?: boolean;
    identified?: string[];
    discovery?: 'saved' | 'current' | 'partial';
    robot?: string;
    httpData?: string;
    mqttData?: string;
    geometry?: string;
    progress?: string;
    stationSettingsStale?: boolean;
  };
  device?: Device;
  devices?: Device[];
  runtimeGeneration?: string;
  phase: Phase;
  battery?: number;
  charging?: boolean;
  area?: number;
  minutes?: number;
  updatedAt?: number;
  warning?: number | null;
  faults?: FaultAlert[];
  /** Percent of the robot's current task: one stage of a program, not all of it. */
  cleaningProgress?: number | null;
  /** Percent of the floor of that task that the live map shows as cleaned, while the robot reports none. */
  cleaningEstimate?: number | null;
  cleaningTask?: CleaningTask | null;
  /** Stages this computer runs by itself; `stage` counts the completed ones. */
  localRun?: { stage: number; total: number; program: Mode | null } | null;
  attention?: AttentionNotice[];
  pauseReason?: 'docking' | null;
  mode?: Mode;
  modes: Mode[];
  suction?: Level;
  suctionLevels: Level[];
  maximumSuctionActive?: boolean | null;
  maximumSuctionAvailable?: boolean;
  cleanGenius?: { level: GeniusLevel; mode?: GeniusMode | null } | null;
  water?: Water | null;
  waterLevels?: Water[];
  wetness?: number | null;
  route?: Route;
  routes: Route[];
  vacuumRoutes?: VacuumRoute[];
  maps: { id: string; name: string; revision?: string; overlayRevision?: string }[];
  activeMap?: string | null;
  navigationMap?: string | null;
  live?: MapLive;
  activeMapSource?: 'liveFrame' | 'savedCatalogue' | null;
  liveDock?: LiveDock | null;
  station: StationAction[];
  stationAfterCancel?: StationAction[];
  exclusionBusy?: boolean;
  localMapHeld?: boolean;
  exclusionCanPause?: boolean;
  independentNativePassGuard?: boolean;
  coordinationArmed?: boolean;
  localExecution?: boolean;
  localNativeActive?: boolean;
  coordinatedPlansAvailable?: boolean;
  coordinatedPlansReady?: boolean;
  mapHoldReady?: boolean;
  regularAreaReady?: boolean;
  mapHoldRelease?: boolean;
  shortcutProtocol?: number;
  shortcutReview?: boolean;
  coordinationUpdatedAt?: number;
  coordinationUnknown?: boolean;
  sharedRun?: {
    id: string;
    state: 'ready' | 'dispatching' | 'review' | 'cancel_review';
    stage: number;
    total: number;
    /** Cleaning mode of the whole plan; the robot's mode follows the current stage. */
    program?: Mode;
    controlPaused: boolean;
    stopVerified?: boolean;
    stopUnconfirmed?: boolean;
    startUnconfirmed?: boolean;
    stationPending?: boolean;
    durableControl?: boolean;
    mapHold?: 'applying' | 'held' | 'review' | 'removing';
    nativeHoldControl?: boolean;
    mapHeld?: boolean;
    /** The temporary zone was added for one shortcut run and ends with it. */
    forShortcut?: boolean;
    controlIntent?: {
      revision: number;
      action: 'pause' | 'resume';
      status: 'pending' | 'applying' | 'verified' | 'unknown' | 'cancelled';
    };
  } | null;
  workActive?: boolean;
  canCancel?: boolean;
  cleaningJob?: boolean;
  /** What can be done next with the present job, on the floor and at the station. `null`: there is nothing to pause. */
  jobControl?: 'pause' | 'resume' | null;
  cleaningScope?: CleaningScope | null;
  stationMaintenance?: StationMaintenance[];
  stationStatus?: string;
  dryingProgress?: number | null;
  /** By the robot's percentage, or by the time that passed since the drying began when it sent none. */
  dryingEstimate?: { percent: number; minutesLeft: number } | null;
  supplies?: { name: string; state: string }[];
  deviceSettings?: DeviceSettings;
  consumables: Consumable[];
  autoEmptyFrequency?: number | null;
};
export type Command =
  | {
      kind:
        'start' | 'pause' | 'resume' | 'stop' | 'dock' | 'wash' | 'dry' | 'empty' | 'stopWash' | 'stopDry' | 'locate';
    }
  | { kind: StationMaintenanceAction }
  | {
      kind: 'coordinatedClean';
      floor: string;
      plan: Pick<PassPreset, 'target' | 'mapRevision' | 'sweepPasses' | 'mopPasses'> & {
        mode: Mode;
        area?: SavedLivingKitchen;
      };
    }
  | {
      kind: 'coordinatedShortcut';
      floor: string;
      revision: string;
      shortcut: SavedLivingKitchen;
      overrides: ExclusionSettings & { passes?: 1 | 2; sweepPasses?: 1 | 2 };
      mapOnly?: true;
      releaseAfterCleaning?: true;
      native?: { request: string; shortcutId: number; revision: string; stages: number };
    }
  | { kind: 'coordinatedPause' | 'coordinatedResume' | 'coordinatedStop' | 'removeMapHold'; run: string }
  | {
      kind: 'startNativeShortcut';
      shortcutId: number;
      revision: string;
      mapId: string;
      mapRevision: string;
      holdRun?: string;
      stages?: number;
    }
  | {
      kind: 'rooms';
      mapId: string;
      revision: string;
      rooms: number[];
      passes?: number;
      expectedMode?: Extract<Mode, 'both' | 'sweepThenMop'>;
    }
  | { kind: 'exclusionClean'; mapId: string; calibration: LivingKitchenCalibration; mode: ExclusionMode }
  | { kind: 'goTo'; mapId: string; revision: string; point: Point }
  | ({
      kind: 'zone';
      mapId: string;
      revision: string;
      passes?: number;
      expectedMode?: Mode;
    } & ({ zones: Bounds[]; zone?: never } | { zone: Bounds; zones?: never }))
  | { kind: 'mode'; value: Mode; thoroughRoute?: true }
  | { kind: 'route'; value: Route }
  | { kind: 'suction'; value: Level | 'maximum' }
  | { kind: 'water'; value: Water }
  | { kind: 'wetness'; value: number }
  | { kind: 'cleanGenius'; value: GeniusLevel }
  | { kind: 'cleanGeniusMode'; value: GeniusMode }
  | { kind: 'setting'; setting: DeviceSetting }
  | { kind: 'resetConsumable'; id: number }
  | { kind: 'editMap'; mapId: string; revision: string; edit: MapEdit }
  | { kind: 'schedule'; revision: string; change: ScheduleChange };
export const receiptStatuses = [
  'accepted',
  'verified',
  'unknown',
  'submitted',
  'settingsChanged',
  'stopUnconfirmed',
  'runChanged',
  'partial',
  'roomOrderUnconfirmed',
] as const;
export type Receipt = { id: string; status: (typeof receiptStatuses)[number] };
export const receiptRecordStatuses = [...receiptStatuses, 'preparing', 'pending', 'notDispatched', 'rejected'] as const;
export type ReceiptRecord = {
  id: string;
  deviceId?: string;
  status: (typeof receiptRecordStatuses)[number];
  kind?: string | null;
  issuedAt?: number;
  reviewed?: boolean;
  scheduleBlocked?: boolean;
  nativeBlocked?: boolean;
  scheduleRevision?: string;
  observation?: 'matches' | 'differs' | 'unavailable';
};
export type History = { id: string; started?: number; minutes?: number; area?: number; outcome: string };
export type HistoryMap = { map: MapData; path: string; coverage?: Coverage };
export const emptySnapshot: Snapshot = {
  connection: 'signedOut',
  phase: 'unknown',
  modes: [],
  suctionLevels: [],
  routes: [],
  maps: [],
  station: [],
  consumables: [],
};
