import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { DreameHistoryWorker, dreameRunAccess } from '../../platform/cluster/dreame-history-run.mts';
import { testWorkspace } from '../workspace.mjs';

const device = '00000000-0000-5000-8000-000000000018';
const unit = 'd'.repeat(64);
const plan = {
  format: 2, id: randomUUID(), name: 'Synthetic living rooms', mode: 'mop', sweepPasses: 1,
  settings: { suction: null, route: null, water: null, wetness: null }, baseSignature: randomUUID(), strategy: null,
  calibration: { revision: 'fixture-map', roomIds: [1, 6], tableExclusion: [120, 340, 600, 730], marginMm: 0, mopPasses: 2 },
};
const deadline = future => new Date(Date.now() + (future ? 15000 : -1)).toISOString();

async function scenario(t) {
  const folder = await testWorkspace(t, 'dreame-history-run');
  const scope = { origin: 'https://fixture.invalid', home: randomUUID(), device, floor: '5' };
  const syncKey = randomBytes(32);
  const begins = [], motion = [], history = new Set(), stops = [];
  let row = null;
  const makeNode = async role => {
    const node = randomUUID();
    const worker = new DreameHistoryWorker(join(folder, node + '.json'));
    const access = dreameRunAccess(scope, randomUUID(), syncKey);
    let local = null;
    let grant = null;
    const api = { async dreameHistoryRun(id, input) {
      assert.equal(id, device);
      const { operation, runId, epoch, version, checkpoint, total, executor, permit, event } = input;
      if (operation === 'read') return row && (runId ? runId === row.runId : !['complete', 'cancelled'].includes(row.state))
        ? { ...row, permit: null } : null;
      if (operation === 'prepare') {
        assert.equal(row, null);
        row = { runId, checkpoint, total, owner: node, preferred: executor, dispatcher: null, permit: null, stage: 0,
          epoch: 1, version: 1, leaseUntil: deadline(false), state: 'ready', pendingHistory: null, lastHistory: null };
        return { ...row };
      }
      assert.deepEqual([runId, epoch, version], [row.runId, row.epoch, row.version]);
      switch (operation) {
        case 'claim':
          assert.ok(Date.parse(row.leaseUntil) <= Date.now());
          row.owner = node;
          row.epoch++;
          row.leaseUntil = deadline(true);
          if (row.state === 'dispatching') row.state = 'review';
          break;
        case 'renew':
          assert.equal(node, row.owner);
          row.leaseUntil = deadline(true);
          return { ...row, permit: null };
        case 'begin':
          assert.equal(row.state, 'ready');
          assert.equal(node, row.owner);
          row.state = 'dispatching';
          row.dispatcher = node;
          row.permit = randomUUID();
          begins.push({ node, stage: row.stage });
          break;
        case 'witness':
        case 'late_witness':
          assert.equal(node, row.dispatcher);
          assert.equal(permit, row.permit);
          assert.ok(history.has(event));
          row.pendingHistory = event;
          break;
        case 'confirm':
          assert.equal(event, row.pendingHistory);
          assert.equal(node, row.owner);
          row.lastHistory = event;
          row.pendingHistory = null;
          row.state = ++row.stage === row.total ? 'complete' : 'ready';
          break;
        case 'cancel':
          row.state = row.state === 'ready' ? 'cancelled' : 'cancel_review';
          break;
        case 'stopped':
          assert.equal(row.state, 'cancel_review');
          row.state = 'cancelled';
          break;
        default: assert.fail(`Unexpected operation ${operation}`);
      }
      row.version++;
      return { ...row, permit: operation === 'begin' ? row.permit : null };
    } };
    const bridge = {
      generation: randomUUID(),
      async arm() { return { armed: true }; },
      async plans() { return [plan]; },
      async identity() { return unit; },
      async grant(link) { grant = link; },
      async stage(link, saved) {
        assert.deepEqual(link, grant);
        assert.deepEqual(saved, plan);
        motion.push({ node, stage: link.stage });
        local = { link, phase: 'running' };
      },
      async receipt() { return local; },
      async verify(run, hash) { return run === row.runId && history.has(hash); },
      async stop(run, stage) { stops.push([run, stage]); return true; },
    };
    const context = { node, api, access, bridge };
    await worker.command(context, 'enable', role);
    t.after(() => worker.close());
    return {
      worker, context, node, tick: () => worker.tick(context),
      close: () => worker.close(),
      finish(event) { history.add(event); local = { ...local, phase: 'completed', evidence: event }; },
    };
  };
  return { makeNode, begins, motion, history, stops, expire: () => { row.leaseUntil = deadline(false); } };
}

test('a sleeping controller is unnecessary after enqueue and the executor follows verified history', async t => {
  const { makeNode, motion, history } = await scenario(t);
  const a = await makeNode('controller');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, b.node);
  await a.close();
  await b.tick();
  await b.tick();
  assert.deepEqual(motion, [{ node: b.node, stage: 0 }]);
  b.finish('a'.repeat(64));
  await b.tick();
  assert.equal(b.worker.status().run.completionRecorded, true);
  history.clear();
  await b.tick();
  assert.equal(motion.length, 1);
  history.add('a'.repeat(64));
  await b.tick();
  await b.tick();
  assert.deepEqual(motion, [{ node: b.node, stage: 0 }, { node: b.node, stage: 1 }]);
});

test('a successor confirms the exact shared witness after a crash and never repeats the stage', async t => {
  const { makeNode, motion, expire } = await scenario(t);
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await a.tick();
  await a.tick();
  a.finish('b'.repeat(64));
  await a.tick();
  await a.close();
  expire();
  await b.tick();
  assert.equal(b.worker.status().run.state, 'review');
  await b.tick();
  await b.tick();
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }, { node: b.node, stage: 1 }]);
});

test('an interrupted stage with no witness stays in review and cancellation stays sticky', async t => {
  const { makeNode, motion, expire, history, stops } = await scenario(t);
  const controller = await makeNode('controller');
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  const queued = await controller.worker.command(controller.context, 'start', plan.id, a.node);
  await a.tick();
  await a.tick();
  await a.close();
  expire();
  history.add('c'.repeat(64));
  await b.tick();
  await b.tick();
  assert.equal(b.worker.status().run.state, 'review');
  assert.equal(b.worker.status().run.stage, 0);
  await controller.worker.command(controller.context, 'cancel', queued.run.id);
  await b.tick();
  assert.equal(b.worker.status().run.state, 'cancel_review');
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(stops, []);
});
