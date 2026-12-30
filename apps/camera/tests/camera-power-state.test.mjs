import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { canSwitchPower, createCameraPower, hasCameraSettings } from '../camera-power.mts';
import { DeviceError } from '../device-protocol.mts';
import { cameraPowerKey, cameraPowerState } from '../camera-power-state.mts';

test('a camera that goes on sending while it is off has settings and no switch', () => {
  const camera = model => ({ did: 'camera', group: 'camera', lens: '0', power: true, model });
  const offered = target => [Boolean(canSwitchPower(target)), hasCameraSettings(target)];
  assert.deepEqual(offered(camera('isa.camera.hlc9a')), [false, true]);
  assert.deepEqual(offered(camera('mxiang.camera.c301')), [true, true]);
  assert.deepEqual(offered({ ...camera('isa.camera.hlc9a'), missing: true }), [false, false]);
  assert.deepEqual(offered({ ...camera('isa.camera.hlc9a'), power: false }), [false, false]);
  assert.deepEqual(offered(camera('unknown.camera')), [false, false]);
});

test('power intent survives a restart and both lenses share it within the same account', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homehub-power-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = pathToFileURL(directory + '/');
  const source = { did: 'private-physical-camera', model: 'dual', xiaomiAccount: 'private-account' };
  const main = cameraPowerKey({ ...source, lens: '0' });
  const second = cameraPowerKey({ ...source, lens: '1', host: 'replacement' });
  const other = cameraPowerKey({ ...source, xiaomiAccount: 'another-account' });
  assert.equal(main, second);
  const journal = cameraPowerState(root);
  await Promise.all([journal.set(main, 'verify'), journal.set(other, 'off')]);
  assert.doesNotMatch(await readFile(new URL('camera-power-state.json', root), 'utf8'), /private-|another-account/);
  const reopened = cameraPowerState(root);
  await reopened.load();
  assert.equal(reopened.get(second), 'verify');
  assert.equal(reopened.get(other), 'off');
  await reopened.set(second, undefined);
  assert.equal(reopened.get(main), undefined);
  assert.equal(reopened.get(other), 'off');
});

test('after a restore without history every camera needs its own fresh observation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homehub-power-unknown-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = pathToFileURL(directory + '/');
  await writeFile(new URL('camera-power-unverified.json', root), JSON.stringify({ observed: [] }));
  const first = 'a'.repeat(64),
    second = 'b'.repeat(64);
  const journal = cameraPowerState(root);
  await journal.load();
  assert.equal(journal.get(first), 'verify');
  assert.equal(journal.get(second), 'verify');
  await journal.set(first, undefined);
  assert.equal(journal.get(first), undefined, 'an observed ON settles that camera only');
  assert.equal(journal.get(second), 'verify');
  await journal.set(second, 'off');
  const reopened = cameraPowerState(root);
  await reopened.load();
  assert.equal(reopened.get(first), undefined, 'the observation survives a restart');
  assert.equal(reopened.get(second), 'off');
  assert.equal(reopened.get('c'.repeat(64)), 'verify');
});

test('the unknown-history entry accepts no other meaning', async t => {
  for (const [name, content] of [
    ['camera-power-unverified.json', { observed: 'all' }],
    ['camera-power-unverified.json', { observed: ['not-a-key'] }],
    ['camera-power-unverified.json', { verified: [] }],
    ['camera-power-state.json', { ['a'.repeat(64)]: 'maybe' }],
  ]) {
    const directory = await mkdtemp(join(tmpdir(), 'homehub-power-invalid-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const root = pathToFileURL(directory + '/');
    await writeFile(new URL(name, root), JSON.stringify(content));
    const journal = cameraPowerState(root);
    await journal.load();
    assert.equal(journal.get('b'.repeat(64)), 'verify');
    await assert.rejects(journal.set('b'.repeat(64), undefined), /unavailable/);
  }
});

test('a wall clock set back neither keeps an old power reading nor postpones the next check', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homehub-power-clock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = cameraPowerState(pathToFileURL(directory + '/'));
  let elapsed = 0,
    reads = 0,
    on = true;
  const power = createCameraPower({
    journal,
    now: () => elapsed,
    runTool: async () => {
      reads++;
      return JSON.stringify({ on });
    },
  });
  await power.load();
  const target = {
    did: 'clock-camera',
    group: 'clock',
    xiaomiAccount: 'fixture',
    model: 'isa.camera.hlc7',
    power: true,
  };
  const signal = new AbortController().signal;
  assert.equal((await power.readPower(target, signal)).on, true);
  const wall = Date.now();
  t.mock.method(Date, 'now', () => wall - 3_600_000);
  elapsed = 4000;
  assert.equal((await power.readPower(target, signal)).on, true);
  assert.equal(reads, 1, 'a reading is reused for a few seconds');
  elapsed = 6000;
  on = false;
  assert.equal((await power.readPower(target, signal)).on, false);
  assert.equal(reads, 2);

  power.observeBlocked([target]);
  await new Promise(resolve => setTimeout(resolve, 50));
  elapsed = 40_000;
  on = true;
  power.observeBlocked([target]);
  for (let attempt = 0; attempt < 40 && journal.get(cameraPowerKey(target)); attempt++)
    await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(
    journal.get(cameraPowerKey(target)),
    undefined,
    'the due check ran although the wall clock is an hour behind',
  );
});

const camera = {
  did: 'fixture-camera',
  group: 'physical',
  xiaomiAccount: 'fixture-account',
  model: 'isa.camera.hlc7',
  power: true,
};
const lens = { ...camera, lens: '1' };

async function powerHarness(t, runTool) {
  const directory = await mkdtemp(join(tmpdir(), 'homehub-power-service-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = pathToFileURL(directory + '/');
  const journal = cameraPowerState(root);
  const power = createCameraPower({ journal, runTool });
  await power.load();
  return { power, journal, root };
}

test('power-off admission holds both lenses and a denied or cancelled change never reaches the worker', async t => {
  let calls = 0;
  const { power, journal } = await powerHarness(t, async () => {
    calls++;
  });
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const signal = new AbortController().signal;
  const off = { on: false, expected: true };
  const change = power.changePower(camera, off, signal, async () => {
    entered.resolve();
    await gate.promise;
    throw new DeviceError('cameraInUse', 409);
  });
  const rejected = assert.rejects(change, { message: 'cameraInUse', status: 409 });
  await entered.promise;
  assert.throws(() => power.assertPowered(lens), { message: 'cameraBusy', status: 409 });
  await assert.rejects(power.readPower(lens, signal), { message: 'cameraBusy', status: 409 });
  gate.resolve();
  await rejected;
  power.assertPowered(lens);
  const cancelled = new AbortController();
  await assert.rejects(
    power.changePower(camera, off, cancelled.signal, async () => {
      cancelled.abort();
    }),
    { name: 'AbortError' },
  );
  assert.equal(journal.get(cameraPowerKey(camera)), undefined);
  assert.equal(calls, 0);
});

test('power writes persist uncertainty before send and resolve a lost reply by readback without replay', async t => {
  const calls = [];
  const sent = Promise.withResolvers();
  const lost = Promise.withResolvers();
  const request = new AbortController();
  const off = { on: false, expected: true };
  const { power, root } = await powerHarness(t, async (_target, operation, { powerLab }, signal) => {
    assert.equal(operation, 'cameraPower');
    calls.push(powerLab);
    assert.notEqual(signal, request.signal);
    if (Object.hasOwn(powerLab, 'on')) {
      const disk = cameraPowerState(root);
      await disk.load();
      assert.equal(disk.get(cameraPowerKey(lens)), 'verify');
      sent.resolve(signal);
      return lost.promise;
    }
    return JSON.stringify({ on: false });
  });
  const change = power.changePower(camera, off, request.signal, async () => {});
  const signal = await Promise.race([
    sent.promise,
    change.then(() => {
      throw new Error('expected a write');
    }),
  ]);
  request.abort();
  assert.equal(signal.aborted, false);
  lost.reject(new Error('lost reply'));
  assert.equal((await change).on, false);
  assert.deepEqual(calls, [off, {}]);
  assert.deepEqual(power.capability(lens), { power: true, powerPending: false, poweredOff: true });
  assert.throws(() => power.assertPowered(lens), { message: 'cameraOff', status: 409 });
  const restarted = cameraPowerState(root);
  await restarted.load();
  assert.equal(restarted.get(cameraPowerKey(lens)), 'off');
});
