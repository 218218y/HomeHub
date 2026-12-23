import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LightingPilot } from '../../platform/cluster/lighting-pilot.mts';
import { TransactionManager } from '../../platform/transaction-manager.mts';

test('an enabled Lighting pilot retries a pending claim in its window and never repeats a settled occurrence', async t => {
  const temp = await fs.mkdtemp(join(tmpdir(), 'homehub-lighting-pilot-'));
  t.after(() => fs.rm(temp, { force: true, recursive: true }));
  const deviceId = randomUUID(),
    home = randomUUID(),
    node = randomUUID();
  const vendorRef = '0x23',
    address = '192.168.0.112';
  const credentials = {
    home,
    node,
    origin: 'https://abcdefghijklmnopqrst.supabase.co',
    publishableKey: 'sb_publishable_fixture',
    accessToken:
      'head.' +
      Buffer.from(JSON.stringify({ role: 'authenticated', sub: randomUUID() })).toString('base64url') +
      '.signature',
  };
  let sync = true;
  const context = {
    device: { vendorRef, revision: 7 },
    credentials,
    plan: { catalog: { cursor: 7 }, definitions: { adapter: 'lighting', cursor: 12 } },
  };
  const agent = { lightingContext: id => (sync && id === deviceId ? context : null) };
  let journal = null,
    buildId = 'old';
  const opened = [];
  const transactions = new TransactionManager({ read: async () => journal, active: async () => ({ buildId }) });
  const runtime = async () => {
    await transactions.check('lighting');
    return transactions.blocksRuntime('lighting') ? null : { buildId, executable: async () => buildId };
  };
  let now = Date.parse('2026-01-01T10:00:00.000Z'),
    calls = 0,
    reserved = false;
  const occurrence = now + 3000;
  const operations = [
    {
      deviceId,
      occurrenceUtc: new Date(occurrence).toISOString(),
      dispatchDeadlineUtc: new Date(occurrence + 12000).toISOString(),
      startGraceSeconds: 12,
      action: { main_power: true },
      members: [],
    },
  ];
  const worker = {
    get active() {
      return reserved;
    },
    async inspect(target) {
      assert.equal(target.deviceId, deviceId);
      return false;
    },
    async dispatch(target, actualCredentials, plan) {
      assert.equal(reserved, true);
      assert.equal(target.address, address);
      assert.deepEqual(actualCredentials, credentials);
      assert.deepEqual(plan, {
        occurrenceUtc: new Date(occurrence).toISOString(),
        power: true,
        deviceRevision: 7,
        definitionRevision: 12,
      });
      return ++calls === 1
        ? { outcome: 'notClaimed', occurrenceUtc: null }
        : { outcome: 'verified', occurrenceUtc: new Date(occurrence).toISOString() };
    },
    async close() {
      reserved = false;
    },
  };
  const tools = {
    async open(executable) {
      opened.push(executable);
      reserved = true;
      return worker;
    },
    async preview() {
      return { operations };
    },
  };
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.ok(
      ['plan_readiness', 'report_ready'].some(
        operation => url === credentials.origin + '/rest/v1/rpc/homehub_lighting_power_' + operation,
      ),
    );
    assert.deepEqual(JSON.parse(request.body), {
      p_home: home,
      p_protocol: 1,
      p_node: node,
      p_device: deviceId,
      p_revision: context.device.revision,
      p_version: 2,
    });
    return Response.json('ready');
  });

  const file = join(temp, 'pilot.json');
  const pilot = new LightingPilot(file, agent, runtime, tools);
  await pilot.load();
  assert.equal(pilot.status().state, 'disabled');
  await pilot.tick();
  assert.equal(reserved, false);
  assert.equal((await pilot.enable(deviceId, address)).writeReady, false);
  await pilot.tick();
  assert.equal(pilot.status().writeReady, true);
  assert.equal(calls, 0);
  journal = { invalid: true };
  now += 4000;
  await pilot.tick();
  assert.equal(pilot.status().state, 'maintenance');
  assert.equal(reserved, false);
  assert.equal(calls, 0);
  assert.deepEqual(opened, ['old']);
  journal = null;
  buildId = 'new';
  await pilot.tick();
  assert.deepEqual(opened, ['old', 'new']);
  now += 4000;
  await pilot.tick();
  await pilot.tick();
  assert.equal(calls, 2);
  context.device.revision = 8;
  context.plan.catalog.cursor = 8;
  now += 15000;
  assert.equal(pilot.status().writeReady, false);
  await pilot.tick();
  assert.equal(pilot.status().writeReady, true);
  assert.equal(calls, 2);
  sync = false;
  await pilot.tick();
  assert.equal(pilot.status().writeReady, false);
  assert.equal(pilot.status().state, 'waitingForSync');
  assert.equal(calls, 2);
  await pilot.disable();
  assert.equal(reserved, false);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
});

function deferred() {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
}

async function pilotFixture(t) {
  const temp = await fs.mkdtemp(join(tmpdir(), 'homehub-pilot-lifecycle-'));
  t.after(() => fs.rm(temp, { force: true, recursive: true }));
  const deviceId = randomUUID(),
    home = randomUUID(),
    node = randomUUID();
  const address = '192.168.0.112',
    vendorRef = '0x23';
  const credentials = {
    origin: 'https://abcdefghijklmnopqrst.supabase.co',
    home,
    node,
    publishableKey: 'sb_publishable_fixture',
    accessToken:
      'head.' +
      Buffer.from(JSON.stringify({ role: 'authenticated', sub: randomUUID() })).toString('base64url') +
      '.signature',
  };
  const context = {
    device: { vendorRef, revision: 7 },
    credentials,
    plan: { catalog: { cursor: 7 }, definitions: { adapter: 'lighting', cursor: 12 } },
  };
  const clock = { now: Date.parse('2026-01-01T10:00:00Z') };
  const occurrenceUtc = new Date(clock.now).toISOString();
  const operations = [
    {
      deviceId,
      occurrenceUtc,
      dispatchDeadlineUtc: new Date(clock.now + 55000).toISOString(),
      startGraceSeconds: 12,
      action: { main_power: true },
      members: [],
    },
  ];
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(globalThis, 'fetch', async () => Response.json('ready'));
  let active = false,
    closes = 0,
    dispatches = 0;
  const worker = {
    get active() {
      return active;
    },
    async inspect() {
      return false;
    },
    async dispatch() {
      dispatches++;
      return { outcome: 'verified', occurrenceUtc };
    },
    async close() {
      closes++;
      active = false;
    },
  };
  const tools = {
    async open() {
      active = true;
      return worker;
    },
    async preview() {
      return { operations };
    },
  };
  const runtime = async () => ({ buildId: 'current', executable: async () => 'fixture' });
  const pilot = new LightingPilot(join(temp, 'pilot.json'), { lightingContext: () => context }, runtime, tools);
  t.after(() => pilot.close());
  await pilot.enable(deviceId, address);
  return { pilot, context, clock, tools, worker, occurrenceUtc, closes: () => closes, dispatches: () => dispatches };
}

test('pilot readiness is tied to the current plan and clock, not just a live worker', async t => {
  const f = await pilotFixture(t);
  await f.pilot.tick();
  assert.equal(f.pilot.status().writeReady, true);
  f.context.plan.definitions.cursor++;
  assert.equal(f.pilot.status().writeReady, false);
  await f.pilot.tick();
  assert.equal(f.pilot.status().writeReady, true);
  f.clock.now += 2000;
  assert.equal(f.pilot.status().writeReady, false);
});

test('pilot shutdown drains an issued dispatch before releasing the worker', async t => {
  const f = await pilotFixture(t);
  const entered = deferred(),
    finish = deferred();
  f.worker.dispatch = async () => {
    entered.resolve();
    await finish.promise;
    return { outcome: 'verified', occurrenceUtc: f.occurrenceUtc };
  };
  const tick = f.pilot.tick();
  await entered.promise;
  const closing = f.pilot.close();
  try {
    assert.equal(f.closes(), 0);
    assert.equal(f.pilot.status().writeReady, false);
  } finally {
    finish.resolve();
    await Promise.all([tick, closing]);
  }
  assert.equal(f.closes(), 1);
  assert.equal(f.pilot.status().lastResult.outcome, 'verified');
  await f.pilot.close();
  assert.equal(f.closes(), 1);
});

test('pilot refuses to dispatch a plan produced across a wall clock jump', async t => {
  const f = await pilotFixture(t);
  const preview = f.tools.preview;
  f.tools.preview = async () => {
    f.clock.now += 2000;
    return preview();
  };
  await f.pilot.tick();
  assert.equal(f.dispatches(), 0);
  assert.equal(f.pilot.status().writeReady, false);
  f.tools.preview = preview;
  await f.pilot.tick();
  assert.equal(f.dispatches(), 1);
});

test('pilot does not retry an unconfirmed dispatch in the same occurrence after replanning', async t => {
  const f = await pilotFixture(t);
  let calls = 0;
  f.worker.dispatch = async () => {
    calls++;
    throw new Error('reply lost');
  };
  await f.pilot.tick();
  assert.equal(f.pilot.status().state, 'uncertain');
  f.context.plan.definitions.cursor++;
  await f.pilot.tick();
  assert.equal(calls, 1);
});

test('pilot shutdown during planning fences new dispatches and concurrent ticks', async t => {
  const f = await pilotFixture(t);
  const entered = deferred(),
    finish = deferred();
  const preview = f.tools.preview;
  let previews = 0;
  f.tools.preview = async () => {
    previews++;
    entered.resolve();
    await finish.promise;
    return preview();
  };
  const tick = f.pilot.tick();
  await entered.promise;
  try {
    await f.pilot.tick();
    assert.equal(previews, 1);
    await assert.rejects(f.pilot.disable(), /closing or busy/);
    const closing = f.pilot.close();
    finish.resolve();
    await Promise.all([tick, closing]);
    assert.equal(f.dispatches(), 0);
    assert.equal(f.closes(), 1);
    await f.pilot.tick();
    assert.equal(previews, 1);
  } finally {
    finish.resolve();
    await tick;
  }
});

test('pilot rejects publication of a plan when the definition revision changes during preview', async t => {
  const f = await pilotFixture(t);
  const preview = f.tools.preview;
  f.tools.preview = async () => {
    f.context.plan.definitions.cursor++;
    return preview();
  };
  await f.pilot.tick();
  assert.equal(f.dispatches(), 0);
  assert.equal(f.pilot.status().writeReady, false);
  f.tools.preview = preview;
  await f.pilot.tick();
  assert.equal(f.dispatches(), 1);
});
