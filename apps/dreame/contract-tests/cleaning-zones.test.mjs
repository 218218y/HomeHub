import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCleaningZone, cleaningZoneCommand, replaceCleaningZone } from '../apps/web/src/cleaningZones.ts';
import {
  edgeCenter,
  resizeRectangle,
  moveRectangle,
  editRectangle,
  rectangleKeyDelta,
} from '../apps/web/src/exclusionResize.ts';
import { mapTransform } from '../packages/map-renderer/transform.ts';
import { spotAtRobot } from '../apps/web/src/robot/spotAtRobot.ts';
import { livingKitchenCalibration } from '../apps/web/src/livingKitchenPlan.ts';
import { zoneBlocked } from '../apps/web/src/zones/zoneBlocked.ts';
import {
  decodeLivingKitchenPreview,
  decodeExclusionRun,
  decodeSavedLivingKitchen,
} from '../packages/api-contracts/decode.ts';
import {
  changedShortcutIds,
  shortcutLevels,
  shortcutStartLevels,
  shortcutStages,
} from '../apps/web/src/shortcutLevels.ts';
import { maxCleaningZones } from '../packages/api-contracts/index.ts';

const a = [-1000, 0, -500, 1000],
  b = [0, 0, 500, 1000];
test('zone selection appends without replacing and enforces the application limit', () => {
  const first = appendCleaningZone([], a);
  const second = appendCleaningZone(first, b);
  assert.deepEqual(first, [a]);
  assert.deepEqual(second, [a, b]);
  assert.equal(appendCleaningZone(second, a), second);
  assert.equal(appendCleaningZone(second, [0, 0, 0, 5]), second);
  assert.equal(appendCleaningZone(second, [0, 0, Infinity, 5]), second);
  let full = [];
  for (let i = 0; i < maxCleaningZones; i++) full = appendCleaningZone(full, [i * 200, 0, i * 200 + 100, 100]);
  assert.equal(full.length, maxCleaningZones);
  assert.equal(appendCleaningZone(full, a), full);
});
test('command contains all retained areas and preserves the legacy single-zone format', () => {
  assert.deepEqual(cleaningZoneCommand([a, b], '5', 'r1', 2), {
    kind: 'zone',
    mapId: '5',
    revision: 'r1',
    passes: 2,
    zones: [a, b],
  });
  assert.deepEqual(cleaningZoneCommand([b], '5', 'r1', 2), {
    kind: 'zone',
    mapId: '5',
    revision: 'r1',
    passes: 2,
    zone: b,
  });
});
const map = { id: '5', revision: 'r1', bounds: [-2000, -2000, 2000, 2000], rooms: [{ id: 1 }, { id: 5 }, { id: 6 }] };
test('a draft binds arbitrary unique selected rooms, clearance, passes and revision', () => {
  for (const passes of [1, 2]) {
    const plan = livingKitchenCalibration(map, a, 30, passes, [1, 5]);
    assert.deepEqual(plan.roomIds, [1, 5]);
    assert.deepEqual(plan.tableExclusion, a);
    assert.notEqual(plan.tableExclusion, a);
    assert.equal(plan.mopPasses, passes);
    assert.equal(plan.marginMm, 30);
    assert.equal(plan.revision, 'r1');
  }
  assert.ok(livingKitchenCalibration(map, a, 0, 1, [6]));
  for (const rooms of [[], [1, 1], [7], [0]]) assert.equal(livingKitchenCalibration(map, a, 0, 1, rooms), undefined);
  assert.equal(livingKitchenCalibration({ ...map, revision: undefined }, a, 0, 1, [1]), undefined);
  assert.equal(livingKitchenCalibration(map, a, 1001, 1, [1]), undefined);
  assert.equal(livingKitchenCalibration(map, a, -1, 1, [1]), undefined);
  assert.equal(livingKitchenCalibration(map, a, 0, 3, [1]), undefined);
});
test('preview distinguishes executable exact zones, verified native restriction and blocked coverage', () => {
  const stage = { path: 'M0 0h100v50h-100Z', minimumZones: 61, zones: null };
  const calibration = livingKitchenCalibration(map, a, 30, 2, [1, 5]);
  const shortcut = { format: 2, id: 'x', name: 'test', mode: 'mop', strategy: 'rooms', calibration };
  const payload = {
    preview: { exclusion: a, sweep: stage, mop: stage, zoneLimit: 4, nativeRooms: true },
    saved: [shortcut],
  };
  assert.deepEqual(decodeLivingKitchenPreview(payload), payload);
  assert.deepEqual(decodeLivingKitchenPreview({ ...payload, preview: null }), { ...payload, preview: null });
  assert.throws(() => decodeLivingKitchenPreview({ ...payload, preview: { ...payload.preview, zoneLimit: 0 } }));
  assert.throws(() => decodeLivingKitchenPreview({ ...payload, saved: [{ ...shortcut, format: 3 }] }));
  assert.throws(() => decodeLivingKitchenPreview({ ...payload, saved: [shortcut, shortcut] }));
  assert.throws(() =>
    decodeLivingKitchenPreview({
      ...payload,
      saved: [{ ...shortcut, calibration: { ...calibration, roomIds: [1, 1] } }],
    }),
  );
  assert.throws(() =>
    decodeLivingKitchenPreview({
      ...payload,
      preview: { ...payload.preview, sweep: { ...stage, zones: [a, a, a, a, a] } },
    }),
  );
});

test('saved sequences preserve independent vacuum and mop passes and reject malformed workflow phases', () => {
  const calibration = livingKitchenCalibration(map, a, 30, 2, [1, 5]);
  const shortcut = {
    format: 2,
    id: 'sequence',
    name: 'test',
    mode: 'mop',
    strategy: null,
    calibration,
    sweepPasses: 1,
    baseSignature: 'sig',
  };
  assert.deepEqual(decodeSavedLivingKitchen([shortcut]), [shortcut]);
  assert.throws(() => decodeSavedLivingKitchen([{ ...shortcut, sweepPasses: 3 }]));
  for (const phase of [
    'idle',
    'preparing',
    'sweeping',
    'mopping',
    'restoring',
    'recovery',
    'completed',
    'interrupted',
  ]) {
    assert.deepEqual(decodeExclusionRun({ phase }), { phase });
  }
  assert.throws(() => decodeExclusionRun({ phase: 'finished' }));
});

test('a locked zone button always tells one reason, and the most basic one first', () => {
  const free = {
    snapshot: {},
    readOnly: false,
    mapReady: true,
    active: false,
    local: false,
    known: true,
    runReadFailed: false,
    fits: true,
    covered: false,
    coordinated: true,
    coordinationKnown: true,
    canHold: true,
  };
  const reason = change => zoneBlocked({ ...free, ...change });
  const failed = { known: false, runReadFailed: true };
  assert.equal(reason({ readOnly: true, mapReady: false }), 'viewOnlyAccount');
  assert.equal(reason({ mapReady: false, ...failed }), 'planActiveMap');
  assert.equal(reason({ active: true, snapshot: { sharedRun: {} } }), 'activeRunConflict');
  assert.equal(reason({ active: true }), 'zoneAwaitingRecovery');
  assert.equal(reason(failed), 'zoneReadFailed');
  assert.equal(reason({ fits: false }), 'zoneInvalidGeometry');
  assert.equal(reason({ covered: true }), 'planRestrictionPermanent');
  assert.equal(reason({ snapshot: { workActive: true }, canHold: false }), 'zoneRobotBusy');
  assert.equal(reason({ canHold: false }), 'mapHoldUnavailable');
  assert.equal(reason({ canHold: false, coordinationKnown: false }), 'mapHoldCoordinationReconnect');
  assert.equal(reason({}), 'zoneWaitingIdle');
  // Told elsewhere, or not known yet.
  assert.equal(reason({ active: true, local: true }), undefined);
  assert.equal(reason({ known: false }), undefined);
});

test('exclusion settings preserve explicit levels, default legacy fields and verified manual state', () => {
  const calibration = livingKitchenCalibration(map, a, 30, 2, [1, 5]);
  const shortcut = {
    format: 2,
    id: 'sequence',
    name: 'test',
    mode: 'mop',
    strategy: null,
    calibration,
    sweepPasses: 1,
    baseSignature: 'sig',
  };
  const settings = { suction: 'strong', route: 'slow', wetness: 24 };
  assert.deepEqual(decodeSavedLivingKitchen([{ ...shortcut, settings }]), [{ ...shortcut, settings }]);
  assert.deepEqual(
    decodeSavedLivingKitchen([
      { ...shortcut, settings: { suction: null, route: null, water: 'medium', wetness: null } },
    ])[0].settings,
    { water: 'medium' },
  );
  for (const invalid of [
    { suction: 'unknown' },
    { route: 'unknown' },
    { wetness: 0 },
    { wetness: 33 },
    { wetness: 1.5 },
    { water: 'high', wetness: 20 },
  ]) {
    assert.throws(() => decodeSavedLivingKitchen([{ ...shortcut, settings: invalid }]));
  }
  const held = { phase: 'held', floor: '5', plan: 'sequence', restriction: 'active' };
  assert.deepEqual(decodeExclusionRun(held), held);
  assert.throws(() => decodeExclusionRun({ ...held, restriction: 'maybe' }));
  assert.throws(() => decodeExclusionRun({ phase: 'held', restriction: 'active' }));
  assert.throws(() => decodeSavedLivingKitchen([{ ...shortcut, mode: 'sweep' }]));
});

test('exclusion resize changes only one edge, clamps at the floor and never inverts', () => {
  const bounds = [-500, -400, 500, 400],
    limits = [-900, -800, 900, 800];
  assert.deepEqual(resizeRectangle(bounds, 0, [-200, 200], limits), [-700, -400, 500, 400]);
  assert.deepEqual(resizeRectangle(bounds, 1, [200, -200], limits), [-500, -600, 500, 400]);
  assert.deepEqual(resizeRectangle(bounds, 2, [-200, 200], limits), [-500, -400, 300, 400]);
  assert.deepEqual(resizeRectangle(bounds, 3, [200, 200], limits), [-500, -400, 500, 600]);
  assert.deepEqual(resizeRectangle(bounds, 0, [2000, 0], limits), [400, -400, 500, 400]);
  assert.deepEqual(resizeRectangle(bounds, 3, [0, 2000], limits), [-500, -400, 500, 800]);
  assert.equal(resizeRectangle(bounds, 2, [0, 200], limits), bounds);
  assert.equal(resizeRectangle(bounds, 2, [NaN, 0], limits), bounds);
  assert.deepEqual(bounds, [-500, -400, 500, 400]);
});
test('each handle follows the same world edge after rotation, zoom and pan', () => {
  const bounds = [-500, -400, 500, 400],
    limits = [-900, -800, 900, 800];
  for (const angle of [0, 90, 180, 270])
    for (const zoom of [1, 2.5]) {
      const tf = mapTransform(limits, angle, [640, 480], zoom, [35, -20]);
      for (const edge of [0, 1, 2, 3]) {
        const a = edgeCenter(bounds, edge),
          screen = tf.worldToScreen(a);
        const delta = edge % 2 ? [0, 120] : [120, 0];
        const end = tf.worldToScreen([a[0] + delta[0], a[1] + delta[1]]);
        const startWorld = tf.screenToWorld(screen),
          endWorld = tf.screenToWorld(end);
        assert.deepEqual(
          resizeRectangle(bounds, edge, [endWorld[0] - startWorld[0], endWorld[1] - startWorld[1]], limits),
          resizeRectangle(bounds, edge, delta, limits),
        );
      }
    }
});

test('shortcut levels are per-run, respect stage defaults and never mutate saved settings', () => {
  const entry = { mode: 'mop', sweepPasses: 1, settings: { suction: 'strong', route: 'slow', wetness: 24 } };
  assert.deepEqual(shortcutLevels(entry), { suction: 'strong', route: 'slow', wetness: 24, sweepPasses: 1 });
  assert.deepEqual(shortcutLevels(entry, { suction: 'quiet', route: 'quick' }), {
    suction: 'quiet',
    route: 'quick',
    wetness: 24,
    sweepPasses: 1,
  });
  assert.deepEqual(shortcutStartLevels(entry, { suction: 'quiet', route: 'quick' }), {
    suction: 'quiet',
    route: 'quick',
  });
  assert.deepEqual(shortcutStartLevels(entry, { suction: 'strong', route: 'slow' }), {});
  assert.deepEqual(shortcutStartLevels(entry), {});
  assert.deepEqual(entry.settings, { suction: 'strong', route: 'slow', wetness: 24 });
  const sweep = { ...entry, mode: 'sweep', sweepPasses: undefined };
  const mop = { ...entry, sweepPasses: undefined };
  assert.deepEqual(shortcutStages(sweep), { sweep: true, mop: false });
  assert.deepEqual(shortcutStartLevels(sweep, { suction: 'quiet', route: 'quick' }), { suction: 'quiet' });
  assert.deepEqual(shortcutStartLevels(mop, { suction: 'quiet', route: 'quick' }), { route: 'quick' });
  const legacy = { ...entry, settings: undefined };
  assert.deepEqual(shortcutLevels(legacy), { suction: undefined, route: 'slow', sweepPasses: 1 });
  assert.deepEqual(shortcutStartLevels(legacy, { suction: 'standard' }), { suction: 'standard' });
});

test('one-run moisture and sweep count overrides are stage-aware and mutually exclusive', () => {
  const entry = { mode: 'mop', sweepPasses: 1, settings: { suction: 'strong', route: 'slow', wetness: 24 } };
  assert.deepEqual(shortcutStartLevels(entry, { wetness: 14, sweepPasses: 2 }), { wetness: 14, sweepPasses: 2 });
  assert.deepEqual(shortcutStartLevels(entry, { wetness: 24, sweepPasses: 1 }), {});
  assert.deepEqual(shortcutStartLevels(entry, { water: 'low' }), { water: 'low' });
  const water = { ...entry, settings: { water: 'medium' } };
  assert.deepEqual(shortcutStartLevels(water, { wetness: 20 }), { wetness: 20 });
  assert.deepEqual(
    shortcutStartLevels({ ...entry, mode: 'sweep', sweepPasses: undefined }, { wetness: 10, sweepPasses: 2 }),
    {},
  );
  assert.deepEqual(shortcutStartLevels({ ...entry, sweepPasses: undefined }, { wetness: 10, sweepPasses: 2 }), {
    wetness: 10,
  });
  assert.deepEqual(entry.settings, { suction: 'strong', route: 'slow', wetness: 24 });
  assert.equal(entry.sweepPasses, 1);
});

test('independent vacuum route is preserved, overridden only for the next run, and never leaks into mop-only shortcuts', () => {
  const plan = { mode: 'mop', sweepPasses: 1, settings: { route: 'slow', sweepRoute: 'standard' } };
  assert.equal(shortcutLevels(plan).sweepRoute, 'standard');
  assert.deepEqual(shortcutStartLevels(plan, { sweepRoute: 'quick', route: 'intensive' }), {
    sweepRoute: 'quick',
    route: 'intensive',
  });
  assert.deepEqual(shortcutStartLevels(plan, { sweepRoute: 'standard' }), {});
  assert.deepEqual(shortcutStartLevels({ ...plan, sweepPasses: undefined }, { sweepRoute: 'quick' }), {});
  assert.deepEqual(
    shortcutStartLevels({ ...plan, mode: 'sweep', sweepPasses: undefined }, { sweepRoute: 'quick', route: 'slow' }),
    { sweepRoute: 'quick' },
  );
  assert.equal(plan.settings.sweepRoute, 'standard');
  assert.equal(plan.settings.route, 'slow');
  const status = { phase: 'idle', restriction: 'inactive' };
  assert.equal(decodeExclusionRun(status).shortcutSweepRoute, undefined);
  assert.equal(decodeExclusionRun({ ...status, shortcutSweepRoute: true }).shortcutSweepRoute, true);
  assert.throws(() => decodeExclusionRun({ ...status, shortcutSweepRoute: 'true' }));
});
test('refreshed definitions invalidate drafts only for changed or removed shortcuts', () => {
  const a = { id: 'a', mode: 'mop', settings: { wetness: 24 } };
  const b = { id: 'b', mode: 'sweep', settings: { suction: 'quiet' } };
  const c = { id: 'c', mode: 'mop', settings: { route: 'slow' } };
  assert.deepEqual([...changedShortcutIds([a, b, c], [{ ...b }, { ...a, settings: { wetness: 14 } }])], ['a', 'c']);
  assert.equal(changedShortcutIds([a, b], [{ ...b }, { ...a }]).size, 0);
});

test('shortcut-level override support requires an explicit boolean capability', () => {
  const status = { phase: 'idle', restriction: 'inactive' };
  assert.equal(decodeExclusionRun(status).levelOverrides, undefined);
  assert.equal(decodeExclusionRun({ ...status, levelOverrides: true }).levelOverrides, true);
  assert.equal(decodeExclusionRun({ ...status, levelOverrides: false }).levelOverrides, false);
  assert.throws(() => decodeExclusionRun({ ...status, levelOverrides: 'true' }));
  assert.equal(decodeExclusionRun(status).shortcutRunOverrides, undefined);
  assert.equal(decodeExclusionRun({ ...status, shortcutRunOverrides: true }).shortcutRunOverrides, true);
  assert.throws(() => decodeExclusionRun({ ...status, shortcutRunOverrides: 'true' }));
});

test('moving a rectangle clamps the translation and preserves its dimensions', () => {
  const area = [-500, -400, 500, 400],
    limits = [-900, -800, 900, 800];
  assert.deepEqual(moveRectangle(area, [100, -150], limits), [-400, -550, 600, 250]);
  assert.deepEqual(moveRectangle(area, [2000, -2000], limits), [-100, -800, 900, 0]);
  assert.deepEqual(moveRectangle(area, [-2000, 2000], limits), [-900, 0, 100, 800]);
  assert.equal(moveRectangle(area, [0, 0], limits), area);
  assert.equal(moveRectangle(area, [NaN, 0], limits), area);
  assert.equal(moveRectangle(area, [100, 100], [-100, -100, 100, 100]), area);
  assert.deepEqual(area, [-500, -400, 500, 400]);
});
test('pointer and keyboard movement follow screen directions on rotated maps', () => {
  const area = [-500, -400, 500, 400],
    limits = [-900, -800, 900, 800];
  for (const angle of [0, 90, 180, 270])
    for (const zoom of [0.65, 1, 2.5]) {
      const tf = mapTransform(limits, angle, [640, 480], zoom, [35, -20]);
      const center = rect => tf.worldToScreen([(rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2]);
      const origin = center(area);
      for (const [key, direction] of Object.entries({
        ArrowRight: [1, 0],
        ArrowLeft: [-1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      })) {
        for (const shift of [false, true]) {
          const delta = rectangleKeyDelta(key, shift, 50, tf.scale, tf.screenToWorld);
          const moved = editRectangle(area, 'move', delta, limits);
          const result = center(moved);
          const distance = (shift ? 250 : 50) * tf.scale;
          assert.ok(Math.abs(result[0] - origin[0] - direction[0] * distance) < 1e-6);
          assert.ok(Math.abs(result[1] - origin[1] - direction[1] * distance) < 1e-6);
        }
      }
      const end = [origin[0] + 100 * tf.scale, origin[1] - 100 * tf.scale];
      const worldStart = tf.screenToWorld(origin),
        worldEnd = tf.screenToWorld(end);
      const result = center(moveRectangle(area, [worldEnd[0] - worldStart[0], worldEnd[1] - worldStart[1]], limits));
      assert.ok(Math.hypot(result[0] - end[0], result[1] - end[1]) < 1e-6);
      assert.equal(rectangleKeyDelta('Enter', false, 50, tf.scale, tf.screenToWorld), undefined);
    }
});
test('zone edit preserves order, rejects duplicates and stale edits, and reaches the command', () => {
  const zones = [a, b],
    changed = [-900, 100, -400, 1100];
  const next = replaceCleaningZone(zones, 0, a, changed);
  assert.deepEqual(next, [changed, b]);
  assert.deepEqual(zones, [a, b]);
  assert.equal(next[1], b);
  assert.equal(replaceCleaningZone(zones, 0, a, b), zones);
  assert.equal(replaceCleaningZone(zones, 0, b, changed), zones);
  assert.equal(replaceCleaningZone(zones, 2, a, changed), zones);
  assert.equal(replaceCleaningZone(zones, 0, a, [0, 0, 0, 10]), zones);
  assert.equal(replaceCleaningZone(zones, 0, a, [...a]), zones);
  assert.deepEqual(cleaningZoneCommand(next, '5', 'r1').zones, [changed, b]);
});

test('resize respects the editor minimum for both small demo and physical map units', () => {
  assert.deepEqual(resizeRectangle([0, 0, 50, 50], 2, [-100, 0], [-200, -200, 200, 200], 12), [0, 0, 12, 50]);
  assert.deepEqual(resizeRectangle([0, 0, 300, 300], 2, [-1000, 0], [-500, -500, 500, 500], 102), [0, 0, 102, 300]);
});

// Separate pass counts reuse an ordinary native command only when it means the same thing.
import { directIndependentCommand } from '../apps/web/src/cleaningPassPlan.ts';
test('ordinary native command is reused only for representable counts, never for asymmetric or whole-home plans', () => {
  const target = {
    scope: 'rooms',
    mode: 'both',
    sweep: 2,
    mop: 2,
    mapId: '5',
    mapRevision: 'r',
    rooms: [1, 5],
    zones: [a],
    customized: false,
    geniusActive: false,
  };
  assert.deepEqual(directIndependentCommand(target), {
    kind: 'rooms',
    mapId: '5',
    revision: 'r',
    rooms: [1, 5],
    passes: 2,
    expectedMode: 'both',
  });
  assert.deepEqual(directIndependentCommand({ ...target, scope: 'zone' }), {
    kind: 'zone',
    mapId: '5',
    revision: 'r',
    passes: 2,
    zone: a,
    expectedMode: 'both',
  });
  for (const changes of [
    { mop: 3 },
    { mode: 'sweepThenMop' },
    { scope: 'all' },
    { customized: true },
    { customized: undefined },
    { geniusActive: true },
    { mapRevision: '' },
  ]) {
    assert.equal(directIndependentCommand({ ...target, ...changes }), undefined);
  }
  assert.equal(directIndependentCommand({ ...target, mode: 'sweepThenMop', sweep: 1, mop: 1 }).passes, 1);
});

test('the area around the robot needs a position from after its last movement and keeps clear of restricted areas', () => {
  const floor = { id: '1', revision: 'v1' };
  const view = ({ x = 0, at = 100, noGo = [], ...rest } = {}) => ({
    robot: { geniusActive: false },
    snapshot: { mode: 'sweep', freshness: { robot: 'fresh', progressAt: at } },
    maps: {
      stale: false,
      active: floor,
      drive: {
        ...floor,
        live: { robot: { x, y: 0 } },
        geometry: { current: true, map: { bounds: [-2000, -2000, 2000, 2000], noGo, noMop: [[-100, -100, 100, 100]] } },
      },
    },
    ...rest,
  });
  // The age of a position says nothing about a robot that stands still.
  assert.deepEqual(spotAtRobot(view(), 0), { bounds: [-750, -750, 750, 750], mode: 'sweep' });
  assert.deepEqual(spotAtRobot(view(), 100), { refused: 'cleanNoPosition' });
  assert.deepEqual(spotAtRobot(view({ x: 1800 }), 0).bounds, [1050, -750, 2000, 750]);
  assert.deepEqual(spotAtRobot(view({ x: 2100 }), 0), { refused: 'cleanNoPosition' });
  // Beside a restricted area a smaller square can still fit.
  assert.deepEqual(spotAtRobot(view({ noGo: [[500, -50, 900, 50]] }), 0).bounds, [-450, -450, 450, 450]);
  assert.deepEqual(spotAtRobot(view({ noGo: [[300, -50, 900, 50]] }), 0), { refused: 'cleanRestricted' });
  assert.deepEqual(spotAtRobot(view({ snapshot: { mode: 'mop', freshness: { robot: 'fresh', progressAt: 1 } } }), 0), {
    refused: 'cleanRestricted',
  });
  assert.deepEqual(spotAtRobot(view({ robot: { geniusActive: true } }), 0), { refused: 'cleanGenius' });
  const other = view();
  other.maps.active = { id: '2', revision: 'v1' };
  assert.deepEqual(spotAtRobot(other, 0), { refused: 'cleanNoMap' });
});
