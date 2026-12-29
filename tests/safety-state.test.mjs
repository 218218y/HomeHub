// What a device was already told must survive updates, rollbacks and restores.
// These tests run the real Platform transition on real directories; only the
// component process is replaced.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { testWorkspace } from './workspace.mjs';
import apps from '../config/apps.json' with { type: 'json' };

const root = fileURLToPath(new URL('..', import.meta.url));
const id = () => crypto.randomUUID().replaceAll('-', '');
const robot = '11111111-1111-4111-8111-111111111111';
const otherRobot = '22222222-2222-4222-8222-222222222222';
const attempt = `voice-attempts/${robot}.json`;
const otherAttempt = `voice-attempts/${otherRobot}.json`;
const interlock = `command-receipts/drive-interlocks/${robot}.json`;
const mark = 'voice-attempts/history-unknown.json';
const record = (device, pack) =>
  JSON.stringify({
    device,
    request: device,
    model: 'fixture',
    pack,
    md5: '0123',
    before: 'EN',
    issued: 1,
    delivery: 'unknown',
  });

async function put(directory, files) {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(dirname(join(directory, name)), { recursive: true });
    await fs.writeFile(join(directory, name), content);
  }
}
const text = (directory, name) =>
  fs.readFile(join(directory, name), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });

test('safety state across Platform data transitions', async t => {
  const workspace = await testWorkspace(t, 'safety-state');
  // Platform paths are fixed when the modules load.
  process.env.HOMEHUB_DATA = join(workspace, 'data');
  process.env.HOMEHUB_INSTALL = join(workspace, 'install');
  await fs.mkdir(join(process.env.HOMEHUB_DATA, 'state'), { recursive: true });
  const { createLifecycle } = await import('../platform/lifecycle.mts');
  const { generation } = await import('../platform/paths.mts');
  const { runtimeRegistry } = await import('../platform/runtime-contract.mts');
  const { snapshotData } = await import('../platform/data.mts');
  const { dataLayout, prepareGeneration } = await import('../platform/data-schema.mts');
  const { withoutDreameToken, restoreWithoutDreameAccount } = await import('../platform/dreame-data.mts');
  const { prepareTransferData } = await import('../platform/transfer-data.mts');

  const registry = runtimeRegistry(apps, {});
  const calls = [];
  const lifecycle = createLifecycle({
    registry,
    runMaintenance: (_ids, _action, task) => task(),
    start: async (_id, _pointer, _record, _config, options) => {
      calls.push(options?.probe ? 'probe' : 'start');
    },
    stop: async () => {
      calls.push('stop');
    },
    isRunning: () => false,
    transactions: { begin: async () => {}, finish: async () => {} },
    healthState: { clearFailure() {}, fail() {} },
  });
  const release = { offlinePreflight: 1, dataSchema: 2, buildId: id(), voiceHold: 1 };
  const olderEngine = { voiceHold: undefined };
  const layout = dataLayout(registry.apps.dreame, 2);
  const pointer = () => ({ buildId: release.buildId, generation: id() });
  async function generationWith(files) {
    const current = pointer();
    const directory = generation('dreame', current.generation);
    await fs.mkdir(directory, { recursive: true });
    await put(directory, files);
    await prepareGeneration(directory, 2, 2);
    return { pointer: current, directory };
  }
  async function transition(old, source, options = {}, engine = {}) {
    const candidate = pointer();
    await lifecycle.transition(
      'dreame',
      old && { active: old.pointer, previous: null, desired: 'stopped' },
      candidate,
      { ...release, ...engine },
      source,
      { desired: 'stopped', ...options },
    );
    return generation('dreame', candidate.generation);
  }

  await t.test('an update keeps unresolved installs for every robot', async () => {
    const active = await generationWith({ [attempt]: record(robot, 'HE'), [otherAttempt]: record(otherRobot, 'FR') });
    const updated = await transition(active, active.directory);
    assert.equal(await text(updated, attempt), record(robot, 'HE'));
    assert.equal(await text(updated, otherAttempt), record(otherRobot, 'FR'));
    assert.equal(await text(updated, mark), null);
  });

  await t.test('a Dreame update carries active and acknowledged notices into the new data generation', async () => {
    const noticePath = `attention/${robot}.json`;
    const notices = JSON.stringify([
      { code: 19, acknowledged: false },
      { code: 12, acknowledged: true },
    ]);
    const active = await generationWith({ [noticePath]: notices });
    assert.equal(await text(await transition(active, active.directory), noticePath), notices);
  });

  await t.test('an unreadable journal record is carried as it is, for the engine to distrust', async () => {
    const active = await generationWith({ [attempt]: '{' });
    assert.equal(await text(await transition(active, active.directory), attempt), '{');
  });

  await t.test('a backup contains the journal and the interlocks', async () => {
    const active = await generationWith({ [attempt]: record(robot, 'HE'), [interlock]: 'open' });
    const backup = join(workspace, 'backup-' + id());
    await snapshotData(withoutDreameToken(layout), active.directory, backup);
    assert.equal(await text(backup, attempt), record(robot, 'HE'));
    assert.equal(await text(backup, interlock), 'open');
  });

  await t.test('a full rollback takes safety state from the active generation', async () => {
    const previous = await generationWith({
      [attempt]: record(robot, 'OLD'),
      [otherAttempt]: record(otherRobot, 'OLD'),
      'room-shortcuts/kept.json': '[]',
    });
    const active = await generationWith({
      [attempt]: record(robot, 'NEW'),
      [interlock]: 'open',
      'room-shortcuts/newer.json': '[]',
    });
    const result = await transition(active, previous.directory);
    assert.equal(await text(result, attempt), record(robot, 'NEW'));
    assert.equal(
      await text(result, otherAttempt),
      null,
      'a record the active generation no longer has must not return',
    );
    assert.equal(await text(result, interlock), 'open');
    assert.equal(
      await text(result, 'room-shortcuts/kept.json'),
      '[]',
      'ordinary data still comes from the rollback source',
    );
    assert.equal(await text(result, 'room-shortcuts/newer.json'), null);
  });

  await t.test('a rollback does not revive an interlock that was settled since', async () => {
    const previous = await generationWith({ [interlock]: 'stale' });
    const active = await generationWith({});
    assert.equal(await text(await transition(active, previous.directory), interlock), null);
  });

  await t.test('restoring a backup taken before the request keeps the request', async () => {
    const backup = join(workspace, 'old-backup-' + id());
    await fs.mkdir(backup);
    await put(backup, { 'room-shortcuts/kept.json': '[]' });
    const active = await generationWith({ [attempt]: record(robot, 'HE') });
    const result = await transition(active, backup, {
      systemRestore: true,
      snapshotSchema: 2,
      prepare: restoreWithoutDreameAccount,
    });
    assert.equal(await text(result, attempt), record(robot, 'HE'));
    assert.equal(await text(result, mark), null);
  });

  await t.test("a transfer never imports the other computer's journal and keeps this one's", async () => {
    const imported = join(workspace, 'transfer-' + id());
    await fs.mkdir(imported);
    await put(imported, { [otherAttempt]: record(otherRobot, 'FR'), [interlock]: 'foreign' });
    const active = await generationWith({ [attempt]: record(robot, 'HE') });
    const result = await transition(active, imported, {
      systemRestore: true,
      snapshotSchema: 2,
      forceStopped: true,
      prepare: target => prepareTransferData('dreame', target),
    });
    assert.equal(await text(result, attempt), record(robot, 'HE'));
    assert.equal(await text(result, otherAttempt), null);
    assert.equal(await text(result, interlock), null);
  });

  await t.test('a restore onto a new installation records that the history is unknown', async () => {
    const backup = join(workspace, 'portable-' + id());
    await fs.mkdir(backup);
    await put(backup, { [attempt]: record(robot, 'HE') });
    const before = Date.now();
    const result = await transition(null, backup, { systemRestore: true, snapshotSchema: 2 });
    assert.equal(await text(result, attempt), record(robot, 'HE'));
    const { since, ...rest } = JSON.parse(await text(result, mark));
    assert.deepEqual(rest, {});
    assert.ok(since >= before && since <= Date.now());
  });

  await t.test('an unreadable active generation stops an ordinary restore before it publishes', async () => {
    const backup = join(workspace, 'backup-' + id());
    await fs.mkdir(backup);
    const missing = { pointer: pointer() };
    calls.length = 0;
    await assert.rejects(transition(missing, backup, { systemRestore: true, snapshotSchema: 2 }));
    assert.ok(!calls.includes('probe'), 'the candidate must not reach preflight');
  });

  await t.test('disaster recovery from an unreadable generation records that the history is unknown', async () => {
    const backup = join(workspace, 'backup-' + id());
    await fs.mkdir(backup);
    const result = await transition({ pointer: pointer() }, backup, {
      systemRestore: true,
      snapshotSchema: 2,
      activeMayBeUnreadable: true,
    });
    assert.ok(Number.isSafeInteger(JSON.parse(await text(result, mark)).since));
  });

  const exclusionRun = robotId => `command-receipts/exclusion-runs/${robotId}.json`;
  const unreconciled = robotId => `command-receipts/unreconciled-exclusion-runs/${robotId}.json`;
  const run = (phase, extra = {}) => JSON.stringify({ phase, updated: 1, ...extra });

  await t.test('an unfinished exclusion from a backup is not left for automatic map recovery', async () => {
    const backup = join(workspace, 'backup-' + id());
    await put(backup, {
      [exclusionRun(robot)]: run('cleaning'),
      [exclusionRun(otherRobot)]: run('held'),
      [interlock]: 'held',
    });
    const target = await transition(null, backup, { systemRestore: true, snapshotSchema: 2 });
    assert.equal(await text(target, exclusionRun(robot)), null);
    assert.equal(await text(target, unreconciled(robot)), run('cleaning'), 'the record is kept for review');
    assert.equal(await text(target, exclusionRun(otherRobot)), run('held'), 'a held zone waits for the user already');
    assert.equal(await text(target, interlock), 'held', 'a historical motion hold still holds');
  });

  await t.test('a coordinated or unreadable exclusion record is left for the engine to refuse', async () => {
    const backup = join(workspace, 'backup-' + id());
    const coordinated = run('cleaning', { coordinated: { run: robot, stage: 0 } });
    await put(backup, { [exclusionRun(robot)]: coordinated, [exclusionRun(otherRobot)]: '{' });
    const target = await transition(null, backup, { systemRestore: true, snapshotSchema: 2 });
    assert.equal(await text(target, exclusionRun(robot)), coordinated);
    assert.equal(await text(target, exclusionRun(otherRobot)), '{');
  });

  await t.test('an unfinished exclusion that this computer still knows about is carried unchanged', async () => {
    const active = await generationWith({ [exclusionRun(robot)]: run('cleaning') });
    const backup = join(workspace, 'backup-' + id());
    await fs.mkdir(backup, { recursive: true });
    const target = await transition(active, backup, { systemRestore: true, snapshotSchema: 2 });
    assert.equal(await text(target, exclusionRun(robot)), run('cleaning'));
    assert.equal(await text(target, unreconciled(robot)), null);
  });

  const request = (delivery, age) =>
    JSON.stringify({
      device: robot,
      request: robot,
      model: 'fixture',
      pack: 'HE',
      md5: '0123',
      before: 'EN',
      issued: Date.now() - age,
      delivery,
    });
  for (const delivery of ['sending', 'accepted', 'unknown']) {
    await t.test(`a rollback to an engine without voice holds waits for a recent ${delivery} install`, async () => {
      const active = await generationWith({ [attempt]: request(delivery, 60_000) });
      await assert.rejects(transition(active, active.directory, {}, olderEngine), /voice pack/);
      await transition(active, active.directory);
    });
  }
  for (const [name, content] of [
    ['verified', request('verified', 60_000)],
    ['rejected', request('rejected', 60_000)],
    ['old', request('unknown', 11 * 60_000)],
  ]) {
    await t.test(`a rollback to an engine without voice holds is allowed after a ${name} install`, async () => {
      const active = await generationWith({ [attempt]: content });
      await transition(active, active.directory, {}, olderEngine);
    });
  }
  await t.test('an unreadable install record keeps the older engine out', async () => {
    const active = await generationWith({ [attempt]: '{' });
    await assert.rejects(transition(active, active.directory, {}, olderEngine), /voice pack/);
  });
  await t.test('a recent restore without history keeps the older engine out of a rollback', async () => {
    const active = await generationWith({ [mark]: JSON.stringify({ since: Date.now() - 1000 }) });
    await assert.rejects(transition(active, active.directory, {}, olderEngine), /voice pack/);
  });
  await t.test('restoring an older build onto a new computer is not blocked by its own marker', async () => {
    const backup = join(workspace, 'backup-' + id());
    await fs.mkdir(backup, { recursive: true });
    const target = await transition(null, backup, { systemRestore: true, snapshotSchema: 2 }, olderEngine);
    assert.ok(await text(target, mark));
  });

  const power = 'camera-power-state.json';
  for (const [name, seed, source] of [
    ['a new installation', { [power]: JSON.stringify({ ['a'.repeat(64)]: 'off' }) }, () => ({ active: null })],
    ['a backup with no journal', {}, () => ({ active: null })],
    [
      'an unreadable active generation',
      {},
      () => ({ active: join(workspace, 'missing-' + id()), mayBeUnreadable: true }),
    ],
  ]) {
    await t.test(`Camera power history is unknown after a restore from ${name}`, async () => {
      const { carrySafetyState } = await import('../platform/safety-state.mts');
      const target = join(workspace, 'camera-' + id());
      await fs.mkdir(target, { recursive: true });
      await put(target, seed);
      await carrySafetyState('camera', target, source());
      assert.deepEqual(JSON.parse(await text(target, power)), {}, 'a historical OFF is not evidence either');
      assert.deepEqual(JSON.parse(await text(target, 'camera-power-unverified.json')), { observed: [] });
    });
  }

  await t.test('the Camera power journal and label acknowledgements are part of updates and backups', async () => {
    const source = join(workspace, 'camera-' + id());
    const target = join(workspace, 'camera-copy-' + id());
    const journal = JSON.stringify({ ['a'.repeat(64)]: 'verify' });
    const projection = '{"format":1,"scope":"test-home","items":{},"processed":{}}';
    await fs.mkdir(source);
    await put(source, {
      'go2rtc.yaml': 'streams: {}\n',
      'camera-power-state.json': journal,
      'camera-catalog-cache.json': '{}',
      'camera-presentation-cloud.json': projection,
    });
    await snapshotData(dataLayout(registry.apps.camera, 1), source, target);
    assert.equal(await text(target, 'camera-power-state.json'), journal);
    assert.equal(await text(target, 'camera-presentation-cloud.json'), projection);
    assert.equal(await text(target, 'camera-catalog-cache.json'), null);
  });
});

// A new file in a component's data directory is lost on the next update unless it
// is declared persistent. This makes adding one a decision instead of an accident.
test('every data entry a component names is classified against the storage contract', async () => {
  const contracts = {
    dreame: {
      persistent: [
        'session.dpapi',
        'device',
        'default-device.json',
        'default-device-cloud.json',
        'command-receipts',
        'map-views',
        'route-choices',
        'room-shortcuts',
        'living-kitchen',
        'voice-attempts',
        'shortcut-aliases',
        'shortcut-alias-sync',
        'attention',
      ],
      // Recreated by the running process; meaningless in another generation.
      runtime: ['bridge.lock', 'supervisor-heartbeat'],
      sources: await files(join(root, 'apps/dreame/services/dreame-engine/src'), /\.rs$/, true),
      pattern: /\b(?:data_dir|data|root)\s*\.join\(\s*"([^"]+)"\s*\)/g,
    },
    camera: {
      persistent: [
        'camera-addresses.json',
        'camera-address-recovery.json',
        'camera-presentation.json',
        'camera-presentation-cloud.json',
        'camera-power-state.json',
        'camera-power-unverified.json',
        'camera-xiaomi.dpapi',
      ],
      // Rebuilt from the cameras, or (recordings) placed by Platform outside the generation.
      runtime: ['camera-catalog-cache.json', 'recording-catalog-cache.json', 'archive-cache/', 'live-recordings/'],
      sources: await files(join(root, 'apps/camera'), /\.m[jt]s$/, false),
      pattern: /new URL\(\s*'([^']+)'\s*,\s*(?:dataDirectory|directory|location)\s*\)/g,
    },
  };
  for (const [component, { persistent, runtime, sources, pattern }] of Object.entries(contracts)) {
    const found = new Set();
    for (const path of sources) {
      for (const match of (await fs.readFile(path, 'utf8')).matchAll(pattern)) found.add(match[1]);
    }
    assert.deepEqual(
      [...found].sort(),
      [...persistent, ...runtime].sort(),
      `${component}: a data entry was added or removed. Classify it here, and in config/apps.json if it must survive an update.`,
    );
    for (const name of persistent) {
      assert.ok(apps.apps[component].persistent.includes(name), `${component}: ${name} is not persisted by Platform`);
    }
    for (const name of runtime) assert.ok(!apps.apps[component].persistent.includes(name.replace(/\/$/, '')));
  }
  const { safetyStateNames } = await import('../platform/safety-state.mts');
  for (const component of ['camera', 'dreame']) {
    for (const name of safetyStateNames(component)) assert.ok(apps.apps[component].persistent.includes(name), name);
  }
});

async function files(directory, pattern, recursive) {
  const entries = await fs.readdir(directory, { withFileTypes: true, recursive });
  return entries
    .filter(entry => entry.isFile() && pattern.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name));
}
