import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { DreameHistoryWorker } from '../../platform/cluster/dreame-history-run.mts';
import { dreameRunEndpoint } from '../../platform/cluster/dreame-run-endpoint.mts';
import { mapHoldPlan, planProgram, dreameRunAccess } from '../../platform/cluster/dreame-run-protocol.mts';
import { ControlPlane } from '../../platform/cluster/control-plane.mts';
import { readSafety, scopes, SyncGate } from '../../platform/cluster/sync-gate.mts';
import { RunLedger } from '../../platform/cluster/dreame-run-ledger.mts';
import { testWorkspace } from '../workspace.mjs';
import { homeSettings } from '../../platform/home-settings.mts';

const device = '00000000-0000-5000-8000-000000000018';
const unit = 'd'.repeat(64);
const plan = {
  format: 2,
  id: randomUUID(),
  name: 'Synthetic living rooms',
  mode: 'mop',
  sweepPasses: 1,
  settings: { suction: null, route: null, water: null, wetness: null },
  baseSignature: randomUUID(),
  strategy: null,
  calibration: {
    revision: 'fixture-map',
    roomIds: [1, 6],
    tableExclusion: [120, 340, 600, 730],
    marginMm: 0,
    mopPasses: 2,
  },
};
const selection = () => ({
  request: randomUUID(),
  engine: randomUUID(),
  shortcutId: 32,
  stages: 2,
  revision: 'a'.repeat(64),
  baseRevision: 'fixture-map',
  expires: Date.now() + 150000,
});
const deadline = future => new Date(Date.now() + (future ? 15000 : -1)).toISOString();

test('a timed-out ledger read cannot masquerade as no run', async () => {
  const events = [];
  let timedOut = true;
  const ledger = new RunLedger(async (_context, transition) => {
    events.push(transition.event);
    if (timedOut) throw new DOMException('Cloud deadline', 'TimeoutError');
    return null;
  });
  const context = { access: { scope: { device } } };
  await assert.rejects(ledger.readActive(context), { name: 'TimeoutError' });
  assert.deepEqual(events, ['native-hold-v3']);
  timedOut = false;
  assert.equal(await ledger.readActive(context), null);
  assert.deepEqual(events, ['native-hold-v3', 'native-hold-v3']);
});

async function scenario(
  t,
  {
    canRestore = false,
    cleanupReplies = [],
    regularPlan = null,
    backupStop = false,
    loseStopReply = null,
    extendedPlan = null,
    sharedStageIntent = false,
    observeSuccessor = false,
    station = false,
    mapHold = false,
    areaPlanner = false,
  } = {},
) {
  const folder = await testWorkspace(t, 'dreame-history-run');
  const scope = { origin: 'https://fixture.invalid', home: randomUUID(), device, floor: '5' };
  const syncKey = randomBytes(32);
  const begins = [],
    motion = [],
    history = new Set(),
    stops = [],
    prepares = [],
    cleanups = [],
    backupWrites = [],
    ready = new Map();
  const mapWrites = [];
  let position = 'original';
  let row = null;
  let legacyActive = false;
  let loseDisarm = false;
  let losePrepare = false;
  let cleanupPermit = null;
  let backupStopPermit = null;
  let backupCommitted = false;
  let backupExpired = false;
  let backupIdle = false;
  let backupVerified = false;
  let extendedExecutor = null;
  let extendedReady = false;
  let stationCycleObserved = false;
  let cloudDown = false;
  let robot = unit;
  // The engine's answer for a stage it would not start: { reason, permanent } or null.
  let refuseStages = null;
  let refused = null;
  let serverOffset = 0;
  const state = (withPermit = false) => ({
    cleanupPermit: null,
    cleanupUntil: null,
    ...row,
    permit: withPermit ? row.permit : null,
    serverNow: new Date(Date.now() + serverOffset).toISOString(),
    candidate: ready.has(row.preferred) ? row.preferred : ([...ready.keys()].sort()[0] ?? null),
    ...(sharedStageIntent ? { controlIntentProtocol: 1, stageIntentProtocol: 1 } : {}),
    ...(observeSuccessor ? { stageObservationProtocol: 1 } : {}),
    ...(station ? { stationProgressProtocol: 1 } : {}),
    ...(mapHold ? { mapHoldProtocol: 1, mapHold: true, mapHeld: row.mapHeld === true } : {}),
  });
  const makeNode = async role => {
    const node = randomUUID();
    const file = join(folder, node + '.json');
    const worker = new DreameHistoryWorker(file);
    const access = dreameRunAccess(scope, randomUUID(), syncKey);
    const engine = randomUUID();
    let local = null;
    let grant = null;
    let pendingBrowser = null;
    let decideBrowser;
    const cloud = {
      async dreameExtendedExecutor() {
        return extendedExecutor;
      },
      async dreameReadyExtendedExecutor() {
        return extendedReady ? extendedExecutor : null;
      },
      async dreameMapHoldExecutor() {
        return mapHold ? extendedExecutor : null;
      },
      async dreameRecordStageIntent(id, fence, permit, generation, digest, envelope) {
        assert.equal(id, device);
        assert.deepEqual(
          [fence.runId, fence.epoch, fence.version, permit, generation],
          [row.runId, row.epoch, row.version, row.permit, engine],
        );
        assert.ok(!motion.some(entry => entry.stage === row.stage), 'the fake robot must wait for the cloud baseline');
        assert.equal('historyBefore' in envelope, false);
        row.stageIntent = envelope;
        row.stageIntentDigest = digest;
        row.stageIntentAt = new Date().toISOString();
      },
      async dreameStageObservation(id, fence, permit, generation, digest, observation) {
        assert.equal(id, device);
        assert.deepEqual(
          [fence.runId, fence.epoch, fence.version, permit, generation, digest],
          [row.runId, row.epoch, row.version, row.permit, engine, row.stageIntentDigest],
        );
        if ('witness' in observation) {
          assert.equal(node, row.dispatcher);
          assert.equal(row.state, 'dispatching');
          row.stageWitness = observation.witness;
        } else {
          assert.equal(node, row.owner);
          assert.equal(row.state, 'review');
          assert.ok(history.has(observation.endEvent));
          row.observedEnd = observation.endEvent;
        }
        return true;
      },
      async dreameStationProgress(id, fence, permit, generation, digest, event, verified) {
        assert.equal(id, device);
        assert.deepEqual(
          [fence.runId, fence.epoch, fence.version, permit, generation, digest],
          [row.runId, row.epoch, row.version, row.permit, engine, row.stageIntentDigest],
        );
        assert.equal(node, row.owner);
        assert.ok(history.has(event));
        row.stationCleaningEnd = event;
        if (verified) {
          assert.equal(stationCycleObserved, true);
          row.stationVerified = true;
          row.observedEnd = event;
        }
        return true;
      },
      async dreameStopDispatch(id, fence, boot, action, permit) {
        assert.equal(id, device);
        assert.equal(fence.runId, row.runId);
        assert.equal(boot, engine);
        assert.equal(row.state, 'cancel_review');
        const receipt = () => ({
          permit: backupStopPermit,
          stage: row.stage,
          expiresAt: deadline(true),
          serverNow: new Date().toISOString(),
        });
        if (action === 'reserve' && (!backupStopPermit || (backupExpired && !backupCommitted))) {
          backupStopPermit = randomUUID();
          backupExpired = false;
          if (loseStopReply === 'reserve') {
            loseStopReply = null;
            throw Error('lost reservation response');
          }
          return receipt();
        }
        if (action === 'commit' && permit === backupStopPermit && !backupExpired && !backupCommitted) {
          if (loseStopReply === 'beforeCommit') {
            loseStopReply = null;
            throw Error('commit request did not reach the database');
          }
          backupCommitted = true;
          if (loseStopReply === 'commit') {
            loseStopReply = null;
            throw Error('lost commit response');
          }
          return receipt();
        }
        if (action === 'commit_status' && permit === backupStopPermit && !backupExpired && backupCommitted) {
          assert.deepEqual(backupWrites, [], 'the lookup is only for an unsent command');
          return receipt();
        }
        if (action === 'finish' && permit === backupStopPermit && backupIdle) {
          if (loseStopReply === 'finish') {
            loseStopReply = null;
            throw Error('lost Stop receipt');
          }
          row.backupStopVerified = backupVerified = true;
        }
        if (action === 'observe_idle' && backupExpired && backupIdle) row.backupStopVerified = backupVerified = true;
        return action === 'finish' || action === 'observe_idle' ? backupVerified : null;
      },
      async dreameActiveRun(id) {
        assert.equal(id, device);
        return legacyActive || (row && !['complete', 'cancelled'].includes(row.state)) ? { state: 'ready' } : null;
      },
      async dreameHistoryRun(id, input) {
        assert.equal(id, device);
        const { operation, runId, epoch, version, checkpoint, total, executor, permit, event, generation, recovery } =
          input;
        if (operation === 'shortcut_capability') return { protocol: 2, executor: extendedExecutor };
        if (operation === 'area_capability')
          return { protocol: 1, executor: areaPlanner && extendedReady ? extendedExecutor : null };
        if (operation === 'presence') {
          ready.set(node, generation);
          return null;
        }
        if (operation === 'unavailable') {
          ready.delete(node);
          return null;
        }
        if (operation === 'read')
          return row && (runId ? runId === row.runId : !['complete', 'cancelled'].includes(row.state)) ? state() : null;
        if (
          operation === 'prepare' ||
          operation === 'prepare_regular_rooms' ||
          operation === 'prepare_regular_plan' ||
          operation === 'prepare_regular_area' ||
          operation === 'prepare_hold' ||
          operation === 'prepare_shortcut_hold'
        ) {
          assert.equal(row, null);
          prepares.push(input);
          row = {
            runId,
            checkpoint,
            total,
            owner: node,
            preferred: executor,
            dispatcher: null,
            permit: null,
            stage: 0,
            epoch: 1,
            version: 1,
            leaseUntil: deadline(false),
            state: 'ready',
            pendingHistory: null,
            lastHistory: null,
            generation: null,
            recovery: null,
            observedEnd: null,
          };
          if (operation === 'prepare_shortcut_hold') {
            row.shortcutRequest = permit;
            row.shortcutAdmitted = null;
            row.shortcutHeld = null;
          }
          if (losePrepare) {
            losePrepare = false;
            throw new Error('lost response after prepare committed');
          }
          return state();
        }
        assert.deepEqual([runId, epoch, version], [row.runId, row.epoch, row.version]);
        switch (operation) {
          case 'claim':
            assert.ok(Date.parse(row.leaseUntil) <= Date.now());
            row.owner = node;
            row.generation = generation;
            row.epoch++;
            row.leaseUntil = deadline(true);
            if (row.state === 'dispatching') row.state = 'review';
            break;
          case 'renew':
            assert.equal(node, row.owner);
            row.leaseUntil = deadline(true);
            return state();
          case 'release':
            assert.equal(node, row.owner);
            assert.equal(row.state, 'ready');
            assert.ok(row.stage > 0 && row.lastHistory);
            row.leaseUntil = deadline(false);
            row.boundarySuccessor = null;
            break;
          case 'begin':
            assert.equal(row.state, 'ready');
            assert.equal(node, row.owner);
            row.state = 'dispatching';
            row.dispatcher = node;
            row.permit = randomUUID();
            row.leaseUntil = deadline(true);
            row.recovery = null;
            row.observedEnd = null;
            row.stageIntent = null;
            row.stageIntentDigest = null;
            row.stageWitness = null;
            row.stationCleaningEnd = null;
            row.stationVerified = false;
            begins.push({ node, stage: row.stage });
            break;
          case 'checkpoint':
            assert.equal(permit, row.permit);
            assert.equal(row.owner, node);
            row.recovery = recovery;
            return state();
          case 'confirm_hold':
            assert.equal(node, row.owner);
            assert.equal(permit, row.permit);
            assert.equal(position, 'temporary');
            assert.ok(['review', 'dispatching'].includes(row.state));
            row.mapHeld = true;
            if (row.shortcutRequest) row.shortcutHeld = new Date().toISOString();
            row.state = 'review';
            row.leaseUntil = deadline(false);
            break;
          case 'observe_completion':
            assert.ok(row.recovery);
            assert.ok(history.has(event));
            row.observedEnd = event;
            return state();
          case 'observe_late_completion':
            assert.equal(node, row.dispatcher);
            assert.equal(permit, row.permit);
            assert.equal(row.state, 'review');
            assert.ok(row.recovery && history.has(event));
            row.observedEnd = event;
            return state();
          case 'witness':
          case 'late_witness':
            assert.equal(node, row.dispatcher);
            assert.equal(permit, row.permit);
            assert.ok(history.has(event));
            assert.equal(row.observedEnd, event);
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
            if (mapHold) row.leaseUntil = deadline(false);
            break;
          case 'expire_shortcut_hold':
            assert.ok(row.shortcutRequest);
            if (row.shortcutAdmitted) return null;
            row.state = row.state === 'ready' ? 'cancelled' : 'cancel_review';
            row.leaseUntil = deadline(false);
            serverOffset = 0;
            break;
          case 'abandon':
            assert.equal(node, row.owner);
            assert.equal(permit, row.permit);
            assert.equal(row.state, 'dispatching');
            row.state = 'review';
            break;
          case 'stopped':
            assert.equal(row.state, 'cancel_review');
            row.state = 'cancelled';
            break;
          case 'requeue_unstarted':
            assert.equal(node, row.owner);
            assert.ok(['review', 'cancel_review'].includes(row.state));
            assert.equal(row.recovery, null);
            row.state = row.state === 'cancel_review' ? 'cancelled' : 'ready';
            row.permit = null;
            row.dispatcher = null;
            break;
          case 'cleanup':
            assert.equal(row.owner, node);
            assert.ok(row.recovery);
            if (!canRestore || (backupStopPermit && !backupExpired && !backupVerified)) return state();
            cleanupPermit = randomUUID();
            return { ...state(), cleanupPermit, cleanupUntil: new Date(Date.now() + 9000).toISOString() };
          case 'cleanup_done':
            assert.equal(permit, cleanupPermit);
            if (row.state === 'cancel_review') row.state = 'cancelled';
            else {
              assert.equal(event, row.observedEnd);
              row.lastHistory = event;
              row.state = ++row.stage === row.total ? 'complete' : 'ready';
            }
            break;
          default:
            assert.fail(`Unexpected operation ${operation}`);
        }
        row.version++;
        return state(operation === 'begin');
      },
    };
    // An outage fails every cloud call before it reaches the database.
    const api = Object.fromEntries(
      Object.entries(cloud).map(([name, call]) => [
        name,
        async (...args) => {
          if (cloudDown) throw new Error('cloud unavailable');
          return call(...args);
        },
      ]),
    );
    const bridge = {
      generation: randomUUID(),
      async pendingManual() {
        return pendingBrowser;
      },
      async decideManual(id, expires, outcome) {
        assert.equal(id, pendingBrowser?.request);
        assert.equal(expires, null);
        pendingBrowser = null;
        decideBrowser?.(outcome);
      },
      async readiness() {
        return {
          ready: true,
          engine,
          stopDispatch: backupStop || mapHold ? 2 : null,
          mapHoldProtocol: 1,
          shortcutProtocol: 2,
          regularAreaProtocol: 1,
          stageIntentProtocol: sharedStageIntent ? 1 : null,
          regularPlans: true,
        };
      },
      async arm() {
        return { armed: true };
      },
      async disarm() {
        if (loseDisarm) {
          loseDisarm = false;
          throw new Error('lost disarm response');
        }
        return { armed: false };
      },
      async plans() {
        return [plan];
      },
      async regularPlans() {
        return regularPlan ? [regularPlan] : [];
      },
      async identity() {
        return robot;
      },
      async backupStop(snapshot, selected, generation, authority) {
        assert.equal(snapshot.link.run, row.runId);
        assert.equal(selected.deviceProof, unit);
        assert.equal(generation, engine);
        if (!authority) return { state: backupIdle ? 'idle' : 'eligible' };
        assert.equal(authority.permit, backupStopPermit);
        assert.equal(backupCommitted, true);
        backupWrites.push(node);
        backupIdle = true;
        return { state: 'verified' };
      },
      async grant(link, _expires, intentProof) {
        grant = link;
        if (intentProof) {
          assert.equal(intentProof, row.stageIntentDigest);
          assert.equal(local.stageIntentProof, intentProof);
          motion.push({ node, stage: link.stage });
          const stageWitness = {
            intentProof,
            seenAtSecs: Math.floor(Date.now() / 1000),
            stationRequired: station && link.stage === 0,
          };
          local = { link, phase: 'running', ...(observeSuccessor ? { stageWitness } : {}) };
        }
      },
      async stage(link, saved) {
        assert.deepEqual(link, grant);
        if (refuseStages) {
          // A refusal sends nothing to the robot and leaves no local record.
          refused = { link, ...refuseStages };
          return;
        }
        assert.deepEqual(
          saved,
          mapHold ? access.open(row.runId, row.checkpoint).plan : (extendedPlan ?? regularPlan ?? plan),
        );
        local = {
          link,
          phase: 'checkpoint',
          snapshotProof: 'b'.repeat(64),
          snapshot: {
            schema: 1,
            link,
            floor: '5',
            plan: mapHold ? saved.shortcut.id : saved.id,
            planProof: 'f'.repeat(64),
            topology: 'fixture',
            originalProof: 'e'.repeat(64),
            added: extendedPlan || regularPlan ? null : [5, 10, 15, 20],
            restoreCustomized: false,
            ...(mapHold ? { mapOnly: true } : {}),
          },
        };
      },
      async commit(link, saved, digest, sharedIntent) {
        assert.deepEqual(
          saved,
          mapHold ? access.open(row.runId, row.checkpoint).plan : (extendedPlan ?? regularPlan ?? plan),
        );
        assert.deepEqual(link, local.link);
        assert.equal(digest, local.snapshotProof);
        assert.ok(row.recovery, 'Recovery snapshot must be durable before the simulated device write');
        if (mapHold) {
          assert.equal(sharedIntent, false);
          mapWrites.push({ node, action: 'apply' });
          position = 'temporary';
          local = { link, phase: 'held' };
          return;
        }
        assert.equal(Boolean(sharedIntent), sharedStageIntent);
        if (sharedIntent) {
          local = {
            link,
            phase: 'sweeping',
            stageIntentProof: '1'.repeat(64),
            stageIntent: {
              commandId: link.permit,
              sentAtSecs: Math.floor(Date.now() / 1000),
              historyBefore: ['2'.repeat(64)],
            },
          };
          return;
        }
        motion.push({ node, stage: link.stage });
        local = { link, phase: 'running' };
      },
      async classify() {
        return { position };
      },
      async observeStage(snapshot, selected, intent, witness) {
        assert.equal(snapshot.snapshot.link.permit, row.permit);
        assert.equal(selected.deviceProof, unit);
        assert.equal(intent.commandId, row.permit);
        assert.equal(witness.intentProof, row.stageIntentDigest);
        const event = [...history].find(candidate => candidate !== row.lastHistory);
        if (station && witness.stationRequired && event) {
          return { state: 'stationRequired', event, stationVerified: stationCycleObserved };
        }
        return event ? { state: 'completed', event } : { state: 'unconfirmed' };
      },
      async cleanup(snapshot, permit, expires) {
        assert.equal(permit, cleanupPermit);
        assert.equal(snapshot.link.permit, row.permit);
        assert.ok(expires > Date.now() && expires <= Date.now() + 9000);
        cleanups.push({ node, snapshot });
        const state = cleanupReplies.shift() ?? 'restored';
        if (mapHold && state === 'restored') {
          assert.equal(snapshot.mapOnly, true);
          if (position === 'temporary') mapWrites.push({ node, action: 'remove' });
          position = 'original';
        }
        return { state };
      },
      async receipt() {
        return local;
      },
      async refusal() {
        return refused;
      },
      async verify(run, hash) {
        return run === row.runId && history.has(hash);
      },
      async stop(run, stage) {
        stops.push([run, stage]);
        return true;
      },
    };
    const context = { node, api, access, bridge };
    await worker.command(context, 'enable', role);
    t.after(() => worker.close());
    return {
      worker,
      context,
      node,
      file,
      tick: () => worker.tick(context),
      close: async () => {
        ready.delete(node);
        await worker.close();
      },
      // The cloud forgets a sleeping computer's presence while its process keeps its local state.
      sleep: () => {
        ready.delete(node);
      },
      finish(event) {
        history.add(event);
        local = { ...local, phase: 'completed', evidence: event };
      },
      finishWithoutRestore(event) {
        history.add(event);
        local = { ...local, phase: 'recovery', observedEnd: event };
      },
      finishSweep(event) {
        history.add(event);
        local = { ...local, stationCleaningEnd: event, stationVerified: false };
      },
      observeStationCycle() {
        stationCycleObserved = true;
      },
      async fromDashboard(saved, request = saved.id, wake = false) {
        pendingBrowser = { request, floor: scope.floor, action: 'submit', plan: saved };
        const outcome = new Promise(resolve => {
          decideBrowser = resolve;
        });
        if (wake) {
          context.bridge.waitManual = async () => ({ wake: true });
          worker.wakeManual(() => context);
        } else await worker.tick(context);
        const result = await outcome;
        await new Promise(resolve => setImmediate(resolve));
        return result;
      },
    };
  };
  return {
    makeNode,
    begins,
    motion,
    history,
    stops,
    prepares,
    cleanups,
    backupWrites,
    mapWrites,
    losePrepare: () => {
      losePrepare = true;
    },
    admit: () => {
      row.shortcutAdmitted = new Date().toISOString();
    },
    expireStop: () => {
      backupExpired = true;
    },
    setExtendedExecutor: node => {
      extendedExecutor = node;
    },
    advanceServerTime: ms => {
      serverOffset = ms;
    },
    setExtendedReady: ready => {
      extendedReady = ready;
    },
    legacy: active => {
      legacyActive = active;
    },
    outage: down => {
      cloudDown = down;
    },
    selectRobot: value => {
      robot = value;
    },
    loseDisarm: () => {
      loseDisarm = true;
    },
    boundary: (controlPaused, boundarySuccessor = null) => Object.assign(row, { controlPaused, boundarySuccessor }),
    controlIntent: value => {
      row.controlIntent = value;
    },
    refuse: value => {
      refuseStages = value;
    },
    expire: () => {
      row.leaseUntil = deadline(false);
    },
  };
}

async function ticks(node, count) {
  for (let i = 0; i < count; i++) await node.tick();
}

test('the dashboard queues whole-home and zone plans with their original scope and preferred executor', async t => {
  for (const [target, total] of [
    [{ scope: 'all' }, 3],
    [
      {
        scope: 'zone',
        zones: [
          [100, 100, 300, 400],
          [400, 100, 750, 400],
        ],
      },
      2,
    ],
  ]) {
    const extendedPlan = {
      format: 3,
      id: randomUUID(),
      name: 'Cleaning plan',
      mode: 'both',
      sweepPasses: 1,
      mopPasses: 3,
      mapRevision: 'fixture-map',
      target,
    };
    const { makeNode, prepares, motion, setExtendedExecutor, setExtendedReady } = await scenario(t, { extendedPlan });
    const controller = await makeNode('controller');
    const executor = await makeNode('executor');
    setExtendedExecutor(executor.node);
    assert.equal(await controller.fromDashboard(extendedPlan), null, 'a configured executor alone cannot admit a run');
    assert.equal(prepares.length, 0);
    setExtendedReady(true);
    assert.equal(await controller.fromDashboard(extendedPlan), 'submitted');
    assert.equal(prepares[0].runId, extendedPlan.id);
    assert.equal(prepares[0].executor, executor.node);
    assert.equal(prepares[0].operation, 'prepare_regular_plan');
    assert.equal(prepares[0].total, total);
    assert.deepEqual(executor.context.access.open(extendedPlan.id, prepares[0].checkpoint).plan, extendedPlan);
    assert.equal(await controller.fromDashboard(extendedPlan), 'submitted');
    assert.equal(prepares.length, 1, 'repeated intake keeps the same running job');
    await controller.close();
    await ticks(executor, 4);
    assert.deepEqual(motion, [{ node: executor.node, stage: 0 }]);
  }
});

test('the admission wake queues an immutable private shortcut with a separate, idempotent request ID', async t => {
  const { makeNode, prepares, setExtendedExecutor, setExtendedReady } = await scenario(t);
  const controller = await makeNode('controller');
  const executor = await makeNode('executor');
  setExtendedExecutor(executor.node);
  setExtendedReady(true);
  const selected = {
    ...plan,
    calibration: { ...plan.calibration, mopPasses: 1 },
    settings: { suction: 'strong', route: 'quick', water: null, wetness: 22, sweepRoute: 'standard' },
  };
  const request = randomUUID();
  assert.equal(await controller.fromDashboard(selected, request, true), 'submitted');
  assert.equal(prepares[0].operation, 'prepare');
  assert.equal(prepares[0].runId, request);
  assert.equal(prepares[0].executor, executor.node);
  assert.equal(prepares[0].total, 2);
  assert.deepEqual(executor.context.access.open(request, prepares[0].checkpoint).plan, selected);
  assert.equal(await controller.fromDashboard(selected, request, true), 'submitted');
  assert.equal(prepares.length, 1);
});

test('a coordinated regular plan carries the selected area without changing cleaning scope or passes', async t => {
  const regular = {
    format: 3,
    id: randomUUID(),
    name: 'Cleaning plan',
    mode: 'sweepThenMop',
    sweepPasses: 1,
    mopPasses: 3,
    mapRevision: 'fixture-map',
    target: { scope: 'rooms', rooms: [6, 1] },
    area: plan,
  };
  const run = await scenario(t, { extendedPlan: regular, areaPlanner: true });
  const controller = await run.makeNode('controller');
  const executor = await run.makeNode('executor');
  run.setExtendedExecutor(executor.node);
  run.setExtendedReady(true);
  assert.equal(await controller.fromDashboard(regular), 'submitted');
  assert.equal(run.prepares[0].operation, 'prepare_regular_area');
  assert.equal(run.prepares[0].total, 2);
  assert.deepEqual(executor.context.access.open(regular.id, run.prepares[0].checkpoint).plan, regular);
  assert.deepEqual(run.motion, []);
});

test('a backup verifies an applied map after the executor fails and honors removal without motion', async t => {
  const run = await scenario(t, { mapHold: true, canRestore: true });
  const controller = await run.makeNode('controller');
  const first = await run.makeNode('executor');
  const backup = await run.makeNode('executor');
  run.setExtendedExecutor(first.node);
  const request = randomUUID();
  assert.equal(await controller.fromDashboard({ format: 4, shortcut: plan }, request, true), 'submitted');
  assert.equal(run.prepares[0].operation, 'prepare_hold');
  await ticks(first, 4);
  assert.deepEqual(run.mapWrites, [{ node: first.node, action: 'apply' }]);
  await first.close();
  run.expire();
  await ticks(backup, 3);
  assert.equal(backup.worker.status().run.state, 'review');
  assert.equal(backup.worker.status().run.mapHeld, true);
  assert.deepEqual(run.mapWrites, [{ node: first.node, action: 'apply' }]);
  await controller.worker.command(controller.context, 'cancel', request);
  await ticks(backup, 4);
  assert.equal(backup.worker.status().run.state, 'cancelled');
  assert.deepEqual(run.mapWrites, [
    { node: first.node, action: 'apply' },
    { node: backup.node, action: 'remove' },
  ]);
  assert.deepEqual(run.motion, []);
  assert.deepEqual(run.stops, []);
  assert.deepEqual(run.backupWrites, []);
});

async function delayedNativeStart(t, engineTells) {
  const run = await scenario(t, { mapHold: true, canRestore: true });
  const controller = await run.makeNode('controller');
  const executor = await run.makeNode('executor');
  run.setExtendedExecutor(executor.node);
  const id = randomUUID();
  const native = selection();
  const events = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      events.push([id, 'start']);
      res.destroy();
    } else res.end('idle');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  assert.equal(
    await controller.fromDashboard({ format: 4, shortcut: plan, release: true, native }, id, true),
    'submitted',
  );
  await ticks(executor, 5);
  assert.equal(executor.worker.status().run.mapHeld, true);
  run.admit();
  let verified = false;
  // While a permit to restore the map is in force the cloud refuses the Stop that proves the end.
  const permits = [];
  const transition = executor.context.api.dreameHistoryRun;
  executor.context.api.dreameHistoryRun = (target, change) => {
    if (change.operation === 'cleanup') permits.push(change.runId);
    return transition(target, change);
  };
  if (engineTells) {
    const { readiness } = executor.context.bridge;
    executor.context.bridge.readiness = async () => ({ ...(await readiness()), endedShortcut: verified ? id : null });
  }
  const cleanup = executor.context.bridge.cleanup;
  executor.context.bridge.cleanup = async (snapshot, permit, until, guard) => {
    assert.equal(guard.request, native.request);
    assert.ok(guard.admitted && guard.held);
    if (!verified) return { state: 'shortcutPending' };
    return cleanup(snapshot, permit, until);
  };
  await assert.rejects(fetch(url, { method: 'POST' }));
  assert.equal(await (await fetch(url)).text(), 'idle');
  const request = randomUUID();
  controller.context.bridge.pendingManual = async () => ({ request, action: 'removeMapHold', run: id });
  controller.context.api.dreameControlIntent = async (deviceId, target, op, token, action) => {
    assert.deepEqual([deviceId, target, op, token, action], [device, id, 'enqueue', request, 'remove_hold']);
    events.push([target, 'remove requested']);
    // The legacy database maps remove_hold to cancellation. Simulate the already committed intent.
    await controller.context.api.dreameHistoryRun(device, {
      operation: 'cancel',
      runId: target,
      epoch: 2,
      version: 4,
    });
    events.push([target, 'remove accepted']);
    return 'accepted';
  };
  controller.context.bridge.decideManual = async () => {};
  await ticks(controller, 1);
  // The short motion guard has elapsed, the fake robot still reports idle.
  await ticks(executor, 5);
  for (const write of run.mapWrites) if (write.action === 'remove') events.push([id, 'map written']);
  assert.deepEqual(events, [
    [id, 'start'],
    [id, 'remove requested'],
    [id, 'remove accepted'],
  ]);
  assert.equal(executor.worker.status().state, 'reviewShortcutEvidence');
  assert.deepEqual(run.stops, []);
  assert.equal(permits.length > 0, !engineTells);
  verified = true;
  await ticks(executor, 3);
  assert.deepEqual(
    run.mapWrites.map(write => write.action),
    ['apply', 'remove'],
  );
}

test('a delayed native start cannot lose its zone at the cleanup boundary', t => delayedNativeStart(t, true));
test('an engine that does not tell of the end still keeps the zone of a delayed native start', t =>
  delayedNativeStart(t, false));

test('a hold made for a native shortcut carries its release marker and nothing else may be added', async t => {
  assert.equal(mapHoldPlan({ format: 4, shortcut: plan }).release, undefined);
  assert.equal(mapHoldPlan({ format: 4, shortcut: plan, release: true }).release, true);
  for (const bad of [false, 'true', 1, null])
    assert.throws(() => mapHoldPlan({ format: 4, shortcut: plan, release: bad }));
  assert.throws(() => mapHoldPlan({ format: 4, shortcut: plan, release: true, extra: true }));
  const run = await scenario(t, { mapHold: true, canRestore: true });
  const controller = await run.makeNode('controller');
  const executor = await run.makeNode('executor');
  run.setExtendedExecutor(executor.node);
  assert.equal(await controller.fromDashboard({ format: 4, shortcut: plan, release: true }, randomUUID(), true), null);
  const native = selection();
  assert.equal(
    await controller.fromDashboard({ format: 4, shortcut: plan, release: true, native }, randomUUID(), true),
    'submitted',
  );
  assert.equal(run.prepares[0].operation, 'prepare_shortcut_hold');
  assert.equal(run.prepares[0].permit, native.request);
});

test('an unadmitted expired native shortcut restores the held map without looking for a cleaning job', async t => {
  const run = await scenario(t, { mapHold: true, canRestore: true });
  const controller = await run.makeNode('controller');
  const executor = await run.makeNode('executor');
  run.setExtendedExecutor(executor.node);
  const native = selection();
  assert.equal(
    await controller.fromDashboard({ format: 4, shortcut: plan, release: true, native }, randomUUID(), true),
    'submitted',
  );
  await ticks(executor, 5);
  assert.equal(executor.worker.status().run.mapHeld, true);
  run.advanceServerTime(151000);
  await ticks(executor, 6);
  assert.deepEqual(
    run.mapWrites.map(write => write.action),
    ['apply', 'remove'],
  );
  assert.deepEqual(run.motion, []);
  assert.equal(executor.worker.status().run.state, 'cancelled');
});

test('native admission unlocks an exact map proof on a controller and releases an undelivered grant', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const { api, access, bridge } = controller.context;
  const run = randomUUID();
  const request = randomUUID();
  const snapshot = {
    schema: 1,
    link: { run, stage: 0, epoch: 1, permit: randomUUID() },
    floor: '5',
    plan: plan.id,
    planProof: unit,
    topology: 'fixture',
    originalProof: unit,
    added: [5, 10, 15, 20],
    restoreCustomized: false,
    mapOnly: true,
  };
  const hold = {
    run,
    checkpoint: access.seal(run, { plan: { format: 4, shortcut: plan }, deviceProof: unit }),
    recovery: access.sealRecovery(run, 0, { snapshot, digest: unit }),
  };
  let pending = { request, command: 'resume', action: 'resume' };
  let delivered;
  let finished;
  bridge.pendingManual = async () => pending;
  api.dreameAdmitManual = async (target, id, command) => {
    assert.deepEqual([target, id, command], [device, request, 'resume']);
    return { request, hold, expiresAt: deadline(true), serverNow: new Date().toISOString() };
  };
  bridge.decideManual = async (id, expires, outcome, details) => {
    assert.equal(id, request);
    assert.ok(expires > Date.now());
    assert.equal(outcome, null);
    delivered = details;
    pending = null;
    return { delivered: false };
  };
  api.dreameFinishManualControl = async (target, id) => {
    finished = [target, id];
    return true;
  };
  await ticks(controller, 2);
  assert.deepEqual(delivered, { hold: { snapshot, deviceProof: unit } });
  assert.deepEqual(finished, [device, request]);
});

test('a shortcut start under a hold forwards the marker of a hold that was made for it, and only then', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const { api, access, bridge } = controller.context;
  const run = randomUUID();
  const snapshot = {
    schema: 1,
    link: { run, stage: 0, epoch: 1, permit: randomUUID() },
    floor: '5',
    plan: plan.id,
    planProof: unit,
    topology: 'fixture',
    originalProof: unit,
    added: [5, 10, 15, 20],
    restoreCustomized: false,
    mapOnly: true,
  };
  const recovery = access.sealRecovery(run, 0, { snapshot, digest: unit });
  for (const release of [true, false]) {
    const request = randomUUID();
    const sealed = { format: 4, shortcut: plan, ...(release ? { release: true } : {}) };
    const hold = { run, checkpoint: access.seal(run, { plan: sealed, deviceProof: unit }), recovery };
    let pending = { request, command: 'startNativeShortcut', action: 'startNativeShortcut' };
    let delivered;
    bridge.pendingManual = async () => pending;
    api.dreameAdmitManual = async (target, id, command) => {
      assert.deepEqual([target, id, command], [device, request, 'startNativeShortcut']);
      return { request, hold, expiresAt: deadline(true), serverNow: new Date().toISOString() };
    };
    bridge.decideManual = async (id, expires, outcome, details) => {
      assert.equal(id, request);
      delivered = details;
      pending = null;
      return { delivered: true };
    };
    api.dreameFinishManualControl = async () => true;
    await ticks(controller, 2);
    assert.deepEqual(delivered, { hold: { snapshot, deviceProof: unit, ...(release ? { release: true } : {}) } });
  }
});

test('a never-delivered held shortcut reports the exact admission before releasing it', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const { api, access, bridge } = controller.context;
  const run = randomUUID();
  const native = selection();
  const snapshot = {
    schema: 1,
    link: { run, stage: 0, epoch: 1, permit: randomUUID() },
    floor: '5',
    plan: plan.id,
    planProof: unit,
    topology: 'fixture',
    originalProof: unit,
    added: [5, 10, 15, 20],
    restoreCustomized: false,
    mapOnly: true,
  };
  const hold = {
    run,
    checkpoint: access.seal(run, { plan: { format: 4, shortcut: plan, release: true, native }, deviceProof: unit }),
    recovery: access.sealRecovery(run, 0, { snapshot, digest: unit }),
  };
  let pending = { request: native.request, command: 'startNativeShortcut' };
  const calls = [];
  bridge.pendingManual = async () => pending;
  api.dreameAdmitManual = async () => ({
    request: native.request,
    hold,
    expiresAt: deadline(true),
    serverNow: new Date().toISOString(),
  });
  bridge.decideManual = async () => {
    pending = null;
    return { delivered: false };
  };
  api.dreameHistoryRun = async (_, transition) => {
    if (transition.operation === 'shortcut_not_dispatched') calls.push(transition);
    return null;
  };
  api.dreameFinishManualControl = async (_, request) => {
    calls.push(request);
    return true;
  };
  await ticks(controller, 2);
  assert.deepEqual(calls, [{ operation: 'shortcut_not_dispatched', permit: native.request }, native.request]);
});

test('a never-delivered shortcut under a zone the person added leaves that zone alone', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const { api, access, bridge } = controller.context;
  const run = randomUUID();
  const request = randomUUID();
  const snapshot = {
    schema: 1,
    link: { run, stage: 0, epoch: 1, permit: randomUUID() },
    floor: '5',
    plan: plan.id,
    planProof: unit,
    topology: 'fixture',
    originalProof: unit,
    added: [5, 10, 15, 20],
    restoreCustomized: false,
    mapOnly: true,
  };
  const hold = {
    run,
    checkpoint: access.seal(run, { plan: { format: 4, shortcut: plan }, deviceProof: unit }),
    recovery: access.sealRecovery(run, 0, { snapshot, digest: unit }),
  };
  let pending = { request, command: 'startNativeShortcut' };
  const calls = [];
  bridge.pendingManual = async () => pending;
  api.dreameAdmitManual = async () => ({
    request,
    hold,
    expiresAt: deadline(true),
    serverNow: new Date().toISOString(),
  });
  bridge.decideManual = async () => {
    pending = null;
    return { delivered: false };
  };
  api.dreameHistoryRun = async (_, transition) => {
    if (transition.operation === 'shortcut_not_dispatched') calls.push(transition);
    return null;
  };
  api.dreameFinishManualControl = async (_, id) => {
    calls.push(id);
    return true;
  };
  await ticks(controller, 2);
  assert.deepEqual(calls, [request]);
});

test('a controller reports the verified native stop before releasing the exact permit', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const { api, bridge } = controller.context;
  const request = randomUUID();
  const calls = [];
  let completed = { request, shortcutStopVerified: true };
  bridge.completedManual = async () => completed;
  bridge.acknowledgeManual = async id => {
    assert.equal(id, request);
    completed = null;
  };
  api.dreameHistoryRun = async (_, transition) => {
    if (transition.operation === 'shortcut_stop_verified') calls.push(transition);
    return null;
  };
  api.dreameFinishManualControl = async (_, id) => {
    calls.push(id);
    return true;
  };
  await ticks(controller, 2);
  assert.deepEqual(calls, [{ operation: 'shortcut_stop_verified', permit: request }, request]);
});

test('the read-only check distinguishes a ready executor from one that can manage a map hold', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const { api, bridge } = controller.context;
  api.dreameReadyExtendedExecutor = async () => randomUUID();
  api.dreameMapHoldExecutor = async () => null;
  api.dreameHistoryRun = async (_device, query) => {
    assert.equal(query.operation, 'read');
    return null;
  };
  bridge.readiness = async () => ({ ready: false, reason: 'wrongFloor', mapHoldProtocol: 1 });
  const checked = await controller.worker.command(controller.context, 'check');
  assert.equal(checked.ledger.state, 'idle');
  assert.ok(Number.isSafeInteger(checked.ledger.readMs));
  assert.deepEqual(checked.executors, { coordinated: 'ready', mapHold: 'waiting' });
  assert.deepEqual(checked.localEngine, {
    ready: false,
    reason: 'wrongFloor',
    mapHoldProtocol: true,
    backupStopReady: false,
  });
  api.dreameHistoryRun = async () => {
    throw Error('connection lost');
  };
  api.dreameMapHoldExecutor = async () => {
    throw Error('connection lost');
  };
  const disconnected = await controller.worker.command(controller.context, 'check');
  assert.equal(disconnected.ledger.state, 'unavailable');
  assert.equal(disconnected.executors.mapHold, 'unavailable');
});

test('a saved sequential room plan uses the shared queue and preserves both pass counts', async t => {
  const regularPlan = {
    format: 1,
    id: randomUUID(),
    name: 'Rooms',
    mode: 'sweepThenMop',
    sweepPasses: 1,
    mopPasses: 3,
    mapRevision: 'fixture-map',
    target: { scope: 'rooms', rooms: [6, 1] },
  };
  const { makeNode, motion, prepares } = await scenario(t, { regularPlan });
  const a = await makeNode('controller');
  const b = await makeNode('executor');
  const listing = await a.worker.command(a.context, 'regular-plans');
  assert.deepEqual(listing, [{ id: regularPlan.id, name: regularPlan.name, sweepPasses: 1, mopPasses: 3 }]);
  const run = await a.worker.command(a.context, 'start-regular', regularPlan.id, b.node);
  assert.equal(prepares[0].operation, 'prepare_regular_rooms');
  assert.deepEqual(b.context.access.open(run.run.id, prepares[0].checkpoint).plan, regularPlan);
  await a.close();
  await ticks(b, 4);
  assert.deepEqual(motion, [{ node: b.node, stage: 0 }]);
  b.finish('a'.repeat(64));
  await ticks(b, 7);
  assert.deepEqual(motion, [
    { node: b.node, stage: 0 },
    { node: b.node, stage: 1 },
  ]);
});

test('the backup stops a cancelled stage once and reconciles cleanup without starting another stage', async t => {
  const { makeNode, motion, backupWrites, expire } = await scenario(t, { backupStop: true, canRestore: true });
  const a = await makeNode('controller');
  const b = await makeNode('executor');
  const c = await makeNode('executor');
  const run = await a.worker.command(a.context, 'start', plan.id, b.node);
  await ticks(b, 4);
  await b.close();
  await a.worker.command(a.context, 'cancel', run.run.id);
  expire();
  await ticks(c, 5);
  assert.deepEqual(backupWrites, [c.node]);
  assert.deepEqual(motion, [{ node: b.node, stage: 0 }]);
  assert.equal(c.worker.status().run.backupStopVerified, true);
  assert.equal(c.worker.status().run.state, 'cancelled');
});

test('a coordinated stage waits for its exact encrypted baseline before sending Start', async t => {
  const { makeNode, motion } = await scenario(t, { sharedStageIntent: true });
  const controller = await makeNode('controller');
  const executor = await makeNode('executor');
  await controller.worker.command(controller.context, 'start', plan.id, executor.node);
  await ticks(executor, 4);
  assert.deepEqual(motion, []);
  await executor.tick();
  assert.deepEqual(motion, [], 'committing the baseline alone is not a delivery acknowledgment');
  await ticks(executor, 3);
  assert.deepEqual(motion, [{ node: executor.node, stage: 0 }]);
});

test('a successor follows the exact witnessed stage and only starts the next step after recovery', async t => {
  const { makeNode, motion, history, expire } = await scenario(t, {
    sharedStageIntent: true,
    observeSuccessor: true,
    canRestore: true,
  });
  const controller = await makeNode('controller');
  const original = await makeNode('executor');
  const backup = await makeNode('executor');
  const successor = await makeNode('executor');
  await controller.worker.command(controller.context, 'start', plan.id, original.node);
  await ticks(original, 10);
  assert.deepEqual(motion, [{ node: original.node, stage: 0 }]);
  await original.close();
  expire();
  await ticks(backup, 4);
  assert.equal(backup.worker.status().run.state, 'review');
  assert.equal(backup.worker.status().run.stageWitnessRecorded, true);
  assert.deepEqual(motion, [{ node: original.node, stage: 0 }]);
  history.add('a'.repeat(64));
  await backup.close();
  expire();
  await ticks(successor, 13);
  assert.deepEqual(motion, [
    { node: original.node, stage: 0 },
    { node: successor.node, stage: 1 },
  ]);
});

test('a successor waits for a witnessed dust-emptying cycle after sweeping, then starts only the mop stage', async t => {
  const { makeNode, motion, cleanups, expire } = await scenario(t, {
    sharedStageIntent: true,
    observeSuccessor: true,
    station: true,
    canRestore: true,
  });
  const controller = await makeNode('controller');
  const original = await makeNode('executor');
  const backup = await makeNode('executor');
  const successor = await makeNode('executor');
  await controller.worker.command(controller.context, 'start', plan.id, original.node);
  await ticks(original, 10);
  original.finishSweep('a'.repeat(64));
  await ticks(original, 3);
  assert.equal(original.worker.status().run.cleaningCompleted, true);
  assert.equal(original.worker.status().run.completionRecorded, false);
  await original.close();
  expire();
  await ticks(backup, 10);
  assert.equal(backup.worker.status().run.stationVerified, false);
  assert.deepEqual(cleanups, []);
  assert.deepEqual(motion, [{ node: original.node, stage: 0 }]);

  await backup.close();
  expire();
  successor.observeStationCycle();
  await ticks(successor, 13);
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].node, successor.node);
  assert.deepEqual(motion, [
    { node: original.node, stage: 0 },
    { node: successor.node, stage: 1 },
  ]);
});

test('Stop reconciles lost reservation, commit and physical responses without duplicate commands', async t => {
  for (const lost of ['reserve', 'beforeCommit', 'commit', 'finish']) {
    const { makeNode, motion, backupWrites, expire, expireStop } = await scenario(t, {
      backupStop: true,
      canRestore: true,
      loseStopReply: lost,
    });
    const controller = await makeNode('controller');
    const original = await makeNode('executor');
    const firstBackup = await makeNode('executor');
    const nextBackup = await makeNode('executor');
    const run = await controller.worker.command(controller.context, 'start', plan.id, original.node);
    await ticks(original, 4);
    await original.close();
    await controller.worker.command(controller.context, 'cancel', run.run.id);
    expire();
    await ticks(firstBackup, 1);
    const canRecoverBeforeExpiry = lost === 'commit' || lost === 'finish';
    assert.deepEqual(backupWrites, canRecoverBeforeExpiry ? [firstBackup.node] : []);
    await firstBackup.close();
    expireStop();
    expire();
    await ticks(nextBackup, 5);
    assert.deepEqual(backupWrites, canRecoverBeforeExpiry ? [firstBackup.node] : [nextBackup.node]);
    assert.deepEqual(motion, [{ node: original.node, stage: 0 }]);
    assert.equal(nextBackup.worker.status().run.backupStopVerified, true);
    assert.equal(nextBackup.worker.status().run.state, 'cancelled');
  }
});

test('a held stage boundary survives takeover and yields to the stable preferred computer before the next start', async t => {
  const { makeNode, motion, boundary } = await scenario(t);
  const controller = await makeNode('controller');
  const backup = await makeNode('executor');
  const preferred = await makeNode('executor');
  await controller.worker.command(controller.context, 'start', plan.id, preferred.node);
  await ticks(backup, 4);
  assert.deepEqual(motion, [{ node: backup.node, stage: 0 }]);
  backup.finish('a'.repeat(64));
  await ticks(backup, 3);
  assert.equal(backup.worker.status().run.stage, 1);
  boundary(true);
  await ticks(backup, 2);
  assert.equal(backup.worker.status().state, 'pausedBetweenStages');
  await preferred.tick();
  boundary(false, preferred.node);
  await backup.tick();
  boundary(true);
  await preferred.tick();
  await preferred.tick();
  assert.equal(preferred.worker.status().run.owner, preferred.node);
  assert.equal(preferred.worker.status().state, 'pausedBetweenStages');
  assert.equal(motion.length, 1);
  boundary(false);
  await ticks(preferred, 3);
  assert.deepEqual(motion, [
    { node: backup.node, stage: 0 },
    { node: preferred.node, stage: 1 },
  ]);
});

test('the preferred computer returning in the middle of a stage does not take it over', async t => {
  const { makeNode, motion, begins } = await scenario(t);
  const controller = await makeNode('controller');
  const backup = await makeNode('executor');
  const preferred = await makeNode('executor');
  await controller.worker.command(controller.context, 'start', plan.id, preferred.node);
  await ticks(backup, 4);
  assert.deepEqual(motion, [{ node: backup.node, stage: 0 }]);
  await ticks(preferred, 8);
  assert.equal(preferred.worker.status().run.owner, backup.node);
  assert.equal(preferred.worker.status().run.state, 'dispatching');
  assert.deepEqual(begins, [{ node: backup.node, stage: 0 }]);
  assert.deepEqual(motion, [{ node: backup.node, stage: 0 }]);
  backup.finish('a'.repeat(64));
  await ticks(backup, 3);
  assert.equal(backup.worker.status().run.stage, 1);
});

test('an executor that wakes up after a successor claimed its stage sends nothing', async t => {
  const { makeNode, motion, begins, expire } = await scenario(t);
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  // `a` is asleep rather than gone, so it still holds its local view of the stage.
  a.sleep();
  expire();
  for (let i = 0; i < 4 && b.worker.status().run?.owner !== b.node; i++) {
    expire();
    await b.tick();
  }
  assert.equal(b.worker.status().run.owner, b.node);
  assert.equal(b.worker.status().run.state, 'review');
  const grants = [];
  const grant = a.context.bridge.grant;
  a.context.bridge.grant = async (link, ...rest) => {
    if (link) grants.push(link);
    return grant(link, ...rest);
  };
  await ticks(a, 8);
  assert.deepEqual(grants, []);
  assert.deepEqual(begins, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
  assert.equal(a.worker.status().run.owner, b.node);
});

test('a map edited outside HomeHub during recovery holds the run for review', async t => {
  const { makeNode, motion, begins, expire, cleanups } = await scenario(t, {
    canRestore: true,
    cleanupReplies: Array(32).fill('conflict'),
  });
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  a.finishWithoutRestore('b'.repeat(64));
  await ticks(a, 2);
  await a.close();
  expire();
  await ticks(b, 10);
  assert.ok(cleanups.length > 0);
  assert.equal(b.worker.status().state, 'reviewMapConflict');
  assert.equal(b.worker.status().run.stage, 0);
  assert.deepEqual(begins, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
});

test('Stop during a pending map recovery finishes the recovery and starts nothing', async t => {
  const { makeNode, motion, begins, expire, cleanups } = await scenario(t, {
    canRestore: true,
    cleanupReplies: ['mapReadPending'],
  });
  const controller = await makeNode('controller');
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  const queued = await controller.worker.command(controller.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  a.finishWithoutRestore('b'.repeat(64));
  await ticks(a, 2);
  await a.close();
  expire();
  for (let i = 0; i < 6 && cleanups.length === 0; i++) await b.tick();
  assert.equal(b.worker.status().state, 'cleanupMapReadPending');
  await controller.worker.command(controller.context, 'cancel', queued.run.id);
  for (let i = 0; i < 12 && b.worker.status().run?.state !== 'cancelled'; i++) await b.tick();
  assert.equal(b.worker.status().run.state, 'cancelled');
  assert.ok(cleanups.length >= 2);
  assert.deepEqual(begins, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
});

test('a sleeping controller is unnecessary after enqueue and the executor follows verified history', async t => {
  const { makeNode, motion, history } = await scenario(t);
  const a = await makeNode('controller');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, b.node);
  await a.close();
  await ticks(b, 4);
  assert.deepEqual(motion, [{ node: b.node, stage: 0 }]);
  b.finish('a'.repeat(64));
  await ticks(b, 2);
  assert.equal(b.worker.status().run.completionRecorded, true);
  history.clear();
  await b.tick();
  assert.equal(motion.length, 1);
  history.add('a'.repeat(64));
  await ticks(b, 4);
  assert.deepEqual(motion, [
    { node: b.node, stage: 0 },
    { node: b.node, stage: 1 },
  ]);
});

test('a cloud outage during a stage holds the run and then records its completion once', async t => {
  const { makeNode, motion, begins, outage } = await scenario(t);
  const node = await makeNode('executor');
  await node.worker.command(node.context, 'start', plan.id, node.node);
  await ticks(node, 4);
  assert.deepEqual(motion, [{ node: node.node, stage: 0 }]);
  outage(true);
  node.finish('a'.repeat(64));
  await ticks(node, 8);
  assert.deepEqual(begins, [{ node: node.node, stage: 0 }]);
  assert.deepEqual(motion, [{ node: node.node, stage: 0 }], 'no stage starts without the cloud permit');
  outage(false);
  await ticks(node, 8);
  assert.deepEqual(begins, [
    { node: node.node, stage: 0 },
    { node: node.node, stage: 1 },
  ]);
  assert.deepEqual(motion, [
    { node: node.node, stage: 0 },
    { node: node.node, stage: 1 },
  ]);
});

test('selecting another robot between stages holds the run until the original robot returns', async t => {
  const { makeNode, motion, begins, selectRobot } = await scenario(t);
  const node = await makeNode('executor');
  await node.worker.command(node.context, 'start', plan.id, node.node);
  await ticks(node, 4);
  node.finish('a'.repeat(64));
  selectRobot('9'.repeat(64));
  await ticks(node, 8);
  assert.deepEqual(begins, [{ node: node.node, stage: 0 }], 'the next stage belongs to the robot the plan names');
  assert.deepEqual(motion, [{ node: node.node, stage: 0 }]);
  selectRobot(unit);
  await ticks(node, 8);
  assert.deepEqual(begins, [
    { node: node.node, stage: 0 },
    { node: node.node, stage: 1 },
  ]);
  assert.deepEqual(motion, [
    { node: node.node, stage: 0 },
    { node: node.node, stage: 1 },
  ]);
});

test('a successor does not restore the map while another robot is selected', async t => {
  const { makeNode, motion, expire, cleanups, selectRobot } = await scenario(t, { canRestore: true });
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  a.finishWithoutRestore('b'.repeat(64));
  await ticks(a, 2);
  await a.close();
  expire();
  selectRobot('9'.repeat(64));
  await ticks(b, 8);
  assert.deepEqual(cleanups, []);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
  selectRobot(unit);
  expire();
  await ticks(b, 8);
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].node, b.node);
});

test('a successor confirms the exact shared witness after a crash and never repeats the stage', async t => {
  const { makeNode, motion, expire } = await scenario(t);
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  a.finish('b'.repeat(64));
  await ticks(a, 2);
  await a.close();
  expire();
  await b.tick();
  assert.equal(b.worker.status().run.state, 'review');
  await ticks(b, 4);
  assert.deepEqual(motion, [
    { node: a.node, stage: 0 },
    { node: b.node, stage: 1 },
  ]);
});

test('an interrupted stage with no witness stays in review and cancellation stays sticky', async t => {
  const { makeNode, motion, expire, history, stops } = await scenario(t);
  const controller = await makeNode('controller');
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  const queued = await controller.worker.command(controller.context, 'start', plan.id, a.node);
  await ticks(a, 4);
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

test('a successor restores the temporary restriction and settles only a verified completed stage', async t => {
  const { makeNode, motion, expire, cleanups } = await scenario(t, {
    canRestore: true,
    cleanupReplies: ['mapReadPending'],
  });
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  a.finish('a'.repeat(64));
  await a.tick();
  assert.equal(a.worker.status().run.completionRecorded, true);
  await a.close();
  expire();

  await ticks(b, 2);
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].node, b.node);
  assert.deepEqual(cleanups[0].snapshot.added, [5, 10, 15, 20]);
  assert.equal(cleanups[0].snapshot.originalProof, 'e'.repeat(64));
  assert.equal(b.worker.status().state, 'cleanupMapReadPending');
  assert.equal(b.worker.status().run.stage, 0);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
  await b.tick();
  assert.equal(b.worker.status().run.stage, 1);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
  await ticks(b, 3);
  assert.deepEqual(motion, [
    { node: a.node, stage: 0 },
    { node: b.node, stage: 1 },
  ]);
});

test('a successor requeues an unstarted stage under a new permit without repeating motion', async t => {
  const { makeNode, begins, motion, expire } = await scenario(t);
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 2);
  assert.deepEqual(begins, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(motion, []);
  await a.close();
  expire();

  await ticks(b, 5);
  assert.deepEqual(begins, [
    { node: a.node, stage: 0 },
    { node: b.node, stage: 0 },
  ]);
  assert.deepEqual(motion, [{ node: b.node, stage: 0 }]);
});

test('a stage the engine refuses for good ends the run at once and never reaches the robot', async t => {
  const { makeNode, begins, motion, refuse } = await scenario(t);
  const a = await makeNode('executor');
  refuse({ reason: 'shortcutMapChanged', permanent: true });
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 6);
  assert.deepEqual(begins, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(motion, []);
  const status = a.worker.status();
  assert.equal(status.run.state, 'cancelled');
  assert.deepEqual(status.stageRefused, {
    run: status.run.id,
    stage: 0,
    reason: 'shortcutMapChanged',
    permanent: true,
  });
});

test('a stage refused while the robot is busy is neither cancelled nor started again early', async t => {
  const { makeNode, begins, motion, refuse } = await scenario(t);
  const a = await makeNode('executor');
  refuse({ reason: 'robotNotReady', permanent: false });
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 6);
  assert.deepEqual(begins, [{ node: a.node, stage: 0 }]);
  assert.deepEqual(motion, []);
  const status = a.worker.status();
  assert.equal(status.run.state, 'dispatching');
  assert.equal(status.stageRefused.reason, 'robotNotReady');
});

test('the original executor reports durable completion after all executors reconnect', async t => {
  const { makeNode, motion, expire } = await scenario(t, { canRestore: true });
  const a = await makeNode('executor');
  const b = await makeNode('executor');
  await a.worker.command(a.context, 'start', plan.id, a.node);
  await ticks(a, 4);
  await a.close();
  await b.close();
  expire();
  a.finishWithoutRestore('f'.repeat(64));

  const resumed = new DreameHistoryWorker(a.file);
  t.after(() => resumed.close());
  await resumed.load();
  await resumed.tick(a.context);
  assert.equal(resumed.status().run.state, 'review');
  await resumed.tick(a.context);
  assert.equal(resumed.status().run.completionRecorded, true);
  assert.deepEqual(motion, [{ node: a.node, stage: 0 }]);
  await resumed.tick(a.context);
  assert.equal(resumed.status().run.stage, 1);
});

test('the real ControlPlane decodes prepare and begin receipts from the versioned RPC', async t => {
  const permit = randomUUID();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push([String(url), JSON.parse(request.body)]);
    return Response.json({ permit });
  });
  const accessToken = `test.${Buffer.from(JSON.stringify({ role: 'authenticated', sub: randomUUID() })).toString('base64url')}.test`;
  const api = new ControlPlane({
    origin: homeSettings.cloudProject,
    home: randomUUID(),
    publishableKey: 'sb_publishable_fixture',
    accessToken,
  });
  const runId = randomUUID();
  assert.deepEqual(await api.dreameHistoryRun(device, { operation: 'prepare', runId }), { permit });
  assert.deepEqual(await api.dreameHistoryRun(device, { operation: 'begin', runId, epoch: 2, version: 2 }), { permit });
  assert.ok(calls.every(([url, body]) => url.endsWith('/homehub_dreame_history_run_v2') && body.p_run === runId));
  await api.dreameActiveRun(device);
  assert.ok(calls[2][0].endsWith('/homehub_dreame_history_run'));
  assert.equal(calls[2][1].p_op, 'read');
  await api.dreameHistoryRun(device, {
    operation: 'requeue_unstarted',
    runId,
    epoch: 3,
    version: 4,
    generation: runId,
  });
  assert.ok(calls[3][0].endsWith('/homehub_dreame_requeue_unstarted'));
  assert.equal(calls[3][1].p_generation, runId);
});

test('a role change respects legacy runs and reconciles a lost engine response after restart', async t => {
  const fixture = await scenario(t);
  const a = await fixture.makeNode('controller');
  fixture.legacy(true);
  await assert.rejects(a.worker.command(a.context, 'disable'), /coordinated run is still active/);
  assert.equal(a.worker.status().role, 'controller');

  fixture.legacy(false);
  fixture.loseDisarm();
  await assert.rejects(a.worker.command(a.context, 'disable'), /lost disarm response/);
  assert.equal(a.worker.status().state, 'roleChangePending');
  await a.close();

  const resumed = new DreameHistoryWorker(a.file);
  t.after(() => resumed.close());
  await resumed.load();
  assert.equal(resumed.status().state, 'roleChangePending');
  await resumed.tick(a.context);
  assert.equal(resumed.status().role, null);
  assert.equal(resumed.status().state, 'disabled');
});

test('a lost prepare response survives controller restart without submitting a second run', async t => {
  const fixture = await scenario(t);
  const a = await fixture.makeNode('controller');
  const b = await fixture.makeNode('executor');
  fixture.losePrepare();
  await assert.rejects(a.worker.command(a.context, 'start', plan.id, b.node), /lost response/);
  const id = a.worker.status().pending;
  assert.ok(id);
  await a.close();
  const resumed = new DreameHistoryWorker(a.file);
  t.after(() => resumed.close());
  await resumed.load();
  await resumed.tick(a.context);
  assert.equal(resumed.status().pending, null);
  assert.equal(resumed.status().run.id, id);
  assert.equal(fixture.prepares.length, 1);
});

test('local authority survives restart and returns to the cloud only after the engine is armed', async t => {
  const fixture = await scenario(t);
  const a = await fixture.makeNode('executor');
  const events = [];
  let engineProtocol = 0;
  a.context.bridge.readiness = async () => ({ localAuthorityProtocol: engineProtocol, localAuthorityReady: true });
  a.context.api.dreameSetLocalAuthority = async (device, id, enabled) => {
    events.push({ device, id, enabled });
    return enabled;
  };
  a.context.bridge.setExecutionAuthority = async local => {
    events.push({ local });
    return { local };
  };
  await assert.rejects(a.worker.command(a.context, 'execution', 'local'), /needs the local execution upgrade/);
  assert.deepEqual(events, []);
  engineProtocol = 1;
  await a.worker.command(a.context, 'execution', 'local');
  assert.equal(a.worker.status().state, 'local');
  assert.deepEqual(
    events.map(event => event.enabled ?? event.local),
    [true, true],
  );
  await a.close();
  const restarted = new DreameHistoryWorker(a.file);
  t.after(() => restarted.close());
  await restarted.load();
  assert.deepEqual(await restarted.command(null, 'check'), { role: 'executor', state: 'local', cloudHandoff: false });
  await restarted.tick(null);
  assert.equal(restarted.status().state, 'local');
  await restarted.command(a.context, 'execution', 'coordinated');
  assert.deepEqual(events.slice(2), [{ local: false }, { ...events[0], enabled: false }]);
  assert.equal(restarted.status().state, 'waiting');
});

test('an operator can queue a run while a background read is in progress', async t => {
  const fixture = await scenario(t);
  const a = await fixture.makeNode('controller');
  const b = await fixture.makeNode('executor');
  const { promise, resolve } = Promise.withResolvers();
  const read = a.context.api.dreameHistoryRun;
  t.mock.method(a.context.api, 'dreameHistoryRun', async (device, input) => {
    if (input.operation === 'read') await promise;
    return read(device, input);
  });
  const polling = a.tick();
  const id = randomUUID();
  const started = a.worker.command(a.context, 'start', plan.id, b.node, id);
  assert.equal(fixture.prepares.length, 0);
  resolve();
  await polling;
  assert.equal((await started).run.id, id);
  assert.equal(fixture.prepares.length, 1);
});

test('a controller receives the verified pause receipt from the computer running the stage', async t => {
  const fixture = await scenario(t);
  const controller = await fixture.makeNode('controller');
  const executor = await fixture.makeNode('executor');
  const submitted = await controller.worker.command(controller.context, 'start', plan.id, executor.node);
  await ticks(executor, 4);
  const request = randomUUID();
  const queued = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const response = Promise.withResolvers();
  let state = 'queued';
  controller.context.bridge.pendingManual = async () => ({ request, action: 'pause' });
  controller.context.bridge.decideManual = async (...args) => response.resolve(args);
  controller.context.api.dreameRunningControl = async (deviceId, operation, id, action) => {
    assert.deepEqual([deviceId, operation, id, action], [device, 'enqueue', request, 'pause']);
    queued.resolve();
    return state;
  };
  let delivered = 0;
  executor.context.api.dreameRunningControl = async (deviceId, operation, id, outcome) => {
    assert.equal(deviceId, device);
    if (operation === 'take' && state === 'queued') {
      state = 'claimed';
      return {
        request,
        action: 'pause',
        run: submitted.run.id,
        epoch: 2,
        stage: 0,
        expiresAt: deadline(true),
        serverNow: new Date().toISOString(),
      };
    }
    if (operation === 'finish') {
      assert.deepEqual([id, outcome], [request, 'verified']);
      state = outcome;
      settled.resolve();
    }
    return null;
  };
  executor.context.bridge.remoteControl = async command => {
    assert.deepEqual(
      [command.request, command.action, command.run, command.epoch, command.stage],
      [request, 'pause', submitted.run.id, 2, 0],
    );
    assert.ok(command.expires > Date.now());
    delivered++;
    return { status: 'verified' };
  };
  await controller.tick();
  await queued.promise;
  await executor.tick();
  await settled.promise;
  await controller.tick();
  assert.deepEqual(await response.promise, [request, null, 'verified']);
  await executor.tick();
  assert.equal(delivered, 1);
  assert.equal(fixture.motion.length, 1);
});

test('an uncertain shared pause is confirmed by readback without a physical retry', async t => {
  const fixture = await scenario(t, { sharedStageIntent: true });
  const controller = await fixture.makeNode('controller');
  const executor = await fixture.makeNode('executor');
  const submitted = await controller.worker.command(controller.context, 'start', plan.id, executor.node);
  await ticks(executor, 8);
  const request = randomUUID();
  const observed = Promise.withResolvers();
  const attempts = [];
  executor.context.api.dreameControlIntent = async (_, run, op, id, action) => {
    assert.equal(run, submitted.run.id);
    attempts.push(op);
    if (op === 'readback')
      return {
        request,
        action: 'pause',
        run,
        epoch: 2,
        stage: 0,
        expiresAt: deadline(true),
        serverNow: new Date().toISOString(),
      };
    assert.deepEqual([op, id, action], ['confirm_readback', request, 'pause']);
    fixture.controlIntent({ revision: 1, action: 'pause', status: 'verified' });
    observed.resolve();
    return 'verified';
  };
  executor.context.bridge.remoteControl = async command => {
    assert.equal(command.readOnly, true);
    return { status: 'verified' };
  };
  fixture.controlIntent({ revision: 1, action: 'pause', status: 'unknown' });
  await ticks(executor, 3);
  await observed.promise;
  await ticks(executor, 2);
  assert.deepEqual(attempts, ['readback', 'confirm_readback']);
  assert.equal(fixture.motion.length, 1);
});

test('a controller releases a settled pause before admitting a manual stop and waits for legacy permits', async t => {
  const { makeNode } = await scenario(t);
  const controller = await makeNode('controller');
  const pause = randomUUID(),
    stop = randomUUID();
  let completed = null;
  let held = true;
  let enqueues = 0;
  const decisions = [],
    operations = [];
  Object.assign(controller.context.bridge, {
    pendingManual: async () => ({ request: stop, action: 'stop' }),
    completedManual: async () => completed && { request: completed },
    acknowledgeManual: async request => {
      assert.equal(request, completed);
      completed = null;
    },
    decideManual: async (...args) => decisions.push(args),
  });
  Object.assign(controller.context.api, {
    dreameRunningControl: async (_, op, id, action) => {
      assert.deepEqual([op, id, action], ['enqueue', stop, 'stop']);
      enqueues++;
      return 'idle';
    },
    dreameClaimManualControl: async (_, request) => {
      operations.push(['claim', request]);
      return held ? null : { request, serverNow: new Date().toISOString(), expiresAt: deadline(true) };
    },
    dreameFinishManualControl: async (_, request) => {
      operations.push(['finish', request]);
      assert.equal(request, pause);
      held = false;
      return true;
    },
  });
  await controller.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(decisions, [], 'contention should keep the original stop waiting');
  completed = pause;
  await controller.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(operations, [
    ['claim', stop],
    ['finish', pause],
    ['claim', stop],
  ]);
  assert.equal(enqueues, 1, 'the waiting stop must not attach to a later run');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0][0], stop);
  assert.ok(decisions[0][1] > Date.now());
});

test('a returning computer checks the closed cloud run before releasing a stale local recovery record', async t => {
  const fixture = await scenario(t, { backupStop: true, canRestore: true });
  const controller = await fixture.makeNode('controller');
  const original = await fixture.makeNode('executor');
  const returning = await fixture.makeNode('controller');
  const submitted = await controller.worker.command(controller.context, 'start', plan.id, original.node);
  await ticks(original, 4);
  const local = await original.context.bridge.receipt();
  returning.context.bridge.receipt = async () => local;
  let reconciled = 0;
  returning.context.bridge.reconcileClosed = async (closed, proof) => {
    assert.equal(closed.runId, local.link.run);
    assert.equal(closed.state, 'cancelled');
    assert.equal(proof, unit);
    reconciled++;
    return { state: 'clear' };
  };
  await returning.tick();
  assert.equal(reconciled, 0, 'an active cloud run keeps local recovery');
  await controller.worker.command(controller.context, 'cancel', submitted.run.id);
  await ticks(original, 3);
  await returning.tick();
  assert.equal(reconciled, 1);
  assert.deepEqual(fixture.motion, [{ node: original.node, stage: 0 }]);
});

test('an executor that cannot run reports "unavailable" once instead of every turn, and an idle one reads the ledger rarely', async t => {
  const { makeNode } = await scenario(t);
  const executor = await makeNode('executor');
  const engine = randomUUID();
  const { api, bridge } = executor.context;
  const calls = [];
  const original = api.dreameHistoryRun;
  api.dreameHistoryRun = async (device, query) => {
    calls.push(query.operation);
    return original(device, query);
  };
  bridge.readiness = async () => ({ ready: false, reason: 'robotOffline', engine });
  await ticks(executor, 6);
  await new Promise(done => setTimeout(done, 20));
  assert.equal(
    calls.filter(operation => operation === 'unavailable').length,
    1,
    'a missing readiness row already means unavailable',
  );

  bridge.readiness = async () => ({ ready: true, engine, stopDispatch: null, mapHoldProtocol: null });
  calls.length = 0;
  executor.context.quiet = () => true;
  await ticks(executor, 1);
  await new Promise(done => setTimeout(done, 20));
  const first = calls.filter(operation => operation === 'presence').length;
  assert.equal(first, 1, 'becoming ready is reported at once');
  calls.length = 0;
  await ticks(executor, 6);
  assert.ok(
    calls.filter(operation => operation === 'presence').length <= 1,
    'an idle executor pulses every few seconds, not every turn',
  );
  assert.equal(
    calls.filter(operation => operation === 'read').length,
    0,
    'an idle executor does not read the ledger while its head is unchanged',
  );

  executor.context.quiet = () => false;
  calls.length = 0;
  await ticks(executor, 2);
  assert.ok(
    calls.some(operation => operation === 'read'),
    'a changed head resumes reading at once',
  );
});

test('the app hears within seconds that a robot that was busy is free again', async t => {
  const { makeNode } = await scenario(t);
  const executor = await makeNode('executor');
  const { api, bridge } = executor.context;
  let now = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  executor.context.quiet = () => true;
  const engine = randomUUID();
  bridge.project = async () => {};
  const ready = bridge.readiness;
  bridge.readiness = async () => ({ ready: false, reason: 'robotBusyOrMapRecovery', engine });
  const asked = [];
  // A computer with nothing to drive reads the ledger only to refresh the app's view.
  const original = api.dreameHistoryRun;
  api.dreameHistoryRun = async (id, query) => {
    if (query.operation === 'read' && asked.at(-1) !== now) asked.push(now);
    return original(id, query);
  };
  const turns = async count => {
    for (let turn = 0; turn < count; turn++) {
      await executor.tick();
      await new Promise(done => setTimeout(done, 1));
      now += 2500;
    }
  };
  // The interval grows; stop right where a long one begins.
  for (let turn = 0; turn < 60 && !(asked.length > 1 && asked.at(-1) - asked.at(-2) >= 20_000); turn++) await turns(1);
  assert.ok(asked.at(-1) - asked.at(-2) >= 20_000);
  bridge.readiness = ready;
  const freed = now;
  await turns(4);
  assert.ok(
    asked.some(at => at > freed),
    'the cloud is asked again without waiting for the slow interval',
  );
  const settled = asked.length;
  await turns(1);
  assert.equal(asked.length, settled, 'once, not on every turn');
});

// An executor that holds a map for a cleaning that the robot does by itself.
async function heldMap(t) {
  const run = await scenario(t, { mapHold: true, canRestore: true });
  const controller = await run.makeNode('controller');
  const executor = await run.makeNode('executor');
  run.setExtendedExecutor(executor.node);
  const id = randomUUID();
  assert.equal(await controller.fromDashboard({ format: 4, shortcut: plan }, id, true), 'submitted');
  await ticks(executor, 5);
  assert.equal(executor.worker.status().run.mapHeld, true);
  return { executor, cancel: () => controller.worker.command(controller.context, 'cancel', id) };
}

// Simulated minutes of supervisor turns, seen from the local app and from the cloud.
async function idleHousehold(t, { minutes = 10, fail = () => false, held = false } = {}) {
  const executor = held ? (await heldMap(t)).executor : await (await scenario(t)).makeNode('executor');
  const { api, bridge } = executor.context;
  let now = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  const gate = new SyncGate();
  executor.context.quiet = () => gate.current('dreame-run', readSafety);
  executor.context.readLedger = task => gate.read('dreame-run', task);
  let requests = 0;
  for (const [name, call] of Object.entries(api))
    api[name] = async (...input) => {
      requests++;
      if (fail(now, name, input[1]?.operation)) throw new Error('cloud unavailable');
      return call(...input);
    };
  const updates = [],
    unknown = [];
  bridge.project = async () => {
    updates.push(now);
  };
  bridge.projectUnknown = async () => {
    unknown.push(now);
  };
  const settle = async () => {
    for (let step = 0; step < 5; step++) await new Promise(setImmediate);
  };
  const started = now;
  // The agent asks every five minutes what changed, and nothing did.
  let asked = -Infinity;
  while (now - started < minutes * 60_000) {
    if (now - asked >= 300_000) {
      asked = now;
      requests++;
      if (!fail(now, 'syncHeads')) gate.observe(Object.fromEntries(scopes.map(scope => [scope, '1'])), 720_000);
      else {
        // As the agent does: the question is repeated soon, and the trust ends a while after it failed.
        asked = now - 270_000;
        gate.doubt(now + 90_000);
      }
    }
    await executor.tick();
    await settle();
    now += 2500;
  }
  const gaps = updates.map((at, index) => (updates[index + 1] ?? now) - at);
  return { requests, updates, unknown, longest: Math.max(...gaps) };
}

test("an idle household keeps the app's view fresh with few cloud requests", async t => {
  const { requests, unknown, longest } = await idleHousehold(t, { minutes: 60 });
  assert.ok(longest <= 7500, `the view was once ${longest} ms old; the app gives up after 15 seconds`);
  assert.deepEqual(unknown, []);
  // Every five minutes one report and one question of what changed; the rest are the first
  // reads, repeated with a growing pause because no computer is ready.
  assert.ok(requests <= 55, `${requests} requests in an hour`);
});

test('a map that is held for hours costs as little as an idle household', async t => {
  const { requests, unknown, longest } = await idleHousehold(t, { minutes: 60, held: true });
  assert.ok(longest <= 7500, `the view was once ${longest} ms old`);
  assert.deepEqual(unknown, []);
  assert.ok(requests <= 55, `${requests} requests in an hour`);
});

test('a run in play is reported every few seconds, and a computer that is closed says so', async t => {
  const { executor, cancel } = await heldMap(t);
  // The map cannot be restored for now, so its removal stays in play.
  executor.context.bridge.cleanup = async () => ({ state: 'conflict' });
  const calls = [];
  const original = executor.context.api.dreameHistoryRun;
  executor.context.api.dreameHistoryRun = async (id, query) => {
    calls.push(query.operation);
    return original(id, query);
  };
  let now = performance.now() + 300_000;
  t.mock.method(performance, 'now', () => now);
  executor.context.quiet = () => true;
  const reports = async seconds => {
    calls.length = 0;
    for (let turn = 0; turn < seconds; turn++) {
      await executor.tick();
      await new Promise(done => setTimeout(done, 1));
      now += 1000;
    }
    return calls.filter(operation => operation === 'presence').length;
  };
  assert.equal(await reports(50), 1, 'a held map waits for nobody');
  await cancel();
  executor.context.quiet = () => false;
  assert.ok((await reports(30)) >= 7, 'its removal needs a computer that is known to be there');
  calls.length = 0;
  await executor.worker.close();
  assert.equal(calls.at(-1), 'unavailable');
});

test('one failed request never reaches the app as a lost ledger', async t => {
  let calls = 0;
  const { unknown, longest } = await idleHousehold(t, { fail: () => ++calls % 9 === 0 });
  assert.deepEqual(unknown, []);
  assert.ok(longest < 15_000, `the view was once ${longest} ms old`);
});

test('a real outage is reported, is not met with a storm of requests and ends by itself', async t => {
  const from = 1_000_000 + 120_000,
    to = from + 600_000;
  let during = 0;
  const { unknown, updates } = await idleHousehold(t, {
    minutes: 15,
    fail: now => {
      if (now < from || now >= to) return false;
      during++;
      return true;
    },
  });
  assert.ok(
    unknown.length > 0 && unknown[0] >= from && unknown[0] < to,
    'the app learns that the ledger is unverified',
  );
  assert.ok(
    unknown[0] - updates.filter(at => at < unknown[0]).at(-1) > 12_000,
    'but only when its last proven view has aged',
  );
  assert.ok(during / 10 <= 25, `${during / 10} requests a minute during the outage`);
  assert.ok(
    updates.some(at => at >= to && at < to + 20_000),
    'the view returns soon after the cloud does',
  );
});

test('the app receives the program of a coordinated plan and an older engine still receives the run', async t => {
  assert.equal(planProgram({ format: 3, mode: 'sweepThenMop' }), 'sweepThenMop');
  assert.equal(planProgram({ format: 2, mode: 'mop', sweepPasses: 1 }), 'sweepThenMop');
  assert.equal(planProgram({ format: 2, mode: 'mop', sweepPasses: null }), 'mop');
  assert.equal(planProgram({ format: 4 }), null);
  const bodies = [];
  let current = true;
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    bodies.push(body);
    response.writeHead(!current && body.run?.program ? 422 : 204).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = dreameRunEndpoint(server.address().port, 'token', randomUUID(), randomUUID(), '1');
  const run = { runId: randomUUID(), state: 'dispatching', stage: 0, total: 2, controlPaused: false };
  await endpoint.project(run, true, true, true, true, null, false, 'sweepThenMop');
  assert.deepEqual(bodies, [
    {
      run: { id: run.runId, state: 'dispatching', stage: 0, total: 2, controlPaused: false, program: 'sweepThenMop' },
      regularPlansAvailable: true,
      regularPlansReady: true,
      mapHoldReady: true,
      shortcutReady: true,
    },
  ]);
  current = false;
  bodies.length = 0;
  await endpoint.project(run, true, true, true, true, null, false, 'sweepThenMop');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].run.program, undefined);
  assert.equal(bodies[1].run.id, run.runId);
  assert.equal(bodies[1].shortcutReady, true);
});
