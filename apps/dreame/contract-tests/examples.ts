// One example or more of everything the page may send to the engine. The types here make a new
// kind of command fail until it has an example; the engine reads the same examples from
// shared/requests.json (services/dreame-engine/src/contract.rs), so neither side can change alone.
import type {
  Bounds,
  Command,
  DeviceSetting,
  DeviceSwitch,
  LivingKitchenCalibration,
  MapEdit,
  MapPreference,
  NativeShortcutEdit,
  NativeShortcutStage,
  SavedLivingKitchen,
  ScheduleChange,
  ScheduleRoomSettings,
} from '../packages/api-contracts/index.ts';
import { wireCommand } from '../packages/api-contracts/wire.ts';

type Examples<T, K extends string> = Record<K, readonly T[]>;

const id = '11111111-1111-4111-8111-111111111111';
const revision = '22222222-2222-4222-8222-222222222222';
const mapRevision = 'map-revision';
const digest = 'a'.repeat(64);
const bounds: Bounds = [-1200.5, 0, 800, 950];
const days = [true, false, true, false, true, false, false];
const window = { enabled: true, start: '22:00', end: '07:30' };

const calibration: LivingKitchenCalibration = {
  revision: mapRevision,
  roomIds: [1, 2],
  tableExclusion: bounds,
  marginMm: 150,
  mopPasses: 2,
};
const savedZone: SavedLivingKitchen = {
  format: 2,
  id,
  name: 'Table',
  mode: 'mop',
  sweepPasses: 1,
  settings: { suction: 'max', route: 'slow', sweepRoute: 'quick', wetness: 12 },
  baseSignature: digest,
  strategy: 'zones',
  calibration,
};
const legacyZone: SavedLivingKitchen = { format: 1, id, name: 'Table', mode: 'sweep', strategy: null, calibration };
const roomTask: ScheduleRoomSettings = { room: 1, passes: 2, suction: 3, mode: 2, wetness: 32 };
const draft = {
  floor: '7',
  mapRevision,
  rooms: [1],
  time: '08:15',
  days,
  weekly: true,
  passes: 1,
  suction: 0,
  mode: 0,
  wetness: 1,
};
const stages: NativeShortcutStage[] = [
  {
    source: 0,
    rooms: [
      { roomId: 1, mode: 'sweepThenMop', passes: 2, suction: 'turbo', wetness: 16, route: 'intensive' },
      { roomId: 2, mode: 'sweep', passes: 1, suction: 'quiet', wetness: null, route: null },
    ],
  },
  { rooms: [{ roomId: 3, mode: 'both', passes: 3, suction: 'strong', wetness: 32, route: 'quick' }] },
];

const switches: Record<DeviceSwitch, true> = {
  childLock: true,
  carpetBoost: true,
  resumeCleaning: true,
  customizedCleaning: true,
  selfClean: true,
  autoDry: true,
  mopExtend: true,
  sideReach: true,
  collisionAvoidance: true,
  floorDirection: true,
  intensiveCarpet: true,
  gapCleaning: true,
  mopUnderFurniture: true,
  smartDrying: true,
  fillLight: true,
  petFocusedCleaning: true,
  smartMopWashing: true,
  silentDrying: true,
  cleanCarpetsFirst: true,
  sideBrushCarpetRotate: true,
  autoMountMop: true,
  autoAddDetergent: true,
  moppingWithDetergent: true,
  hotWashing: true,
  stainAvoidance: true,
  ultraCleanMode: true,
  dndDisableResumeCleaning: true,
  dndDisableAutoEmpty: true,
  dndReduceVolume: true,
};
const settings: Examples<DeviceSetting, Exclude<DeviceSetting['kind'], DeviceSwitch>> = {
  dndTaskAdd: [{ kind: 'dndTaskAdd', value: { revision, window } }],
  dndTaskDelete: [{ kind: 'dndTaskDelete', value: { id: 3, revision } }],
  dndTaskEdit: [{ kind: 'dndTaskEdit', value: { id: 3, revision, window } }],
  dndTaskWindow: [{ kind: 'dndTaskWindow', value: window }],
  dndEnabled: [{ kind: 'dndEnabled', value: false }],
  dndStart: [{ kind: 'dndStart', value: '22:00' }],
  dndEnd: [{ kind: 'dndEnd', value: '07:30' }],
  offPeakCharging: [{ kind: 'offPeakCharging', value: window }],
  mopPadSwing: (['off', 'auto', 'daily', 'weekly'] as const).map(value => ({ kind: 'mopPadSwing', value })),
  waterTemperature: (['normal', 'mild', 'warm', 'hot'] as const).map(value => ({ kind: 'waterTemperature', value })),
  mopWashLevel: (['waterSaving', 'daily', 'deep'] as const).map(value => ({ kind: 'mopWashLevel', value })),
  mopPressure: (['light', 'normal'] as const).map(value => ({ kind: 'mopPressure', value })),
  mopTemperature: (['normal', 'warm'] as const).map(value => ({ kind: 'mopTemperature', value })),
  volume: [{ kind: 'volume', value: 100 }],
  autoEmptyFrequency: [{ kind: 'autoEmptyFrequency', value: 1 }],
  autoEmptyMode: (['off', 'standard', 'high', 'low'] as const).map(value => ({ kind: 'autoEmptyMode', value })),
  dryingTime: [{ kind: 'dryingTime', value: 4 }],
  batteryChargeLimit: [{ kind: 'batteryChargeLimit', value: 80 }],
  carpetStrategy: (['avoid', 'adaptive', 'removeMop'] as const).map(value => ({ kind: 'carpetStrategy', value })),
  carpetSensitivity: (['low', 'medium', 'high'] as const).map(value => ({ kind: 'carpetSensitivity', value })),
  mopExtendFrequency: (['standard', 'intelligent', 'high'] as const).map(value => ({
    kind: 'mopExtendFrequency',
    value,
  })),
  autoRecleaning: (['off', 'deepMode', 'allModes'] as const).map(value => ({ kind: 'autoRecleaning', value })),
  autoRewashing: (['off', 'deepMode', 'allModes'] as const).map(value => ({ kind: 'autoRewashing', value })),
};
const edits: Examples<MapEdit, MapEdit['kind']> = {
  renameRoom: [{ kind: 'renameRoom', roomId: 1, name: 'Kitchen' }],
  noGo: [{ kind: 'noGo', bounds }],
  noMop: [{ kind: 'noMop', bounds }],
  wall: [{ kind: 'wall', points: bounds }],
  floorLayer: [
    {
      kind: 'floorLayer',
      layerRevision: 'saved-layer-revision',
      change: { action: 'add', layer: 'ramps', points: [100, 100, 600, 500], angle: 90 },
    },
    {
      kind: 'floorLayer',
      layerRevision: 'saved-layer-revision',
      change: { action: 'remove', layer: 'savedCarpet', index: 1 },
    },
  ],
  removeRestriction: (['noGo', 'noMop', 'wall'] as const).map(restriction => ({
    kind: 'removeRestriction',
    restriction,
    index: 0,
  })),
  roomProfile: [
    {
      kind: 'roomProfile',
      roomId: 1,
      profileRevision: digest,
      values: { suction: 1, water: 18, passes: 1, route: 4 },
    },
    { kind: 'roomProfile', roomId: 1, profileRevision: digest, values: { suction: 1, water: 18, passes: 1 } },
  ],
  mergeRooms: [{ kind: 'mergeRooms', roomId: 1, otherRoomId: 2 }],
  splitRoom: [{ kind: 'splitRoom', roomId: 1, points: bounds }],
  furniture: [{ kind: 'furniture', furnitureRevision: 'layer-1', change: { action: 'remove', index: 0 } }],
};
const changes: Examples<ScheduleChange, ScheduleChange['kind']> = {
  add: [
    { kind: 'add', draft },
    { kind: 'add', draft: { ...draft, roomTasks: [roomTask] } },
  ],
  toggle: [{ kind: 'toggle', id: 4, enabled: true }],
  editTiming: [{ kind: 'editTiming', id: 4, time: '08:15', days }],
  editRooms: [{ kind: 'editRooms', id: 4, tasks: [roomTask] }],
  delete: [{ kind: 'delete', id: 4 }],
};

const plain: Record<
  | 'start'
  | 'pause'
  | 'resume'
  | 'stop'
  | 'dock'
  | 'wash'
  | 'dry'
  | 'empty'
  | 'stopWash'
  | 'stopDry'
  | 'locate'
  | 'drainRobotWater'
  | 'cleanStation',
  true
> = {
  start: true,
  pause: true,
  resume: true,
  stop: true,
  dock: true,
  wash: true,
  dry: true,
  empty: true,
  stopWash: true,
  stopDry: true,
  locate: true,
  drainRobotWater: true,
  cleanStation: true,
};
const detailed: Examples<Command, Exclude<Command['kind'], keyof typeof plain>> = {
  coordinatedClean: [
    {
      kind: 'coordinatedClean',
      floor: '7',
      plan: { mode: 'both', mapRevision, sweepPasses: 1, mopPasses: 3, target: { scope: 'all' }, area: savedZone },
    },
    {
      kind: 'coordinatedClean',
      floor: '7',
      plan: { mode: 'sweep', mapRevision, sweepPasses: 1, mopPasses: 1, target: { scope: 'rooms', rooms: [1, 2] } },
    },
    {
      kind: 'coordinatedClean',
      floor: '7',
      plan: { mode: 'mop', mapRevision, sweepPasses: 1, mopPasses: 1, target: { scope: 'zone', zones: [bounds] } },
    },
  ],
  coordinatedShortcut: [
    {
      kind: 'coordinatedShortcut',
      floor: '7',
      revision: mapRevision,
      shortcut: savedZone,
      overrides: { passes: 2, sweepPasses: 1, suction: 'quiet', route: 'quick', sweepRoute: 'standard', water: 'low' },
    },
    {
      kind: 'coordinatedShortcut',
      floor: '7',
      revision: mapRevision,
      shortcut: legacyZone,
      overrides: {},
      mapOnly: true,
      releaseAfterCleaning: true,
      native: { request: id, shortcutId: 26, revision: digest, stages: 2 },
    },
  ],
  coordinatedPause: [{ kind: 'coordinatedPause', run: id }],
  coordinatedResume: [{ kind: 'coordinatedResume', run: id }],
  coordinatedStop: [{ kind: 'coordinatedStop', run: id }],
  removeMapHold: [{ kind: 'removeMapHold', run: id }],
  startNativeShortcut: [
    { kind: 'startNativeShortcut', shortcutId: 26, revision: digest, mapId: '7', mapRevision },
    { kind: 'startNativeShortcut', shortcutId: 26, revision: digest, mapId: '7', mapRevision, holdRun: id, stages: 2 },
  ],
  rooms: [
    { kind: 'rooms', mapId: '7', revision: mapRevision, rooms: [1, 2] },
    { kind: 'rooms', mapId: '7', revision: mapRevision, rooms: [1], passes: 3, expectedMode: 'sweepThenMop' },
  ],
  exclusionClean: (['sweep', 'mop'] as const).map(mode => ({ kind: 'exclusionClean', mapId: '7', calibration, mode })),
  goTo: [{ kind: 'goTo', mapId: '7', revision: mapRevision, point: [12.5, -40] }],
  zone: [
    { kind: 'zone', mapId: '7', revision: mapRevision, zone: bounds },
    { kind: 'zone', mapId: '7', revision: mapRevision, zones: [bounds], passes: 2, expectedMode: 'both' },
  ],
  mode: (['sweep', 'mop', 'both', 'sweepThenMop'] as const).flatMap(value => [
    { kind: 'mode' as const, value },
    { kind: 'mode' as const, value, thoroughRoute: true as const },
  ]),
  route: (['quick', 'standard', 'intensive', 'slow'] as const).map(value => ({ kind: 'route', value })),
  suction: (['quiet', 'standard', 'strong', 'turbo', 'max', 'maximum'] as const).map(value => ({
    kind: 'suction',
    value,
  })),
  water: (['low', 'medium', 'high'] as const).map(value => ({ kind: 'water', value })),
  wetness: [{ kind: 'wetness', value: 32 }],
  cleanGenius: (['off', 'routine', 'deep'] as const).map(value => ({ kind: 'cleanGenius', value })),
  cleanGeniusMode: (['both', 'sweepThenMop'] as const).map(value => ({ kind: 'cleanGeniusMode', value })),
  setting: [
    ...(Object.keys(switches) as DeviceSwitch[]).map(kind => ({ kind, value: true })),
    ...Object.values(settings).flat(),
  ].map(setting => ({ kind: 'setting', setting })),
  resetConsumable: [{ kind: 'resetConsumable', id: 1 }],
  editMap: Object.values(edits)
    .flat()
    .map(edit => ({ kind: 'editMap', mapId: '7', revision: mapRevision, edit })),
  schedule: Object.values(changes)
    .flat()
    .map(change => ({ kind: 'schedule', revision, change })),
};
const nativeEdits: Examples<NativeShortcutEdit, NativeShortcutEdit['operation']> = {
  create: [{ operation: 'create', name: 'Evening', catalogueRevision: digest, mapId: '7', mapRevision, stages }],
  content: [{ operation: 'content', id: 26, revision: digest, mapId: '7', mapRevision, stages }],
  rename: [{ operation: 'rename', id: 26, revision: digest, mapId: '7', mapRevision, name: 'Evening' }],
  delete: [{ operation: 'delete', id: 26, revision: digest, mapId: '7', mapRevision }],
  reconcile: [{ operation: 'reconcile' }],
};
const views: MapPreference[] = [
  { zoom: 1, offset: [0, 0], rotation: 0 },
  { zoom: 1.1051709180756477, offset: [0.5, -0.25], rotation: 270, changedAt: 1797330000123 },
];

const commands: Command[] = [
  ...(Object.keys(plain) as (keyof typeof plain)[]).map(kind => ({ kind })),
  ...Object.values(detailed).flat(),
];
export const requests = {
  commands: commands.map(command => wireCommand(command, id)),
  nativeShortcutEdits: Object.values(nativeEdits).flat(),
  mapViews: views,
};
