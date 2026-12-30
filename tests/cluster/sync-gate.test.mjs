import assert from 'node:assert/strict';
import { viewRepeat } from '../../platform/cluster/dreame-run-view.mts';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { aircareScheduleMinute } from '../../platform/cluster/aircare-schedules.mts';
import { DreameReplica, reconcileDreame } from '../../platform/cluster/dreame-replica.mts';
import { dreameScope } from '../../platform/cluster/dreame-sync.mts';
import { confirmEvery, confirmProjection, localFingerprint } from '../../platform/cluster/local-change.mts';
import { parseHeads, scopes, SyncGate } from '../../platform/cluster/sync-gate.mts';
import { testWorkspace } from '../workspace.mjs';
import { randomBytes, randomUUID } from 'node:crypto';

const heads = (overrides = {}) => ({ ...Object.fromEntries(scopes.map(scope => [scope, `${scope}-1`])), ...overrides });

test('heads must name every scope as a short string', () => {
  assert.deepEqual(parseHeads(heads()), heads());
  assert.equal(parseHeads({ ...heads(), camera: 5 }), null);
  assert.equal(parseHeads({ ...heads(), camera: 'x'.repeat(200) }), null);
  const { camera, ...missing } = heads();
  assert.equal(parseHeads(missing), null);
  assert.equal(parseHeads(null), null);
});

// Only the clock the gate reads is moved, so no test waits for real minutes.
function clock(t) {
  let now = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  return milliseconds => {
    now += milliseconds;
  };
}

test('without trusted heads every scope is polled at a steady pace and is never called current', t => {
  const pass = clock(t);
  const gate = new SyncGate();
  gate.setPace(5000);
  assert.equal(gate.due('camera'), true);
  gate.started('camera');
  assert.equal(gate.current('camera'), false, 'unknown heads never prove that nothing changed');
  assert.equal(gate.due('camera'), false, 'the same turn does not read twice');
  pass(5000);
  assert.equal(gate.due('camera'), true);
  gate.observe(heads(), 1000);
  gate.started('camera');
  assert.equal(gate.current('camera'), true);
  pass(1001);
  assert.equal(gate.current('camera'), false, 'the proof expires with the heads');
  gate.observe(heads(), 1000);
  assert.equal(gate.current('camera'), true);
  gate.forget();
  assert.equal(gate.current('camera'), false);
});

test('a failing scope backs off up to a minute, and new evidence or a success ends the wait', async t => {
  const pass = clock(t);
  const gate = new SyncGate();
  gate.observe(heads(), Infinity);
  let attempts = 0;
  const outage = async () => {
    attempts++;
    throw new Error('cloud unavailable');
  };
  for (let second = 0; second < 600; second++) {
    if (gate.due('camera')) await assert.rejects(gate.read('camera', outage));
    assert.equal(gate.current('camera'), false);
    pass(1000);
  }
  assert.ok(attempts >= 10 && attempts <= 16, `ten minutes of outage cost ${attempts} requests`);
  gate.ring('camera');
  assert.equal(gate.due('camera'), true, 'an announced change is read at once');
  await gate.read('camera', async () => {});
  assert.equal(gate.current('camera'), true);
  assert.equal(gate.due('camera'), false);
  await gate.read('camera', async () => false);
  assert.equal(gate.due('camera'), true, 'a replica with more to do continues in the next turn');
  assert.equal(gate.current('camera'), false);
});

test('a proven copy keeps a fresh stamp without a request, and only its own home may renew it', async t => {
  const folder = await testWorkspace(t, 'projection-stamp');
  const file = join(folder, 'household-schedules-cloud.json');
  assert.equal(await confirmProjection(file, 'home'), false, 'nothing was synchronized yet');
  const saved = { scope: 'home', revision: 4, items: { a: 1 }, processed: { b: 2 }, readAt: 1000 };
  await fs.writeFile(file, JSON.stringify(saved));
  assert.equal(await confirmProjection(file, 'another home', 0, 9000), false);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), saved);
  assert.equal(await confirmProjection(file, 'home', 1, 9000), true);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { ...saved, rank: 1, readAt: 9000 });
});

test('a repeated bell costs one read, and a computer that slept proves nothing until it asks again', async t => {
  const pass = clock(t);
  const gate = new SyncGate();
  let woken = 0;
  let reads = 0;
  gate.onWake(() => woken++);
  gate.observe(heads(), 150_000);
  const read = () => gate.read('climate', async () => void reads++);
  await read();
  for (let count = 0; count < 20; count++) gate.ring('climate');
  assert.equal(woken, 20, 'the loop decides how soon to turn; the gate only says that something changed');
  while (gate.due('climate')) await read();
  assert.equal(reads, 2);
  // The computer sleeps for an hour. The connection of the bell still looks open to it.
  pass(3_600_000);
  assert.equal(gate.known, false);
  assert.equal(gate.current('climate'), false, 'a copy from before the sleep is not called current');
  assert.equal(gate.due('climate'), true);
  await read();
  assert.equal(gate.current('climate'), false, 'a read alone does not prove that the heads are known');
  gate.observe(heads({ climate: 'climate-2' }), 150_000);
  assert.equal(gate.due('climate'), true, 'what another computer changed meanwhile is read');
  await read();
  assert.equal(gate.current('climate'), true);
});

// Each application refuses data older than its own limit. A slower refresh here once made Dreame
// report a lost ledger every half minute and silently cancelled shared schedules, so the limits are
// read from the applications themselves.
test('every application freshness limit leaves room for at least two refreshes and a slow turn', async () => {
  const root = new URL('../../', import.meta.url);
  const limit = async (path, pattern) => {
    const found = pattern.exec(await fs.readFile(new URL(path, root), 'utf8'));
    assert.ok(found, `the freshness limit moved in ${path}; check it against the refresh pace`);
    return Number(found[1].replaceAll('_', ''));
  };
  const turn = 2500;
  for (const [refresh, path, pattern, unit = 1] of [
    [confirmEvery, 'shared/python/local_home/local_home/shared_rows.py', /^TRUSTED = (\d+)$/m, 1000],
    [confirmEvery, 'apps/aircare/schedules.py', /cloud\.get\("readAt", 0\)\) < (\d+)/],
    [
      viewRepeat,
      'apps/dreame/apps/web/src/robot/robotState.ts',
      /clock - snapshot\.coordinationUpdatedAt\) < ([\d_]+)/,
    ],
    [
      viewRepeat,
      'apps/dreame/services/dreame-engine/src/exclusion_run/release.rs',
      /timestamp\(\)\.abs_diff\(at\) < ([\d_]+)/,
    ],
    [
      viewRepeat,
      'apps/dreame/services/dreame-engine/src/exclusion_run/coordinated.rs',
      /timestamp\(\)\.abs_diff\(at\) < ([\d_]+)/,
    ],
  ])
    assert.ok((await limit(path, pattern)) * unit >= 2 * (refresh + turn), path);
});

test('losing what stood behind the trust shortens it and never extends it', t => {
  const pass = clock(t);
  const gate = new SyncGate();
  gate.observe(heads(), 720_000);
  gate.started('camera');
  pass(1000);
  gate.doubt(performance.now() + 60_000);
  gate.doubt(performance.now() + 90_000);
  pass(59_999);
  assert.equal(gate.current('camera'), true, 'a short break of the connection does not read everything again');
  pass(1);
  assert.equal(gate.current('camera'), false);
  gate.observe(heads(), 720_000);
  gate.doubt(performance.now() - 1);
  assert.equal(gate.known, false, 'a computer that slept trusts nothing until it has asked');
});

test('a changed head, a ring and a local change each make only their own scope due', () => {
  const wakes = [];
  const gate = new SyncGate();
  gate.onWake(() => wakes.push('wake'));
  assert.deepEqual(gate.observe(heads(), 60_000), [], 'the first answer is only a baseline');
  for (const scope of scopes) gate.started(scope);
  assert.ok(scopes.every(scope => !gate.due(scope)));

  assert.deepEqual(gate.observe(heads({ camera: 'camera-2', aircare: 'aircare-2' }), 60_000), ['camera', 'aircare']);
  assert.equal(wakes.length, 1);
  assert.deepEqual(
    scopes.filter(scope => gate.due(scope)),
    ['camera', 'aircare'],
  );
  gate.started('camera');
  gate.started('aircare');
  assert.ok(scopes.every(scope => !gate.due(scope)));

  gate.ring('dreame-run');
  assert.deepEqual(
    scopes.filter(scope => gate.due(scope)),
    ['dreame-run'],
  );
  gate.started('dreame-run');

  gate.local('climate', 'a');
  assert.equal(gate.due('climate'), false, 'the first fingerprint is a baseline');
  gate.local('climate', 'a');
  assert.equal(gate.due('climate'), false);
  gate.local('climate', 'b');
  assert.equal(gate.due('climate'), true);
});

test('a change that lands while a read is running stays due', () => {
  const gate = new SyncGate();
  gate.observe(heads(), 60_000);
  gate.started('camera');
  gate.ring('camera');
  assert.equal(gate.due('camera'), true);
  gate.started('camera');
  gate.ring('camera');
  assert.equal(gate.current('camera'), false);
  assert.equal(gate.due('camera'), true);
});

test('the safety interval re-reads a scope whose head never moved', async () => {
  const gate = new SyncGate();
  gate.observe(heads(), 60_000);
  gate.started('camera');
  assert.equal(gate.due('camera', 20), false);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(gate.due('camera', 20), true);
});

test('local fingerprints change with files and folder entries and not with reads', async t => {
  const root = await testWorkspace(t, 'local-change');
  const names = ['edits.json', 'requests'];
  const empty = await localFingerprint(root, names);
  assert.equal(await localFingerprint(root, names), empty);
  await fs.writeFile(join(root, 'edits.json'), '{}');
  const withEdits = await localFingerprint(root, names);
  assert.notEqual(withEdits, empty);
  await fs.mkdir(join(root, 'requests'));
  const withFolder = await localFingerprint(root, names);
  assert.notEqual(withFolder, withEdits);
  await fs.writeFile(join(root, 'requests', 'a.request.json'), '{}');
  const withRequest = await localFingerprint(root, names);
  assert.notEqual(withRequest, withFolder);
  await fs.rm(join(root, 'requests', 'a.request.json'));
  assert.equal(await localFingerprint(root, names), withFolder);
});

test('an AirCare schedule makes its own minute due and no other', async t => {
  const root = await testWorkspace(t, 'aircare-minute');
  assert.equal(await aircareScheduleMinute(root), false, 'nothing cached yet');
  const schedule = (minute, extra = {}) => ({
    value: {
      device: 'abcdef12',
      model: 'zhimi.airp.mb5',
      name: 'Morning',
      minute,
      days: 127,
      power: true,
      enabled: true,
      ...extra,
    },
    revision: 1,
    last: null,
  });
  // 2026-12-22 06:30:08 in Jerusalem (UTC+2).
  const now = Date.UTC(2026, 11, 22, 4, 30, 8);
  await fs.writeFile(
    join(root, 'aircare-schedule-cloud.json'),
    JSON.stringify({
      items: {
        [randomUUID()]: schedule(6 * 60 + 30),
        [randomUUID()]: schedule(7 * 60, { enabled: false }),
        [randomUUID()]: { value: null, revision: 2, last: null },
      },
    }),
  );
  assert.equal(await aircareScheduleMinute(root, now), true, 'the start of the schedule minute');
  assert.equal(await aircareScheduleMinute(root, now + 12_000), false, 'no computer may start it any more');
  assert.equal(await aircareScheduleMinute(root, now - 60_000), false, 'the minute before');
  assert.equal(await aircareScheduleMinute(root, now - 10_000), true, 'a clock a few seconds behind');
  assert.equal(await aircareScheduleMinute(root, now + 60_000), false, 'the minute after');
  await fs.writeFile(
    join(root, 'aircare-schedule-cloud.json'),
    JSON.stringify({ items: { [randomUUID()]: schedule(7 * 60, { enabled: false }) } }),
  );
  assert.equal(
    await aircareScheduleMinute(root, Date.UTC(2026, 11, 22, 5, 0, 5)),
    false,
    'a disabled schedule never fires',
  );
  await fs.writeFile(join(root, 'aircare-schedule-cloud.json'), 'not json');
  assert.equal(await aircareScheduleMinute(root, now), false);
});

test('a Dreame replica with an unchanged cloud head reuses its saved copy and still publishes local edits', async t => {
  const folder = await testWorkspace(t, 'dreame-quiet');
  const scope = dreameScope('production', randomUUID(), randomUUID(), '42');
  const key = randomBytes(32);
  let reads = 0;
  const cloud = {
    async readDreameShortcuts() {
      reads++;
      return { cursor: 0, head: 0, items: [] };
    },
    async mutateDreameShortcut() {
      throw new Error('nothing to publish');
    },
  };
  const local = {
    generation: 'ab'.repeat(16),
    async read() {
      return [];
    },
    async replace() {},
  };
  await reconcileDreame(folder, scope, key, cloud, local, false);
  assert.equal(reads, 1);
  const current = await reconcileDreame(folder, scope, key, cloud, local, false, 'exclusions', true);
  assert.equal(reads, 1, 'no cloud read while the head is unchanged');
  assert.equal(current.cursor, 0);
  await fs.rm(join(folder, 'cloud.json'));
  await reconcileDreame(folder, scope, key, cloud, local, false, 'exclusions', true);
  assert.equal(reads, 2, 'without a saved copy the cloud is read anyway');
});

test(
  'a computer reads the cloud again after publishing its own shortcut instead of undoing it from the saved copy',
  {
    skip: process.platform !== 'win32',
  },
  async t => {
    const pass = clock(t);
    const root = await testWorkspace(t, 'dreame-own-edit');
    const home = randomUUID(),
      device = randomUUID();
    const gate = new SyncGate();
    gate.observe(heads(), Infinity);
    const rows = [];
    let cursor = 0,
      reads = 0;
    const cloud = {
      async readDreameShortcuts(scope) {
        reads++;
        // Pass presets live under a derived device and stay empty here.
        return scope.device === device
          ? { cursor, head: cursor, items: structuredClone(rows) }
          : { cursor: 0, head: 0, items: [] };
      },
      async mutateDreameShortcut(_scope, { id, value }) {
        rows.push({ id, revision: ++cursor, value });
        return { status: 'applied', revision: cursor };
      },
    };
    const plan = {
      format: 2,
      id: randomUUID(),
      name: 'Fixture',
      mode: 'mop',
      sweepPasses: 1,
      settings: { suction: 'quiet', route: null, water: null, wetness: 16 },
      baseSignature: randomUUID(),
      strategy: 'rooms',
      calibration: {
        revision: 'fixture',
        roomIds: [1, 2],
        tableExclusion: [100, 100, 500, 500],
        marginMm: 100,
        mopPasses: 1,
      },
    };
    let plans = [];
    const local = collection => ({
      generation: 'ab'.repeat(16),
      async read() {
        return collection === 'exclusions' ? plans : [];
      },
      async replace(_expected, desired) {
        if (collection === 'exclusions') plans = desired;
      },
    });
    const replica = new DreameReplica(root);
    t.after(() => replica.close());
    await replica.configure(
      { origin: 'production', home, device, floor: '42', localDevice: randomUUID(), publish: true },
      randomBytes(32).toString('base64url'),
    );
    const turn = async () => {
      await replica.tick(
        () => cloud,
        (_device, _floor, collection) => local(collection),
        gate,
      );
      pass(5001);
    };
    await turn();
    assert.equal(replica.status().state, 'synced');
    plans = [plan];
    // The bell never announces this edit: the computer must not depend on hearing itself.
    for (let index = 0; index < 6; index++) {
      await turn();
      assert.deepEqual(plans, [plan], `the edit survives turn ${index + 1}`);
    }
    assert.equal(replica.status().state, 'synced');
    assert.equal('published' in replica.status(), false);
    const settled = reads;
    for (let index = 0; index < 6; index++) await turn();
    assert.equal(reads, settled, 'once confirmed, the saved copy is enough again');
  },
);
