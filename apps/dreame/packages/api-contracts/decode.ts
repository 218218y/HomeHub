// Runtime boundary for the v1 bridge JSON. Rust serializes absent Option fields
// as null; optional() normalizes those to undefined, nullable() preserves null.
// Decode only known fields so no unchecked value is published to application state.
import type {
  Bounds,
  CameraAccess,
  CameraAlbum,
  CameraDiagnostic,
  CameraPhoto,
  CameraTalk,
  CleaningTotals,
  Device,
  History,
  HistoryMap,
  LivingKitchenCalibration,
  LivingKitchenPreview,
  MapData,
  MapPreference,
  NativeShortcutDetail,
  NativeShortcutList,
  SavedLivingKitchen,
  PassPreset,
  PassTarget,
  Point,
  Receipt,
  ReceiptRecord,
  RoomProfilesReport,
  ScheduleList,
  ShortcutAlias,
  Snapshot,
  ObstaclePhoto,
} from './index.ts';
import {
  isClockTime,
  specialPrograms,
  dndUnavailable,
  mopPressures,
  mopTemperatures,
  batteryChargeLimits,
  waterTemperatures,
  mopWashLevels,
  autoEmptyModes,
  maxCleaningZones,
  carpetStrategies,
  carpetSensitivityLevels,
  mopExtendFrequencies,
  mopPadSwingModes,
  secondCleaningModes,
  receiptRecordStatuses,
  receiptStatuses,
  vaultIssues,
} from './index.ts';

export type Decoder<T> = (input: unknown) => T;
export class InvalidBridgePayload extends Error {
  constructor() {
    super('invalid bridge response');
    this.name = 'InvalidBridgePayload';
  }
}
function invalid(): never {
  throw new InvalidBridgePayload();
}
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function shape<S extends Record<string, Decoder<unknown>>>(fields: S): Decoder<{ [K in keyof S]: ReturnType<S[K]> }> {
  return input => {
    const source = record(input);
    const result: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(fields)) {
      const value = parse(Object.hasOwn(source, key) ? source[key] : undefined);
      if (value !== undefined) result[key] = value;
    }
    // Every declared field has been decoded by its corresponding parser.
    return result as { [K in keyof S]: ReturnType<S[K]> };
  };
}
const string: Decoder<string> = input => (typeof input === 'string' ? input : invalid());
const nonempty: Decoder<string> = input => {
  const value = string(input);
  return value.trim() ? value : invalid();
};
const number: Decoder<number> = input => (typeof input === 'number' && Number.isFinite(input) ? input : invalid());
const integer: Decoder<number> = input => {
  const value = number(input);
  return Number.isSafeInteger(value) ? value : invalid();
};
const boolean: Decoder<boolean> = input => (typeof input === 'boolean' ? input : invalid());
function optional<T>(parse: Decoder<T>): Decoder<T | undefined> {
  return input => (input == null ? undefined : parse(input));
}
function nullable<T>(parse: Decoder<T>): Decoder<T | null> {
  return input => (input === null ? null : parse(input));
}
function list<T>(parse: Decoder<T>): Decoder<T[]> {
  return input => (Array.isArray(input) ? Array.from(input, parse) : invalid());
}
function choice<const T extends readonly string[]>(...values: T): Decoder<T[number]> {
  return input => values.find(value => value === input) ?? invalid();
}
function checked<T>(parse: Decoder<T>, valid: (value: T) => boolean): Decoder<T> {
  return input => {
    const value = parse(input);
    return valid(value) ? value : invalid();
  };
}
function unique<T, K>(parse: Decoder<T[]>, key: (value: T) => K): Decoder<T[]> {
  return checked(parse, values => new Set(values.map(key)).size === values.length);
}
const point: Decoder<Point> = input => {
  if (!Array.isArray(input) || input.length !== 2) return invalid();
  return [number(input[0]), number(input[1])];
};
const tuple4: Decoder<Bounds> = input => {
  if (!Array.isArray(input) || input.length !== 4) return invalid();
  return [number(input[0]), number(input[1]), number(input[2]), number(input[3])];
};
const positiveInteger = checked(integer, n => n > 0);
const nativeShortcut = shape({
  id: checked(positiveInteger, id => id <= 0xffffffff),
  name: checked(nonempty, name => [...name].length <= 100),
  activity: choice('idle', 'running', 'unknown'),
});
export const decodeNativeShortcuts: Decoder<NativeShortcutList> = checked(
  shape({
    status: choice('online', 'unsupported'),
    shortcuts: checked(
      unique(list(nativeShortcut), item => item.id),
      entries => entries.length <= 128,
    ),
    startBlocked: optional(boolean),
    writeSupported: optional(boolean),
    deleteSupported: optional(boolean),
    trialEnabled: optional(boolean),
    writePending: optional(boolean),
    catalogueRevision: optional(checked(string, value => /^[a-f0-9]{64}$/.test(value))),
  }),
  catalogue => catalogue.status === 'online' || catalogue.shortcuts.length === 0,
);
const shortcutMark = shape({
  mode: choice('sweep', 'mop', 'both', 'sweepThenMop'),
  passes: checked(positiveInteger, n => n <= 3),
});
// An entry names the shortcut, marks it with icons, or both.
const shortcutAlias = checked(
  shape({
    id: positiveInteger,
    name: checked(string, value => value.length > 0 && [...value].length <= 200),
    alias: checked(string, value => [...value].length <= 40),
    marks: optional(unique(list(shortcutMark), mark => mark.mode)),
  }),
  entry => entry.alias.length > 0 || !!entry.marks?.length,
);
export const decodeShortcutAliases: Decoder<ShortcutAlias[]> = checked(
  unique(list(shortcutAlias), item => item.id),
  entries => entries.length <= 128,
);
export const decodeShortcutAliasReport = (input: unknown) =>
  Array.isArray(input)
    ? { aliases: decodeShortcutAliases(input), conflicts: [] as number[], pending: false, shared: false }
    : shape({ aliases: decodeShortcutAliases, conflicts: list(positiveInteger), pending: boolean, shared: boolean })(
        input,
      );
export const decodeNativeShortcutWrite = shape({
  status: choice('verified', 'pending'),
  deleted: optional(boolean),
  id: checked(positiveInteger, id => id <= 128),
});
const nativeTask = shape({
  roomId: checked(integer, id => id === -1 || (id >= 1 && id <= 63)),
  mode: choice('sweep', 'mop', 'both', 'sweepThenMop'),
  passes: checked(positiveInteger, n => n <= 3),
  suction: choice('quiet', 'standard', 'strong', 'turbo'),
  wetness: nullable(checked(positiveInteger, n => n <= 32)),
  route: nullable(choice('standard', 'intensive', 'slow', 'quick')),
});
export const decodeNativeShortcut: Decoder<NativeShortcutDetail> = checked(
  shape({
    shortcut: nativeShortcut,
    mapId: nullable(checked(string, value => /^[1-9]\d{0,18}$/.test(value))),
    revision: checked(string, value => /^[a-f0-9]{64}$/.test(value)),
    tasks: nullable(
      checked(
        list(
          checked(
            unique(list(nativeTask), task => task.roomId),
            rooms =>
              rooms.length > 0 && rooms.length <= 63 && (rooms.length === 1 || rooms.every(room => room.roomId !== -1)),
          ),
        ),
        stages => stages.length > 0 && stages.length <= 16,
      ),
    ),
    startSupported: optional(boolean),
    trialStart: optional(boolean),
  }),
  detail => detail.startSupported !== undefined || detail.trialStart !== undefined,
);
const calibratedRooms = checked(
  unique(list(positiveInteger), id => id),
  ids => ids.length > 0 && ids.length <= 63 && ids.every(id => id <= 63),
);
const passTarget: Decoder<PassTarget> = input => {
  const target = record(input);
  if (target.scope === 'all') return { scope: 'all' };
  if (target.scope === 'rooms') return { scope: 'rooms', rooms: calibratedRooms(target.rooms) };
  if (target.scope !== 'zone') return invalid();
  const zones = checked(
    unique(
      list(
        checked(
          tuple4,
          ([left, bottom, right, top]) =>
            left < right && bottom < top && [left, bottom, right, top].every(value => Math.abs(value) < 100_000),
        ),
      ),
      zone => JSON.stringify(zone),
    ),
    items => items.length > 0 && items.length <= maxCleaningZones,
  )(target.zones);
  return { scope: 'zone', zones };
};
const presetPasses: Decoder<1 | 2 | 3> = input => (input === 1 || input === 2 || input === 3 ? input : invalid());
const passPreset: Decoder<PassPreset> = shape({
  format: (input): 1 => (input === 1 ? input : invalid()),
  id: checked(string, id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)),
  name: checked(nonempty, name => name === name.trim() && [...name].length <= 40 && !/\p{Cc}/u.test(name)),
  mode: choice('both', 'sweepThenMop'),
  sweepPasses: presetPasses,
  mopPasses: presetPasses,
  mapRevision: checked(nonempty, revision => new TextEncoder().encode(revision).length <= 80),
  target: passTarget,
});
export const decodePassPresets = checked(
  unique(
    unique(list(passPreset), item => item.id),
    item => item.name,
  ),
  items => items.length <= 12,
);
const calibration: Decoder<LivingKitchenCalibration> = shape({
  revision: nonempty,
  roomIds: calibratedRooms,
  tableExclusion: tuple4,
  marginMm: checked(integer, n => n >= 0 && n <= 65535),
  mopPasses: input => (input === 1 || input === 2 ? input : invalid()),
});
const savedLivingKitchen: Decoder<SavedLivingKitchen> = checked(
  shape({
    format: (input): 1 | 2 => (input === 1 || input === 2 ? input : invalid()),
    id: nonempty,
    name: checked(nonempty, value => [...value].length <= 40),
    mode: choice('sweep', 'mop'),
    sweepPasses: optional(input => (input === 1 || input === 2 ? input : invalid())),
    settings: optional(
      checked(
        shape({
          suction: optional(choice('quiet', 'standard', 'strong', 'turbo', 'max')),
          route: optional(choice('quick', 'standard', 'intensive', 'slow')),
          sweepRoute: optional(choice('standard', 'quick')),
          water: optional(choice('low', 'medium', 'high')),
          wetness: optional(checked(integer, n => n >= 1 && n <= 32)),
        }),
        value => !(value.water && value.wetness !== undefined),
      ),
    ),
    baseSignature: optional(nonempty),
    strategy: nullable(choice('zones', 'rooms')),
    calibration,
  }),
  entry =>
    (entry.sweepPasses === undefined || entry.mode === 'mop') &&
    (entry.settings?.sweepRoute === undefined || entry.mode === 'sweep' || entry.sweepPasses !== undefined),
);
export const decodeSavedLivingKitchen = checked(
  unique(list(savedLivingKitchen), entry => entry.id),
  entries => entries.length <= 12,
);
const livingKitchenStage = shape({
  path: string,
  minimumZones: checked(integer, n => n >= 0),
  allRooms: optional(boolean),
  zones: nullable(
    checked(list(checked(tuple4, ([a, b, c, d]) => a < c && b < d)), values => values.length > 0 && values.length <= 4),
  ),
});
const livingKitchenPreview: Decoder<LivingKitchenPreview> = shape({
  exclusion: tuple4,
  sweep: livingKitchenStage,
  mop: livingKitchenStage,
  zoneLimit: positiveInteger,
  nativeRooms: boolean,
});
export const decodeLivingKitchenPreview = shape({
  preview: nullable(livingKitchenPreview),
  saved: decodeSavedLivingKitchen,
});
const rectangle = checked(
  tuple4,
  ([x0, y0, x1, y1]) => x0 < x1 && y0 < y1 && Number.isFinite(x1 - x0) && Number.isFinite(y1 - y0),
);
const pose = shape({ x: number, y: number, angle: number });
const coverage = shape({ sweep: string, mop: string });
const floor = shape({ id: nonempty, name: string, revision: optional(nonempty), overlayRevision: optional(nonempty) });
export const decodeDevice: Decoder<Device> = shape({
  id: nonempty,
  name: string,
  model: string,
  firmware: string,
  camera: optional(boolean),
  video: optional(boolean),
});
export const decodeDevices = unique(list(decodeDevice), device => device.id);
const room = shape({
  id: integer,
  name: string,
  type: optional(integer),
  nameIndex: optional(integer),
  center: point,
  order: optional(integer),
  neighbours: optional(list(integer)),
});
const mapFields = {
  id: nonempty,
  name: string,
  revision: optional(nonempty),
  overlayRevision: optional(nonempty),
  rotation: number,
  bounds: rectangle,
  rooms: unique(list(room), value => value.id),
  contentBounds: optional(tuple4),
  gridSize: optional(checked(number, n => n > 0)),
  shapes: list(shape({ id: integer, d: string })),
  carpet: list(tuple4),
  noGo: list(tuple4),
  noMop: optional(list(tuple4)),
  walls: list(tuple4),
  thresholds: optional(list(tuple4)),
  impassableThresholds: optional(list(tuple4)),
  ramps: optional(list(shape({ bounds: rectangle, angle: number }))),
  furnitureRevision: optional(nonempty),
  furnitureItems: optional(
    list(
      shape({
        kind: integer,
        center: point,
        width: checked(number, n => n > 0),
        height: checked(number, n => n > 0),
        angle: number,
      }),
    ),
  ),
  dock: optional(pose),
  savedRobot: optional(pose),
};
export const decodeMap: Decoder<MapData> = shape(mapFields);
const cleaningCounter = optional(checked(integer, value => value >= 0 && value <= 0xffffffff));
export const decodeCleaningTotals: Decoder<CleaningTotals> = shape({
  minutes: cleaningCounter,
  jobs: cleaningCounter,
  area: cleaningCounter,
});
export const decodeLiveMap = shape({ ...mapFields, deviceId: nonempty, revision: nonempty });
const floorActivity = choice('sweep', 'mop', 'both');
const live = shape({
  id: nonempty,
  robot: optional(pose),
  path: optional(string),
  coverage: optional(coverage),
  activeRooms: list(integer),
  activeZones: optional(list(rectangle)),
  activity: maybeNull(floorActivity),
});
const mode = choice('sweep', 'mop', 'both', 'sweepThenMop');
const suction = choice('quiet', 'standard', 'strong', 'turbo', 'max');
const water = choice('low', 'medium', 'high');
const route = choice('quick', 'standard', 'intensive', 'slow');
const station = choice('wash', 'dry', 'empty', 'stopWash', 'stopDry');
const phase = choice('idle', 'docked', 'cleaning', 'paused', 'returning', 'error', 'stationBusy', 'unknown');
const timestamp = checked(integer, n => n >= 0 && n <= 8_640_000_000_000_000);
const faultAlert = shape({ code: integer, meaning: integer });
const attentionNotice = (input: unknown) => {
  const base = shape({ id: nonempty, since: timestamp, kind: choice('fault', 'dockingInterrupted') })(input);
  return base.kind === 'fault'
    ? { ...base, kind: 'fault' as const, ...shape({ fault: faultAlert })(input) }
    : { ...base, kind: 'dockingInterrupted' as const };
};
const percent = checked(number, n => n >= 0 && n <= 100);
function maybeNull<T>(parse: Decoder<T>): Decoder<T | null | undefined> {
  return input => (input === undefined ? undefined : nullable(parse)(input));
}
const optionalNullNumber = maybeNull(number);
// Keep explicitly nullable fields as null, but normalize absent Option fields
// whose domain type is non-nullable. Non-null malformed values always fail.
const clockTime = checked(string, isClockTime);
const dndTask = shape({
  id: checked(positiveInteger, id => id <= 0xffffffff),
  enabled: boolean,
  start: clockTime,
  end: clockTime,
  weekdays: checked(integer, n => n >= 1 && n <= 127),
});
const dndRevision = checked(string, value =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value),
);
const dndTaskList = shape({
  revision: dndRevision,
  managementSupported: optional(boolean),
  tasks: checked(
    unique(list(dndTask), task => task.id),
    tasks => tasks.length > 0 && tasks.length <= 128,
  ),
});
const settings = shape({
  dndUnavailable: maybeNull(choice(...dndUnavailable)),
  dndTaskList: maybeNull(dndTaskList),
  dndTaskEmptyRevision: maybeNull(dndRevision),
  dndSchedule: maybeNull(
    shape({ source: choice('legacy', 'task'), enabled: boolean, start: clockTime, end: clockTime }),
  ),
  offPeakCharging: maybeNull(shape({ enabled: boolean, start: clockTime, end: clockTime })),
  volume: optionalNullNumber,
  childLock: maybeNull(boolean),
  carpetBoost: maybeNull(boolean),
  dndDisableResumeCleaning: maybeNull(boolean),
  dndDisableAutoEmpty: maybeNull(boolean),
  dndReduceVolume: maybeNull(boolean),
  resumeCleaning: maybeNull(boolean),
  customizedCleaning: maybeNull(boolean),
  selfClean: maybeNull(boolean),
  dryingTime: maybeNull(checked(integer, n => n >= 2 && n <= 4)),
  mopPressure: maybeNull(choice(...mopPressures)),
  mopTemperature: maybeNull(choice(...mopTemperatures)),
  batteryChargeLimit: maybeNull(checked(integer, n => batteryChargeLimits.some(limit => limit === n))),
  washFrequency: maybeNull(value => {
    const method = shape({ method: choice('area', 'time', 'room', 'smart') })(value).method;
    return method === 'area' || method === 'time'
      ? shape({ method: choice('area', 'time'), interval: checked(positiveInteger, n => n <= 255) })(value)
      : shape({ method: choice('room', 'smart'), interval: (input): null => (input === null ? null : invalid()) })(
          value,
        );
  }),
  autoDry: maybeNull(boolean),
  mopExtend: maybeNull(boolean),
  sideReach: maybeNull(boolean),
  collisionAvoidance: maybeNull(boolean),
  floorDirection: maybeNull(boolean),
  intensiveCarpet: maybeNull(boolean),
  gapCleaning: maybeNull(boolean),
  mopUnderFurniture: maybeNull(boolean),
  smartDrying: maybeNull(boolean),
  fillLight: maybeNull(boolean),
  petFocusedCleaning: maybeNull(boolean),
  smartMopWashing: maybeNull(boolean),
  silentDrying: maybeNull(boolean),
  cleanCarpetsFirst: maybeNull(boolean),
  sideBrushCarpetRotate: maybeNull(boolean),
  autoMountMop: maybeNull(boolean),
  autoAddDetergent: maybeNull(boolean),
  moppingWithDetergent: maybeNull(boolean),
  hotWashing: maybeNull(boolean),
  stainAvoidance: maybeNull(boolean),
  ultraCleanMode: maybeNull(boolean),
  waterTemperature: maybeNull(choice(...waterTemperatures)),
  mopWashLevel: maybeNull(choice(...mopWashLevels)),
  storedMopWashLevel: optional(choice(...mopWashLevels)),
  storedDryingTime: optional(checked(integer, value => value >= 2 && value <= 4)),
  autoEmptyMode: optional(nullable(choice(...autoEmptyModes))),
  carpetStrategy: maybeNull(choice(...carpetStrategies)),
  carpetSensitivity: maybeNull(choice(...carpetSensitivityLevels)),
  mopExtendFrequency: maybeNull(choice(...mopExtendFrequencies)),
  mopPadSwing: maybeNull(choice(...mopPadSwingModes)),
  autoRecleaning: maybeNull(choice(...secondCleaningModes)),
  autoRewashing: maybeNull(choice(...secondCleaningModes)),
});
export const decodeSnapshot: Decoder<Snapshot> = shape({
  vaultIssue: optional(choice(...vaultIssues)),
  connection: choice('signedOut', 'selectDevice', 'connecting', 'online', 'stale', 'reconnecting', 'reauthRequired'),
  recovery: optional(shape({ reason: choice('network', 'cloud'), nextAttemptAt: timestamp })),
  freshness: optional(
    shape({
      http: string,
      mqtt: string,
      httpAt: optional(timestamp),
      mqttAt: optional(timestamp),
      robotAt: optional(timestamp),
      geometryAt: optional(timestamp),
      progressAt: maybeNull(timestamp),
      capabilities: optional(boolean),
      robot: optional(string),
      httpData: optional(string),
      mqttData: optional(string),
      geometry: optional(string),
      progress: optional(string),
      stationSettingsStale: optional(boolean),
    }),
  ),
  device: optional(decodeDevice),
  devices: optional(decodeDevices),
  runtimeGeneration: optional(nonempty),
  phase,
  battery: optional(percent),
  charging: optional(boolean),
  area: optional(number),
  minutes: optional(number),
  updatedAt: optional(timestamp),
  warning: maybeNull(integer),
  cleaningProgress: maybeNull(checked(integer, n => n >= 0 && n <= 100)),
  cleaningEstimate: maybeNull(checked(integer, n => n >= 0 && n <= 100)),
  cleaningTask: maybeNull(
    checked(
      shape({
        program: nullable(choice('sweep', 'mop', 'both', 'sweepThenMop', ...specialPrograms)),
        activity: nullable(floorActivity),
        stage: nullable(positiveInteger),
        stages: nullable(positiveInteger),
        stageDone: boolean,
        stageActivities: optional(list(nullable(floorActivity))),
      }),
      task =>
        (task.stage === null || (task.stages !== null && task.stage <= task.stages)) &&
        (task.stageActivities === undefined || task.stageActivities.length === task.stages),
    ),
  ),
  localRun: maybeNull(
    checked(
      shape({ stage: integer, total: integer, program: nullable(mode) }),
      run => run.stage >= 0 && run.stage < run.total && run.total <= 8,
    ),
  ),
  faults: optional(list(faultAlert)),
  attention: optional(unique(list(attentionNotice), value => value.id)),
  pauseReason: maybeNull(choice('docking')),
  mode: optional(mode),
  modes: list(mode),
  suction: optional(suction),
  suctionLevels: list(suction),
  maximumSuctionActive: maybeNull(boolean),
  maximumSuctionAvailable: optional(boolean),
  cleanGenius: maybeNull(
    shape({ level: choice('off', 'routine', 'deep'), mode: maybeNull(choice('both', 'sweepThenMop')) }),
  ),
  water: maybeNull(water),
  waterLevels: optional(list(water)),
  wetness: optionalNullNumber,
  route: optional(route),
  routes: list(route),
  vacuumRoutes: optional(unique(list(choice('standard', 'quick')), value => value)),
  maps: unique(list(floor), value => value.id),
  activeMap: maybeNull(nonempty),
  navigationMap: maybeNull(nonempty),
  live: optional(live),
  activeMapSource: maybeNull(choice('liveFrame', 'savedCatalogue')),
  liveDock: maybeNull(shape({ id: nonempty, revision: nonempty, pose: nullable(pose), observedAt: timestamp })),
  exclusionBusy: optional(boolean),
  localMapHeld: optional(boolean),
  exclusionCanPause: optional(boolean),
  independentNativePassGuard: optional(boolean),
  coordinationArmed: optional(boolean),
  localExecution: optional(boolean),
  localNativeActive: optional(boolean),
  coordinatedPlansAvailable: optional(boolean),
  coordinatedPlansReady: optional(boolean),
  mapHoldReady: optional(boolean),
  regularAreaReady: optional(boolean),
  mapHoldRelease: optional(boolean),
  shortcutProtocol: optional(integer),
  shortcutReview: optional(boolean),
  coordinationUpdatedAt: optional(timestamp),
  coordinationUnknown: optional(boolean),
  sharedRun: optional(
    nullable(
      checked(
        shape({
          id: nonempty,
          state: choice('ready', 'dispatching', 'review', 'cancel_review'),
          stage: integer,
          total: integer,
          program: optional(mode),
          controlPaused: boolean,
          stopVerified: optional(boolean),
          stopUnconfirmed: optional(boolean),
          startUnconfirmed: optional(boolean),
          stationPending: optional(boolean),
          durableControl: optional(boolean),
          mapHold: optional(choice('applying', 'held', 'review', 'removing')),
          nativeHoldControl: optional(boolean),
          mapHeld: optional(boolean),
          forShortcut: optional(boolean),
          controlIntent: optional(
            shape({
              revision: integer,
              action: choice('pause', 'resume'),
              status: choice('pending', 'applying', 'verified', 'unknown', 'cancelled'),
            }),
          ),
        }),
        run => run.stage >= 0 && run.stage < run.total && run.total <= 8,
      ),
    ),
  ),
  stationMaintenance: optional(
    unique(list(shape({ kind: choice('drainRobotWater', 'cleanStation'), available: boolean })), value => value.kind),
  ),
  station: list(station),
  stationAfterCancel: optional(list(station)),
  workActive: optional(boolean),
  canCancel: optional(boolean),
  cleaningJob: optional(boolean),
  jobControl: maybeNull(choice('pause', 'resume')),
  cleaningScope: maybeNull(choice('all', 'rooms', 'zone')),
  stationStatus: optional(string),
  dryingProgress: maybeNull(checked(integer, n => n >= 0 && n <= 100)),
  dryingEstimate: maybeNull(
    shape({ percent: checked(integer, n => n >= 0 && n <= 100), minutesLeft: checked(integer, n => n >= 0) }),
  ),
  supplies: optional(list(shape({ name: string, state: string }))),
  deviceSettings: optional(settings),
  consumables: list(
    shape({ id: integer, name: string, percent: maybeNull(percent), hours: optionalNullNumber, canReset: boolean }),
  ),
  autoEmptyFrequency: optionalNullNumber,
});
// The home's default robot, shared by its computers. conflict: another computer
// changed it first, so this computer's latest choice was not kept.
export type DefaultDevice = { id: string | null; conflict: boolean };
export const decodeDefaultDevice: Decoder<DefaultDevice> = shape({ id: nullable(nonempty), conflict: boolean });
export type Bootstrap = {
  csrf: string;
  snapshot: Snapshot;
  devices: Device[];
  engineVersion?: string;
  apiVersion?: number;
  deviceRouting?: boolean;
  defaultDevice?: DefaultDevice;
};
export const decodeBootstrap: Decoder<Bootstrap> = shape({
  csrf: nonempty,
  snapshot: decodeSnapshot,
  devices: decodeDevices,
  engineVersion: optional(string),
  apiVersion: optional(checked(integer, n => n === 1)),
  deviceRouting: optional(boolean),
  defaultDevice: optional(decodeDefaultDevice),
});
export const decodeLogout = shape({
  disconnected: checked(boolean, value => value),
  vaultIssue: optional(choice(...vaultIssues)),
});
export const decodeReceipt: Decoder<Receipt> = shape({ id: nonempty, status: choice(...receiptStatuses) });
export const decodeReceiptRecord: Decoder<ReceiptRecord> = shape({
  id: nonempty,
  deviceId: optional(nonempty),
  status: choice(...receiptRecordStatuses),
  kind: maybeNull(string),
  issuedAt: optional(timestamp),
  reviewed: optional(boolean),
  scheduleBlocked: optional(boolean),
  nativeBlocked: optional(boolean),
  scheduleRevision: optional(string),
  observation: optional(choice('matches', 'differs', 'unavailable')),
});
export const decodeReceiptRecords = list(decodeReceiptRecord);
export const decodeHistory: Decoder<History[]> = list(
  shape({
    id: nonempty,
    started: optional(checked(number, n => Math.abs(n) <= 8_640_000_000_000)),
    minutes: optional(number),
    area: optional(number),
    outcome: choice('complete', 'error', 'interrupted'),
  }),
);
export const decodeHistoryMap: Decoder<HistoryMap | null> = nullable(
  shape({ map: decodeMap, path: string, coverage: optional(coverage) }),
);
const scheduleRoom = shape({
  room: checked(positiveInteger, n => n <= 63),
  passes: checked(positiveInteger, n => n <= 3),
  suction: checked(integer, n => n >= 0 && n <= 3),
  mode: checked(integer, n => n >= 0 && n <= 2),
  wetness: checked(positiveInteger, n => n <= 32),
});
export const decodeSchedules: Decoder<ScheduleList> = shape({
  supported: boolean,
  blocked: optional(boolean),
  revision: optional(string),
  roomCreationSettings: optional(boolean),
  items: list(
    checked(
      shape({
        id: integer,
        time: string,
        days: checked(list(boolean), days => days.length === 7),
        weekly: boolean,
        enabled: boolean,
        rooms: nullable(list(integer)),
        timingEditable: optional(boolean),
        roomTasks: optional(
          checked(
            unique(list(scheduleRoom), task => task.room),
            tasks => tasks.length > 0 && tasks.length <= 63,
          ),
        ),
      }),
      item =>
        !item.roomTasks ||
        (!!item.rooms &&
          item.rooms.length === item.roomTasks.length &&
          item.roomTasks.every((task, i) => task.room === item.rooms?.[i])),
    ),
  ),
});
export const decodePhotos: Decoder<ObstaclePhoto[]> = list(shape({ id: nonempty, pet: boolean }));
const amount = checked(integer, n => n >= 0);
export const decodeCameraAccess: Decoder<CameraAccess> = checked(
  shape({
    state: choice(
      'open',
      'codeNeeded',
      'codeRefused',
      'locked',
      'noCode',
      'full',
      'keyNeeded',
      'keyRefused',
      'keySaved',
    ),
    session: optional(nonempty),
    triesLeft: optional(amount),
  }),
  access => (access.state === 'open') === (access.session !== undefined),
);
export const decodeCameraTalk: Decoder<CameraTalk> = shape({ state: choice('open', 'ended') });
export const decodeCameraPhoto: Decoder<CameraPhoto> = shape({ id: nonempty, takenAt: amount });
export const decodeCameraAlbum: Decoder<CameraAlbum> = shape({
  photos: unique(list(decodeCameraPhoto), photo => photo.id),
  storage: nullable(shape({ used: amount, total: amount })),
});
export const decodeProfiles: Decoder<RoomProfilesReport> = shape({
  profileRevision: optional(string),
  waterMin: optional(integer),
  waterMax: optional(integer),
  profiles: unique(
    list(
      shape({
        roomId: integer,
        suction: checked(integer, n => n >= 0 && n <= 3),
        water: integer,
        passes: checked(integer, n => n >= 1 && n <= 3),
        route: optional(integer),
        routes: list(integer),
      }),
    ),
    value => value.roomId,
  ),
});
export const decodeView: Decoder<MapPreference> = shape({
  zoom: checked(number, n => n >= 0.65 && n <= 4),
  offset: checked(point, p => p.every(n => Math.abs(n) <= 2)),
  rotation: checked(integer, n => [0, 90, 180, 270].includes(n)),
  changedAt: optional(timestamp),
});
export const decodeOptionalView = nullable(decodeView);
export type Shortcut = {
  id: string;
  name: string;
  revision: string;
  rooms: number[];
  passes: number;
  signature?: string | null;
};
export const decodeShortcuts: Decoder<Shortcut[]> = checked(
  unique(
    list(
      shape({
        id: nonempty,
        name: checked(nonempty, s => [...s].length <= 40),
        revision: string,
        rooms: checked(
          unique(list(integer), n => n),
          rooms => rooms.length > 0 && rooms.length <= 63 && rooms.every(n => n > 0),
        ),
        passes: checked(integer, n => n >= 0 && n <= 3),
        signature: maybeNull(checked(string, s => /^[0-9a-f]{64}$/i.test(s))),
      }),
    ),
    value => value.id,
  ),
  values => values.length <= 12,
);
export const decodeDriveStatus = shape({
  available: boolean,
  stopUncertain: boolean,
  reverseAvailable: optional(boolean),
  goToAvailable: optional(boolean),
  leaveDockAvailable: optional(boolean),
  navigationPending: optional(boolean),
  /** A drive to a point: under way, or how the last one ended. */
  navigation: optional(nullable(choice('moving', 'arrived', 'ended'))),
  coordinatedSteering: optional(boolean),
});
export const decodeDriveLease = shape({ lease: nonempty });
export const decodeDriveHold = shape({ accepted: boolean });
export const decodeDriveStop = shape({ state: choice('stopAcknowledged', 'noMovement', 'uncertain') });
export const decodeDriveLeaveDock = shape({ state: choice('leaveDockAcknowledged', 'uncertain') });
export const decodeDriveRecovery = shape({ state: choice('recovered') });
export const decodeHealth = shape({ service: string, supervised: boolean });
export const decodeCameraDiagnostic: Decoder<CameraDiagnostic> = shape({
  model: string,
  firmware: string,
  provider: nullable(choice('alibaba', 'agora', 'tencent')),
  candidateProvider: optional(choice('alibaba')),
  providerSource: nullable(choice('robot', 'cloudCache')),
  providerReadCode: nullable(number),
  providerInitialized: nullable(boolean),
  cameraStatusReadable: boolean,
  cameraStatusCode: optionalNullNumber,
  vendorValueShape: optional(string),
  cacheValueShape: optional(string),
  robotProbe: optional(choice('replied', 'unavailable', 'timeout')),
  cacheProbe: optional(choice('replied', 'unavailable', 'timeout')),
  knownModelFlags: optional(boolean),
});
export const probeFields = [
  'cleanRoute',
  'cleanType',
  'cleaningModeGroup',
  'mopEffectSwitch',
  'mopEffectState',
  'waterVolume',
  'wetness',
  'suctionMax',
  'backWashType',
  'washInterval',
  'aiObstacleMask',
  'mopPressureRaw',
  'mopTemperatureRaw',
  'batteryChargeLimitRaw',
] as const;
export type Probe = {
  model: string;
  firmware: string;
  engineVersion: string;
  mode?: string;
  phase: string;
  battery?: number;
  cleanGenius?: number;
  suction?: number;
  observedAt: number;
  readMillis: number;
  routeProbe: Partial<Record<(typeof probeFields)[number], number | null>>;
};
export const decodeProbe: Decoder<Probe> = shape({
  model: string,
  firmware: string,
  engineVersion: string,
  mode: optional(string),
  phase,
  battery: optional(percent),
  cleanGenius: optional(number),
  suction: optional(number),
  observedAt: timestamp,
  readMillis: number,
  routeProbe: shape({
    cleanRoute: optionalNullNumber,
    cleanType: optionalNullNumber,
    cleaningModeGroup: optionalNullNumber,
    mopEffectSwitch: optionalNullNumber,
    mopEffectState: optionalNullNumber,
    waterVolume: optionalNullNumber,
    wetness: optionalNullNumber,
    suctionMax: optionalNullNumber,
    backWashType: optionalNullNumber,
    washInterval: optionalNullNumber,
    aiObstacleMask: maybeNull(checked(integer, n => n >= 0 && n <= 0xffffffff)),
    mopPressureRaw: maybeNull(integer),
    mopTemperatureRaw: maybeNull(integer),
    batteryChargeLimitRaw: maybeNull(integer),
  }),
});

const decodeZoneStatus = checked(
  shape({
    levelOverrides: optional(boolean),
    shortcutRunOverrides: optional(boolean),
    shortcutSweepRoute: optional(boolean),
    phase: choice(
      'idle',
      'preparing',
      'sweeping',
      'mopping',
      'native',
      'restoring',
      'recovery',
      'completed',
      'interrupted',
      'held',
    ),
    floor: optional(nonempty),
    plan: optional(nonempty),
    restriction: optional(choice('inactive', 'active', 'unknown', 'permanent')),
  }),
  value => value.phase !== 'held' || (!!value.plan && !!value.floor && value.restriction !== undefined),
);

// Older peers expose the terminal receipt after another computer restored the map.
// Only the explicit inactive receipt can represent a cleared local journal.
export function decodeExclusionRun(input: unknown) {
  const status = record(input);
  return decodeZoneStatus(
    status.phase === 'reconciled' && status.restriction === 'inactive' && typeof status.floor === 'string'
      ? { ...status, phase: 'idle' }
      : status,
  );
}
