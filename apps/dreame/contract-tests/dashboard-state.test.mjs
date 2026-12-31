import assert from 'node:assert/strict';
import test from 'node:test';
import { receiptNotice, refusalNotice, unsettledNotice } from '../apps/web/src/robot/commandNotice.ts';
import { cleaningPlan, separateStatus, startNotice } from '../apps/web/src/robot/cleaningPlan.ts';
import { robotAccess, robotFaults, robotState } from '../apps/web/src/robot/robotState.ts';

const clock = 1_000_000;
const docked = {
  phase: 'docked',
  connection: 'online',
  device: { id: 'robot' },
  mode: 'sweepThenMop',
  station: [],
  deviceSettings: { customizedCleaning: false },
};
const coordinated = {
  ...docked,
  coordinationArmed: true,
  coordinationUpdatedAt: clock,
  coordinatedPlansAvailable: true,
  coordinatedPlansReady: true,
};
const run = { id: 'run', state: 'dispatching', stage: 0, total: 2 };
const separate = { scope: 'all', rooms: [], zones: [], sweepPasses: 2, mopPasses: 1, independent: true };
const map = { id: 'floor', revision: '7', usable: true };

function decide(snapshot, { selection = separate, demo = false, flight = {}, access = {}, ...rest } = {}) {
  const robot = robotState(snapshot, demo, clock);
  const allowed = robotAccess({
    snapshot,
    demo,
    viewOnly: false,
    authBusy: false,
    available: true,
    streamLost: false,
    csrf: 'token',
    sharedRun: robot.sharedRun,
    ...access,
  });
  const plan = cleaningPlan({
    snapshot,
    demo,
    robot,
    access: allowed,
    map,
    selection,
    flight: { pending: false, stopping: false, ...flight },
    ...rest,
  });
  return {
    robot,
    access: allowed,
    plan,
    status: separateStatus(plan, robot, selection, snapshot, demo),
    notice: startNotice(plan, robot, selection, snapshot),
  };
}

test('a running job is observed: it locks the choice and offers its own pause', () => {
  const { robot, plan } = decide({ ...docked, phase: 'cleaning' });
  assert.equal(robot.scopeLocked, true);
  assert.equal(robot.jobAction, 'pause');
  assert.equal(plan.canStart, true);
  assert.equal(plan.startReady, false);
  assert.equal(plan.scopeNeedsStop, true);
});

test('a job that is at the station, or asleep, is paused and continued like one on the floor', () => {
  const washing = decide({ ...docked, phase: 'stationBusy', cleaningJob: true, canCancel: true, jobControl: 'pause' });
  assert.equal(washing.robot.jobAction, 'pause');
  assert.deepEqual([washing.plan.canStart, washing.plan.jobDisabled], [true, false]);
  const asleep = decide({ ...docked, phase: 'idle', cleaningJob: true, canCancel: true, jobControl: 'resume' });
  assert.equal(asleep.robot.jobAction, 'resume');
  assert.equal(decide({ ...docked, jobControl: null }).robot.jobAction, undefined);
});

test('coordination that is sixteen seconds old is not a permission to start', () => {
  const fresh = decide({ ...coordinated, coordinationUpdatedAt: clock - 15_999 });
  assert.equal(fresh.plan.canStart, true);
  assert.equal(fresh.plan.coordinatedCommand?.kind, 'coordinatedClean');
  const old = decide({ ...coordinated, coordinationUpdatedAt: clock - 16_000 });
  assert.equal(old.plan.canStart, false);
  assert.equal(old.notice, 'coordinatedStatusStale');
  assert.equal(decide({ ...coordinated, coordinationUnknown: true }).plan.canStart, false);
});

test('separate counts need a plan, a map in use and known robot settings', () => {
  assert.equal(decide(docked).status, 'independentNeedsCoordination');
  assert.equal(decide(coordinated, { map: { ...map, usable: false } }).plan.coordinatedCommand, undefined);
  assert.equal(decide({ ...coordinated, deviceSettings: {} }).notice, 'coordinatedSettingsUnavailable');
  assert.equal(
    decide({ ...coordinated, deviceSettings: { customizedCleaning: true } }).notice,
    'coordinatedCustomizedOn',
  );
  assert.equal(decide(coordinated, { selection: { ...separate, scope: 'rooms' } }).status, 'independentSelectRooms');
});

test('drying is given up only for a start that would then be possible', () => {
  const drying = { ...coordinated, phase: 'stationBusy', stationStatus: 'stationDrying', station: ['stopDry'] };
  const ready = decide(drying);
  assert.equal(ready.plan.yieldStart, true);
  assert.equal(ready.notice, 'startStopsDrying');
  assert.equal(ready.plan.startReady, false);
  assert.equal(decide({ ...drying, deviceSettings: {} }).plan.yieldStart, false);
  assert.equal(decide(drying, { flight: { pending: true } }).plan.yieldStart, false);
});

test('only manual temporary zones offer furniture editing while the map is held', () => {
  const hold = { ...run, state: 'review', mapHold: 'held', nativeHoldControl: true, mapHeld: true };
  const snapshot = { ...coordinated, exclusionBusy: true, sharedRun: hold };
  assert.equal(decide(snapshot).robot.manualHold, hold.id);
  assert.equal(decide(snapshot).robot.exclusionBusy, false);
  assert.equal(decide({ ...docked, localMapHeld: true }).robot.manualHold, 'local');
  assert.equal(decide(docked).robot.manualHold, undefined);
  // A late report of the ledger closes the writes, and still names the hold the draft belongs to.
  const late = decide({ ...snapshot, coordinationUnknown: true }).robot;
  assert.deepEqual([late.manualHold, late.exclusionBusy], [hold.id, true]);
  for (const change of [
    { forShortcut: true },
    { mapHold: 'removing' },
    { mapHold: 'applying' },
    { mapHold: 'review' },
  ]) {
    assert.equal(decide({ ...snapshot, sharedRun: { ...hold, ...change } }).robot.manualHold, undefined);
  }
});

test('a shared run holds the robot; only its own pause and stop stay open', () => {
  const held = decide({ ...coordinated, phase: 'cleaning', sharedRun: { ...run, durableControl: true } });
  assert.equal(held.robot.exclusionBusy, true);
  assert.equal(held.plan.disabled, true);
  assert.equal(held.plan.jobDisabled, false);
  assert.equal(held.plan.stopDisabled, false);
  const ending = decide({ ...coordinated, phase: 'cleaning', sharedRun: { ...run, state: 'cancel_review' } });
  assert.equal(ending.robot.jobAction, undefined);
  assert.equal(ending.plan.jobDisabled, true);
});

test('a requested pause turns the button over before the robot reports it', () => {
  const controlIntent = { status: 'pending', action: 'pause' };
  const { robot } = decide({
    ...coordinated,
    phase: 'cleaning',
    sharedRun: { ...run, durableControl: true, controlIntent },
  });
  assert.equal(robot.jobAction, 'resume');
  assert.deepEqual(robot.pendingControl, controlIntent);
});

test('an account that only views, and a lost connection, take no command', () => {
  for (const access of [{ viewOnly: true }, { authBusy: true }, { available: false }]) {
    const { access: allowed, plan } = decide(docked, { access });
    assert.equal(allowed.canControl, false);
    assert.equal(allowed.canStop, false);
    assert.equal(plan.disabled, true);
  }
  // A stop is still worth trying while only the live updates are missing.
  const lost = decide(docked, { access: { streamLost: true } });
  assert.equal(lost.access.canControl, false);
  assert.equal(lost.access.canStop, true);
});

test('faults that the attention list already tells are not shown twice', () => {
  const faults = [
    { code: 1, meaning: 5 },
    { code: 2, meaning: 68 },
  ];
  assert.deepEqual(robotFaults({ phase: 'docked', faults }), faults);
  assert.deepEqual(robotFaults({ phase: 'docked', faults, attention: [] }), [faults[1]]);
  assert.deepEqual(robotFaults({ phase: 'error', faults, attention: [] }), []);
  assert.deepEqual(robotFaults({ phase: 'docked', warning: 9 }), [{ code: 9, meaning: 9 }]);
});

test('an answer that proves nothing is never shown as a refusal', () => {
  const idle = { mapHold: false, localExecution: false };
  assert.equal(receiptNotice({ kind: 'stop' }, 'unknown', idle), 'stopUnconfirmed');
  assert.equal(receiptNotice({ kind: 'dock' }, 'unknown', idle), 'unknownReceipt');
  assert.equal(unsettledNotice({ kind: 'stop' }, undefined), 'stopUnconfirmed');
  assert.equal(unsettledNotice({ kind: 'dock' }, { status: 'pending' }), 'unknownReceipt');
  assert.equal(unsettledNotice({ kind: 'dock' }, { status: 'notDispatched' }), 'notDispatched');
});

test('each accepted, submitted and verified command has its own text', () => {
  const at = (data, status, state = {}) => receiptNotice(data, status, { mapHold: false, ...state });
  assert.equal(at({ kind: 'coordinatedClean' }, 'submitted'), 'coordinatedQueued');
  assert.equal(at({ kind: 'coordinatedClean' }, 'submitted', { localExecution: true }), 'localExecutionQueued');
  assert.equal(at({ kind: 'coordinatedShortcut', mapOnly: true }, 'submitted'), 'mapHoldApplying');
  assert.equal(at({ kind: 'coordinatedStop' }, 'accepted'), 'coordinatedStopAccepted');
  assert.equal(at({ kind: 'coordinatedStop' }, 'accepted', { mapHold: true }), 'mapHoldRemoving');
  assert.equal(at({ kind: 'removeMapHold' }, 'accepted'), 'mapHoldRemoving');
  assert.equal(at({ kind: 'coordinatedPause' }, 'verified'), 'coordinatedControlConfirmed');
  assert.equal(at({ kind: 'editMap' }, 'verified'), 'editSaved');
  assert.equal(at({ kind: 'mode' }, 'verified'), 'verified');
  assert.equal(at({ kind: 'rooms' }, 'roomOrderUnconfirmed'), 'roomOrderUnconfirmed');
});

test('a refusal keeps the reason of the service, or names the command that was refused', () => {
  const split = { kind: 'editMap', edit: { kind: 'splitRoom' } };
  assert.equal(refusalNotice(split, { status: 409, message: 'conflict' }), 'conflict');
  assert.equal(refusalNotice(split, { status: 400, message: 'commandError' }), 'splitRoomRejected');
  assert.equal(refusalNotice({ kind: 'zone' }, { status: 400, message: 'commandError' }), 'zoneRejected');
  assert.equal(refusalNotice({ kind: 'resume' }, { status: 400, message: 'commandError' }), 'resumeRejected');
  assert.equal(refusalNotice({ kind: 'dock' }, { status: 400, message: 'commandError' }), 'commandError');
});
