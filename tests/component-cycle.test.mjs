import assert from 'node:assert/strict';
import test from 'node:test';
import { ComponentCycle } from '../platform/component-cycle.mts';
import { HealthMonitor } from '../platform/health-monitor.mts';
import { Incidents } from '../platform/incidents.mts';
import { OperationCoordinator } from '../platform/operation-coordinator.mts';

const version = { buildId: 'a'.repeat(32), generation: 'b'.repeat(32) };
const ready = { live: true, ready: true, reason: null };

function fixture(changes = {}) {
  const calls = [];
  const groups = new Map();
  const state = { desired: 'running', active: version, previous: null };
  const facts = { alive: true, health: ready, rows: [], blocked: false, portReads: 0, failStart: false, ...changes };
  const monitor = new HealthMonitor();
  const coordinator = new OperationCoordinator(() => false);
  const cycle = new ComponentCycle({
    registry: {},
    components: () => ['lighting', 'camera'],
    groups,
    coordinator,
    incidents: new Incidents(
      (id, action) => calls.push(['failed', id, action]),
      () => {},
    ),
    transactions: { check: async () => false, blocksRuntime: id => id === 'lighting' && facts.blocked },
    monitor,
    async ports() {
      facts.portReads++;
      return facts.rows;
    },
    state: async id => (id === 'lighting' ? state : null),
    async start(id, active) {
      calls.push(['start', id]);
      if (facts.failStart) throw new Error('startupTimeout');
      groups.set(id, { app: {}, active });
    },
    async stop(id) {
      calls.push(['stop', id]);
      groups.delete(id);
    },
    report: async (id, outcome) => calls.push(['event', id, outcome]),
    tools: {
      alive: () => facts.alive,
      async health(id) {
        if (facts.health instanceof Error) throw facts.health;
        calls.push(['health', id]);
        return facts.health;
      },
      heartbeat: async id => void calls.push(['heartbeat', id]),
      recoverEngine: async () => void calls.push(['engine']),
    },
  });
  const tick = async () => {
    calls.length = 0;
    await cycle.tick();
    await coordinator.waitForIdle(5000);
    return calls;
  };
  return { cycle, groups, state, facts, monitor, coordinator, tick };
}

test('an application is started, watched, and stopped when that is what was chosen for it', async () => {
  const { tick, state, groups } = fixture();
  assert.deepEqual(await tick(), [
    ['start', 'lighting'],
    ['event', 'lighting', 'started'],
  ]);
  assert.deepEqual(await tick(), [
    ['health', 'lighting'],
    ['heartbeat', 'lighting'],
  ]);
  groups.get('lighting').active = { ...version, buildId: 'c'.repeat(32) };
  assert.deepEqual(await tick(), [['stop', 'lighting']]);
  await tick();
  state.desired = 'stopped';
  assert.deepEqual(await tick(), [['stop', 'lighting']]);
  assert.deepEqual(await tick(), []);
});

test('a process that ended and a start that failed both wait before the next start', async () => {
  const { tick, facts } = fixture();
  await tick();
  facts.alive = false;
  assert.deepEqual(await tick(), [
    ['stop', 'lighting'],
    ['event', 'lighting', 'processExited'],
  ]);
  assert.deepEqual(await tick(), []);
  const failing = fixture({ failStart: true });
  assert.equal((await failing.tick()).at(-1)[0], 'event');
  assert.deepEqual(await failing.tick(), []);
});

test('unknown port ownership is not a reason to restart an application', async () => {
  const { tick, facts, groups } = fixture();
  await tick();
  facts.rows = null;
  for (let turn = 0; turn < 20; turn++) assert.deepEqual(await tick(), []);
  assert.ok(groups.has('lighting'));
});

test('an unfinished version change stops the application until recovery decides', async () => {
  const { tick, facts } = fixture();
  await tick();
  facts.blocked = true;
  assert.deepEqual(await tick(), [['stop', 'lighting']]);
});

test('the native engine of an application is recovered by what it runs, not by its name', async () => {
  const { tick, groups } = fixture();
  await tick();
  groups.get('lighting').startEngine = async () => {};
  assert.deepEqual(await tick(), [['health', 'lighting'], ['engine'], ['heartbeat', 'lighting']]);
});

test('an owner of the application keeps its health current; only an online backup renews the heartbeat here', async () => {
  for (const [action, expected] of [
    [
      'backup',
      [
        ['health', 'lighting'],
        ['heartbeat', 'lighting'],
      ],
    ],
    ['reconcile', [['health', 'lighting']]],
    ['update', []],
  ]) {
    const { cycle, tick, coordinator } = fixture();
    const calls = await tick();
    calls.length = 0;
    let finish;
    const owner = coordinator.run(['lighting'], action, () => new Promise(resolve => (finish = resolve)));
    await cycle.tick();
    assert.deepEqual(calls, expected, action);
    finish();
    await owner;
  }
});

test('one application whose check fails does not stop the others, and the ports are read once', async () => {
  const { tick, facts, groups } = fixture();
  await tick();
  groups.set('camera', { app: {} });
  facts.portReads = 0;
  facts.health = new Error('unreadable');
  assert.deepEqual(await tick(), [
    ['stop', 'camera'],
    ['failed', 'lighting', 'reconcile'],
  ]);
  assert.equal(facts.portReads, 1);
});
