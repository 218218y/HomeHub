// The transitions of apps/dreame/docs/coordinated-run-states.md, as this computer chooses them.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  awaitsLateEvidence,
  needsCancelledStop,
  nextAction,
  observableBySuccessor,
  shortcutConsentExpired,
  shortcutGuard,
} from '../../platform/cluster/dreame-run-decision.mts';

const here = 'here';
const other = 'other';
const engine = { stageIntent: true, mapHold: true };
const envelope = {};
const at = seconds => new Date(1_800_000_000_000 + seconds * 1000).toISOString();

const run = (changes = {}) => ({
  state: 'ready',
  owner: here,
  candidate: here,
  dispatcher: here,
  serverNow: at(0),
  leaseUntil: at(10),
  recovery: null,
  observedEnd: null,
  pendingHistory: null,
  stageIntent: null,
  stageWitness: null,
  stageIntentProtocol: true,
  stageObservationProtocol: true,
  mapHold: false,
  controlPaused: false,
  boundarySuccessor: null,
  shortcut: null,
  ...changes,
});
const expired = { leaseUntil: at(0) };
const next = (changes, facts = {}) => nextAction(run(changes), { node: here, engine, ...facts });
const table = rows => {
  for (const [changes, expected, facts] of rows) assert.equal(next(changes, facts), expected, JSON.stringify(changes));
};

test('a ready run begins its stage, or is given back at the stage boundary', () => {
  table([
    [{}, 'begin'],
    [{ boundarySuccessor: other }, 'release'],
    [{ controlPaused: true }, 'wait'],
    [{ controlPaused: true, boundarySuccessor: other }, 'wait'],
    [{}, 'upgradeEngine', { engine: { ...engine, stageIntent: false } }],
    [{ stageIntentProtocol: false }, 'begin', { engine: { ...engine, stageIntent: false } }],
  ]);
});

test('a stage in the air is only observed, and closed by verified history', () => {
  table([
    [{ state: 'dispatching' }, 'observe'],
    [{ state: 'dispatching', recovery: envelope }, 'observe'],
    [{ state: 'dispatching', recovery: envelope, observedEnd: 'proof' }, 'observe'],
    [{ state: 'dispatching', recovery: envelope, pendingHistory: 'proof' }, 'confirm'],
  ]);
});

test('a review continues only from recorded evidence', () => {
  table([
    // No snapshot: no physical write was permitted.
    [{ state: 'review' }, 'requeue'],
    [{ state: 'review', dispatcher: null }, 'wait'],
    [{ state: 'review', recovery: envelope }, 'wait'],
    [{ state: 'review', recovery: envelope, observedEnd: 'proof' }, 'cleanup'],
    [{ state: 'review', recovery: envelope, observedEnd: 'proof', pendingHistory: 'proof' }, 'confirm'],
    [{ state: 'cancel_review', recovery: envelope }, 'cleanup'],
    [{ state: 'cancel_review', recovery: envelope, pendingHistory: 'proof' }, 'cleanup'],
    [{ state: 'cancel_review', dispatcher: null }, 'wait'],
  ]);
});

test('a map hold is confirmed from its snapshot, and needs an engine that can hold a map', () => {
  table([
    [{ mapHold: true, state: 'review', recovery: envelope }, 'confirmHold'],
    [{ mapHold: true, state: 'cancel_review', recovery: envelope }, 'cleanup'],
    [{ mapHold: true }, 'wait', { engine: { ...engine, mapHold: false } }],
    [{ mapHold: true, ...expired }, 'wait', { engine: { ...engine, mapHold: false } }],
  ]);
});

test('an expired lease is claimed only by the candidate, and in review only with something to go on', () => {
  const witnessed = { recovery: envelope, stageIntent: envelope, stageWitness: envelope };
  table([
    [expired, 'claim'],
    [{ ...expired, candidate: other }, 'yield'],
    [{ ...expired, owner: other, state: 'dispatching' }, 'claim'],
    [{ ...expired, state: 'review' }, 'claim'],
    [{ ...expired, state: 'review', recovery: envelope }, 'yield'],
    [{ ...expired, state: 'review', recovery: envelope, observedEnd: 'proof' }, 'claim'],
    [{ ...expired, state: 'review', recovery: envelope, pendingHistory: 'proof' }, 'claim'],
    [{ ...expired, state: 'review', ...witnessed }, 'claim'],
    [{ ...expired, state: 'cancel_review', recovery: envelope }, 'claim'],
    [{ ...expired, state: 'review', mapHold: true, recovery: envelope }, 'claim'],
  ]);
});

// Every combination of what a run can carry, so that no state reaches the robot by accident.
test('only the owner with a live lease and a ready engine ever acts', () => {
  const values = {
    state: ['ready', 'dispatching', 'review', 'cancel_review'],
    owner: [here, other, null],
    candidate: [here, other],
    dispatcher: [here, null],
    leaseUntil: [at(10), at(0)],
    recovery: [null, envelope],
    observedEnd: [null, 'proof'],
    pendingHistory: [null, 'proof'],
    mapHold: [false, true],
    controlPaused: [false, true],
    boundarySuccessor: [null, other],
  };
  let combinations = [{}];
  for (const [key, options] of Object.entries(values))
    combinations = combinations.flatMap(base => options.map(value => ({ ...base, [key]: value })));
  assert.equal(combinations.length, 6144);
  for (const changes of combinations) {
    const action = next(changes);
    const note = action + ' ' + JSON.stringify(changes);
    assert.equal(next(changes, { engine: null }), 'wait', note);
    if (changes.leaseUntil === at(0)) {
      assert.ok(action === 'yield' || (action === 'claim' && changes.candidate === here), note);
      continue;
    }
    if (changes.owner !== here) assert.equal(action, 'wait', note);
    // The robot may start a stage only from "ready", without a pause.
    if (action === 'begin') {
      assert.ok(changes.state === 'ready' && !changes.controlPaused && !changes.boundarySuccessor, note);
      assert.ok(!changes.pendingHistory, note);
    }
    // The map is written back only from a snapshot, and never while the stage may still be moving.
    if (action === 'cleanup') {
      assert.ok(changes.recovery && ['review', 'cancel_review'].includes(changes.state), note);
      assert.ok(changes.observedEnd || changes.state === 'cancel_review', note);
    }
    if (action === 'requeue') assert.ok(changes.recovery === null && changes.state !== 'dispatching', note);
    // A cancellation is final: it is never confirmed, begun or put back as work.
    if (changes.state === 'cancel_review') assert.ok(['wait', 'cleanup', 'requeue'].includes(action), note);
  }
});

test('evidence is looked for only where it can exist', () => {
  const review = { state: 'review', recovery: envelope };
  assert.equal(awaitsLateEvidence(run(review), here), true);
  assert.equal(awaitsLateEvidence(run(review), other), false);
  assert.equal(awaitsLateEvidence(run({ ...review, pendingHistory: 'proof' }), here), false);
  assert.equal(needsCancelledStop(run({ state: 'cancel_review', recovery: envelope })), true);
  assert.equal(needsCancelledStop(run({ state: 'cancel_review', recovery: envelope, mapHold: true })), false);
  const witnessed = { recovery: envelope, stageIntent: envelope, stageWitness: envelope };
  assert.equal(observableBySuccessor(run({ state: 'dispatching', ...witnessed })), false);
  assert.equal(observableBySuccessor(run({ state: 'dispatching', ...witnessed, ...expired })), true);
  assert.equal(observableBySuccessor(run({ state: 'review', ...witnessed, observedEnd: 'proof' })), false);
});

test('a shortcut hold ends with its consent, and is guarded by its own request only', () => {
  const native = { request: 'request', stages: 2, expires: Date.parse(at(0)) };
  const selected = { plan: { format: 4, release: true, native } };
  const shortcut = { request: 'request', admitted: null, held: null };
  const hold = { mapHold: true, shortcut };
  assert.equal(shortcutConsentExpired(run(hold), selected), true);
  assert.equal(shortcutConsentExpired(run({ ...hold, serverNow: at(-1) }), selected), false);
  assert.equal(shortcutConsentExpired(run({ ...hold, shortcut: { ...shortcut, admitted: 1 } }), selected), false);
  assert.equal(shortcutConsentExpired(run({ ...hold, state: 'cancel_review' }), selected), false);
  assert.equal(shortcutConsentExpired(run({ mapHold: true }), selected), false);
  assert.deepEqual(shortcutGuard(run(hold), selected), { ...shortcut, stages: 2 });
  assert.equal(shortcutGuard(run({ shortcut: { ...shortcut, request: 'other' } }), selected), null);
  assert.equal(shortcutGuard(run(hold), { plan: { ...selected.plan, release: undefined } }), null);
});
