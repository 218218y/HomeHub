import {
  observedDndTaskList,
  type Command,
  type History,
  type MapData,
  type MapEdit,
  type Snapshot,
} from '../../../packages/api-contracts/index.ts';
import type { TextKey } from '../../../packages/i18n';

export const demoRoomKeys: Record<number, TextKey> = {
  1: 'living',
  2: 'kitchen',
  3: 'dining',
  4: 'bedroom',
  5: 'study',
  6: 'hall',
  7: 'bathroom',
};
const shapes = [
  { id: 1, d: 'M 110 72 H 445 V 359 H 150 V 313 H 110 Z' },
  { id: 2, d: 'M 458 213 H 640 V 359 H 458 Z' },
  { id: 3, d: 'M 110 371 H 390 V 488 H 304 V 570 H 110 Z' },
  { id: 4, d: 'M 515 16 H 755 V 201 H 515 Z' },
  { id: 5, d: 'M 563 371 H 755 V 532 H 563 Z' },
  { id: 6, d: 'M 458 72 H 503 V 201 H 652 V 359 H 551 V 484 H 402 V 371 H 445 V 235 H 458 Z' },
  { id: 7, d: 'M 664 213 H 755 V 359 H 664 Z' },
] as const;
export const demoMaps: Record<string, MapData> & { main: MapData; upper: MapData } = {
  main: {
    id: 'main',
    name: 'Main floor',
    rotation: 0,
    bounds: [100, 8, 763, 578],
    gridSize: 5,
    shapes: [...shapes],
    furnitureItems: [
      { kind: 5, center: [137, 240], width: 33, height: 113, angle: 90 },
      { kind: 4, center: [266, 274], width: 108, height: 34, angle: 0 },
      { kind: 2, center: [634, 99], width: 112, height: 77, angle: 180 },
      { kind: 6, center: [159, 515], width: 70, height: 48, angle: 0 },
      { kind: 7, center: [713, 500], width: 52, height: 32, angle: 0 },
      { kind: 3, center: [727, 249], width: 28, height: 39, angle: 0 },
    ],
    rooms: [
      { id: 1, name: 'Living room', center: [277, 224], order: 1 },
      { id: 2, name: 'Kitchen', center: [544, 297], order: 2 },
      { id: 3, name: 'Dining room', center: [231, 452], order: 3 },
      { id: 4, name: 'Bedroom', center: [643, 108], order: 4 },
      { id: 5, name: 'Study', center: [659, 456], order: 5 },
      { id: 6, name: 'Hallway', center: [479, 421], order: 6 },
      { id: 7, name: 'Bathroom', center: [709, 289], order: 7 },
    ],
    carpet: [],
    noGo: [],
    walls: [],
    dock: { x: 378, y: 99, angle: 90 },
  },
  upper: {
    id: 'upper',
    name: 'Upper floor',
    rotation: 0,
    bounds: [455, 8, 763, 420],
    shapes: [shapes[3], shapes[6], { id: 6, d: 'M 458 213 H 652 V 400 H 458 Z' }],
    rooms: [
      { id: 4, name: 'Bedroom', center: [643, 108] },
      { id: 7, name: 'Bathroom', center: [709, 289] },
      { id: 6, name: 'Hallway', center: [548, 305] },
    ],
    carpet: [],
    noGo: [],
    walls: [],
  },
};
export const demoPath =
  'M 372 130 H 173 Q 158 130 158 143 V 149 Q 158 162 173 162 H 388 Q 403 162 403 175 V 181 Q 403 194 388 194 H 173 Q 158 194 158 207 V 213 Q 158 226 173 226 H 388 Q 403 226 403 239 V 245 Q 403 258 388 258 H 173 Q 158 258 158 271 V 277 Q 158 290 173 290 H 388 Q 403 290 403 303 V 309 Q 403 322 388 322 H 175 M 140 397 H 360 M 140 420 H 360 M 140 484 H 355 M 140 508 H 276 M 140 532 H 276';
const idleStation: Snapshot['station'] = ['wash', 'dry', 'empty'];
export const demoSnapshot: Snapshot = {
  connection: 'online',
  device: { id: 'demo', name: 'Dreame L20 Ultra', model: 'L20 Ultra', firmware: '—' },
  phase: 'docked',
  battery: 100,
  charging: true,
  area: 24,
  minutes: 38,
  updatedAt: Date.now(),
  mode: 'both',
  modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
  suction: 'standard',
  suctionLevels: ['quiet', 'standard', 'strong', 'turbo'],
  water: 'medium',
  route: 'standard',
  routes: ['standard', 'quick'],
  maps: [
    { id: 'main', name: 'Main floor' },
    { id: 'upper', name: 'Upper floor' },
  ],
  activeMap: 'main',
  live: {
    id: 'main',
    robot: { x: 378, y: 115, angle: 90 },
    path: demoPath,
    activeRooms: [],
    coverage: { sweep: demoPath, mop: 'M140 397H360 M140 420H360 M140 484H355 M140 508H276 M140 532H276' },
  },
  station: idleStation,
  stationStatus: 'stationIdle',
  supplies: [
    { name: 'cleanTank', state: 'installed' },
    { name: 'dirtyTank', state: 'installed' },
    { name: 'dustBag', state: 'installed' },
  ],
  deviceSettings: {
    offPeakCharging: { enabled: false, start: '22:00', end: '08:00' },
    volume: 55,
    childLock: false,
    carpetBoost: true,
    resumeCleaning: true,
    customizedCleaning: false,
    selfClean: true,
  },
  autoEmptyFrequency: 1,
  consumables: [
    { id: 9, name: 'mainBrush', percent: 84, hours: 252, canReset: true },
    { id: 10, name: 'sideBrush', percent: 68, hours: 136, canReset: true },
    { id: 11, name: 'filter', percent: 0, hours: 0, canReset: true },
    { id: 16, name: 'sensors', percent: 27, hours: 8, canReset: true },
    { id: 18, name: 'mopPad', percent: 76, hours: 60, canReset: true },
    { id: 19, name: 'silverIon', percent: 65, hours: 240, canReset: true },
    { id: 20, name: 'detergent', percent: 0, hours: 0, canReset: true },
  ],
};
export const demoHistory: History[] = [
  { id: 'recent', started: Math.floor(Date.now() / 1000) - 3600, minutes: 38, area: 24, outcome: 'complete' },
  { id: 'yesterday', started: Math.floor(Date.now() / 1000) - 86400, minutes: 31, area: 20, outcome: 'complete' },
];
export const demoHistoryMaps = {
  recent: { map: demoMaps.main, path: demoPath },
  yesterday: { map: demoMaps.upper, path: 'M 560 160 H 710 V 139 H 560 V 118 H 710 V 97 H 560' },
};

function demoSetting(settings: Snapshot['deviceSettings'], setting: Extract<Command, { kind: 'setting' }>['setting']) {
  return {
    ...settings,
    [setting.kind]: setting.value,
    ...(setting.kind === 'dryingTime' && { storedDryingTime: setting.value }),
    ...(setting.kind === 'mopWashLevel' && { storedMopWashLevel: setting.value }),
  };
}

/** Washing the pads, or its pause: `jobControl` is what can be done next. */
function demoWash(snapshot: Snapshot, jobControl: 'pause' | 'resume'): Snapshot {
  const washing = jobControl === 'pause';
  return {
    ...snapshot,
    phase: 'stationBusy',
    station: [washing ? 'stopWash' : 'wash'],
    stationStatus: washing ? 'stationWashing' : 'stationPaused',
    jobControl,
  };
}

/** The mode, with the route that it starts at. */
function demoMode(route: Snapshot['route'], command: Extract<Command, { kind: 'mode' }>): Partial<Snapshot> {
  const mops = command.value === 'mop' || command.value === 'sweepThenMop';
  const routes: Snapshot['routes'] = mops ? ['standard', 'intensive', 'slow', 'quick'] : ['standard', 'quick'];
  const kept = route && routes.includes(route) ? route : 'standard';
  const starting = mops ? 'intensive' : 'standard';
  return { mode: command.value, routes, route: command.thoroughRoute && command.value !== 'sweep' ? starting : kept };
}

export function runDemo(snapshot: Snapshot, command: Command): Snapshot {
  const next: Snapshot = { ...snapshot, updatedAt: Date.now() };
  // A new state of the job; a wash says by itself what can be done next.
  const moved: Snapshot = { ...next, jobControl: null };
  switch (command.kind) {
    case 'start':
    case 'rooms':
    case 'zone':
      return {
        ...moved,
        phase: 'cleaning',
        charging: false,
        area: 0,
        minutes: 0,
        station: [],
        stationStatus: 'stationIdle',
        live: next.live && { ...next.live, activeRooms: command.kind === 'rooms' ? command.rooms : [] },
      };
    case 'resume':
      return next.stationStatus === 'stationPaused' ? demoWash(next, 'pause') : { ...moved, phase: 'cleaning' };
    case 'pause':
      return next.stationStatus === 'stationWashing' ? demoWash(next, 'resume') : { ...moved, phase: 'paused' };
    case 'stop':
      return next.phase === 'stationBusy'
        ? { ...moved, phase: 'docked', charging: true, station: idleStation, stationStatus: 'stationIdle' }
        : { ...moved, phase: 'idle', station: ['wash'], stationStatus: 'stationIdle' };
    case 'dock':
      return { ...moved, phase: 'docked', charging: true, station: idleStation, stationStatus: 'stationIdle' };
    case 'mode':
      return { ...next, ...demoMode(next.route, command) };
    case 'suction':
      return command.value === 'maximum'
        ? { ...next, maximumSuctionActive: true }
        : {
            ...next,
            suction: command.value,
            maximumSuctionActive: next.maximumSuctionActive == null ? next.maximumSuctionActive : false,
          };
    case 'route':
    case 'water':
    case 'wetness':
      return { ...next, [command.kind]: command.value };
    case 'setting': {
      const setting = command.setting;
      if (setting.kind === 'autoEmptyFrequency') return { ...next, autoEmptyFrequency: setting.value };
      const current = next.deviceSettings?.dndSchedule;
      if (setting.kind === 'dndTaskWindow')
        return {
          ...next,
          deviceSettings: { ...next.deviceSettings, dndSchedule: { source: 'task', ...setting.value } },
        };
      if (setting.kind === 'dndEnabled' || setting.kind === 'dndStart' || setting.kind === 'dndEnd') {
        if (current?.source !== 'legacy') return next;
        const dndSchedule =
          setting.kind === 'dndEnabled'
            ? { ...current, enabled: setting.value }
            : setting.kind === 'dndStart'
              ? { ...current, start: setting.value }
              : { ...current, end: setting.value };
        return { ...next, deviceSettings: { ...next.deviceSettings, dndSchedule } };
      }
      if (setting.kind === 'dndTaskEdit' || setting.kind === 'dndTaskAdd' || setting.kind === 'dndTaskDelete') {
        const list = observedDndTaskList(next.deviceSettings);
        if (!list || list.revision !== setting.value.revision) return next;
        let tasks = list.tasks;
        if (setting.kind === 'dndTaskAdd') {
          if (
            !list.managementSupported ||
            tasks.length >= 128 ||
            setting.value.window.start === setting.value.window.end ||
            tasks.some(
              task =>
                task.weekdays === 127 &&
                task.start === setting.value.window.start &&
                task.end === setting.value.window.end,
            )
          )
            return next;
          const id = Math.max(0, ...tasks.map(task => task.id)) + 1;
          if (id > 0xffffffff) return next;
          tasks = [...tasks, { id, weekdays: 127, ...setting.value.window }];
        } else {
          if (!tasks.some(task => task.id === setting.value.id)) return next;
          if (setting.kind === 'dndTaskDelete') {
            if (!list.managementSupported) return next;
            tasks = tasks.filter(task => task.id !== setting.value.id);
          } else
            tasks = tasks.map(task => (task.id === setting.value.id ? { ...task, ...setting.value.window } : task));
        }
        // Demo-only opaque revision; match the wire revision shape.
        const token = crypto.randomUUID();
        const revision = `${token.slice(0, 14)}5${token.slice(15)}`;
        const [first] = tasks;
        const daily = tasks.length === 1 && first?.weekdays === 127 ? first : undefined;
        return {
          ...next,
          deviceSettings: {
            ...next.deviceSettings,
            dndTaskList: tasks.length ? { ...list, revision, tasks } : null,
            dndTaskEmptyRevision: tasks.length ? null : revision,
            dndSchedule: daily ? { source: 'task', enabled: daily.enabled, start: daily.start, end: daily.end } : null,
          },
        };
      }
      return { ...next, deviceSettings: demoSetting(next.deviceSettings, setting) };
    }
    case 'resetConsumable':
      return {
        ...next,
        consumables: next.consumables.map(part =>
          part.id === command.id ? { ...part, percent: 100, hours: undefined } : part,
        ),
      };
    case 'editMap':
    case 'schedule':
    case 'goTo':
    case 'exclusionClean':
    case 'startNativeShortcut':
    case 'coordinatedClean':
    case 'coordinatedShortcut':
    case 'coordinatedPause':
    case 'coordinatedResume':
    case 'coordinatedStop':
    case 'removeMapHold':
      return next;
    case 'cleanGenius':
    case 'cleanGeniusMode':
    case 'locate':
      return next;
    case 'stopWash':
      return demoWash(next, 'resume');
    case 'stopDry':
      return { ...moved, phase: 'docked', station: idleStation, stationStatus: 'stationIdle' };
    case 'wash':
      return demoWash(next, 'pause');
    case 'dry':
      return {
        ...moved,
        phase: 'stationBusy',
        station: ['stopDry'],
        stationStatus: 'stationDrying',
        dryingEstimate: { percent: 0, minutesLeft: 180 },
      };
    case 'empty':
      return { ...next, stationStatus: 'empty' };
    // The demonstration does not pretend to be a qualified maintenance device.
    case 'drainRobotWater':
    case 'cleanStation':
      return next;
  }
}

export function editDemoMap(map: MapData, edit: MapEdit): MapData {
  switch (edit.kind) {
    case 'furniture': {
      const items = [...(map.furnitureItems ?? [])];
      const c = edit.change;
      if (c.action === 'add') items.push(c.item);
      else if (c.action === 'remove') items.splice(c.index, 1);
      else items[c.index] = c.item;
      return { ...map, furnitureItems: items, furnitureRevision: crypto.randomUUID() };
    }
    case 'renameRoom':
      return {
        ...map,
        rooms: map.rooms.map(room => (room.id === edit.roomId ? { ...room, name: edit.name, type: 0 } : room)),
      };
    case 'floorLayer':
      return map;
    case 'noGo':
      return { ...map, noGo: [...map.noGo, edit.bounds] };
    case 'noMop':
      return { ...map, noMop: [...(map.noMop ?? []), edit.bounds] };
    case 'wall':
      return { ...map, walls: [...map.walls, edit.points] };
    case 'removeRestriction': {
      const key = edit.restriction === 'wall' ? 'walls' : edit.restriction;
      return { ...map, [key]: (map[key] ?? []).filter((_, index) => index !== edit.index) };
    }
    case 'roomProfile':
    case 'mergeRooms':
    case 'splitRoom':
      return map;
  }
}
