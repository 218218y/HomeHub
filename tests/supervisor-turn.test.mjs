// The supervisor carries every application, so a failing step of its loop must stay contained.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { faultCode } from '../platform/faults.mts';
import { Incidents } from '../platform/incidents.mts';
import { SupervisorTurn } from '../platform/supervisor-turn.mts';

const ordinary = ['agent', 'schedules', 'backup', 'components'];

function fixture(changes = {}) {
  const calls = [],
    failed = [],
    codes = [],
    recovered = [];
  const state = { closing: false, trial: false, now: 0, fail: new Map(), ...changes };
  const step = (name, options = {}) => ({
    name,
    ...options,
    run: () => {
      calls.push(name);
      const failure = state.fail.get(name);
      if (failure === 'throw') throw new Error(name);
      if (failure === 'reject') return Promise.reject(new Error(name));
      return state.run?.(name);
    },
  });
  const turn = new SupervisorTurn(
    {
      closing: () => state.closing,
      always: [step('gateway', { detached: true })],
      trial: async () => {
        if (state.fail.has('platform-trial')) throw new Error('platform-trial');
        return state.trial;
      },
      duringTrial: [step('trial-verification')],
      recovery: step('recovery'),
      ordinary: ordinary.map(name => step(name, { detached: name === 'backup' })),
    },
    new Incidents(
      (_id, action, error) => {
        failed.push([action.replace('loop:', ''), error.message]);
        codes.push(faultCode(error));
      },
      (_id, action) => recovered.push(action.replace('loop:', '')),
      () => state.now,
    ),
    state.wait,
    state.clock,
  );
  return { turn, state, calls, failed, codes, recovered };
}

test('a failure injected into any step stops neither the other steps nor the next turn', async () => {
  for (const kind of ['throw', 'reject']) {
    for (const name of ['gateway', ...ordinary]) {
      const { turn, state, calls, failed } = fixture({ fail: new Map([[name, kind]]) });
      await turn.run();
      await settle();
      assert.deepEqual(calls, ['gateway', 'recovery', ...ordinary], name + ' ' + kind);
      assert.deepEqual(failed, [[name, name]]);
      state.fail.clear();
      calls.length = 0;
      await turn.run();
      assert.deepEqual(calls, ['gateway', ...ordinary]);
    }
  }
});

test('no component is touched while recovery fails or the trial state is unknown', async () => {
  const recovery = fixture({ fail: new Map([['recovery', 'reject']]) });
  await recovery.turn.run();
  assert.deepEqual(recovery.calls, ['gateway', 'recovery']);
  assert.equal(recovery.turn.recoveryDone, false);
  recovery.state.fail.clear();
  await recovery.turn.run();
  assert.deepEqual(recovery.calls.slice(2), ['gateway', 'recovery', ...ordinary]);
  assert.equal(recovery.turn.recoveryDone, true);

  const unknown = fixture({ fail: new Map([['platform-trial', 'reject']]) });
  await unknown.turn.run();
  assert.deepEqual(unknown.calls, ['gateway']);
  assert.deepEqual(unknown.failed, [['platform-trial', 'platform-trial']]);
});

test('a failed recovery at startup is not contained', async () => {
  const { turn, failed } = fixture({ fail: new Map([['recovery', 'reject']]) });
  await assert.rejects(turn.recover(), /recovery/);
  assert.equal(turn.recoveryDone, false);
  assert.deepEqual(failed, []);
});

test('a trial Platform only verifies, and recovers once when it is committed', async () => {
  const { turn, state, calls } = fixture({ trial: true });
  await turn.run();
  assert.deepEqual(calls, ['gateway', 'trial-verification']);
  state.trial = false;
  calls.length = 0;
  await turn.run();
  await turn.run();
  assert.deepEqual(calls, ['gateway', 'recovery', ...ordinary, 'gateway', ...ordinary]);
});

test('a step that keeps failing is reported once, and its return after a quiet minute', async () => {
  const { turn, state, failed, recovered } = fixture({ fail: new Map([['schedules', 'reject']]) });
  const turnAt = async now => {
    state.now = now;
    await turn.run();
  };
  await turnAt(0);
  await turnAt(2500);
  state.fail.clear();
  await turnAt(5000);
  state.fail.set('schedules', 'throw');
  await turnAt(7500);
  state.fail.clear();
  await turnAt(60000);
  assert.deepEqual([failed.length, recovered], [1, []]);
  await turnAt(67500);
  assert.deepEqual(recovered, ['schedules']);
  state.fail.set('schedules', 'reject');
  await turnAt(70000);
  assert.equal(failed.length, 2);
});

test('a detached step does not hold the turn and never runs twice at once', async () => {
  const held = Promise.withResolvers();
  const { turn, state, calls } = fixture();
  state.run = name => (name === 'backup' ? held.promise : undefined);
  await turn.run();
  await turn.run();
  assert.equal(calls.filter(name => name === 'backup').length, 1);
  assert.equal(calls.filter(name => name === 'components').length, 2);
  held.resolve();
  await settle();
  await turn.run();
  assert.equal(calls.filter(name => name === 'backup').length, 2);
});

test('a step that never ends is reported, left behind and not started again', async () => {
  let finish;
  const { turn, state, calls, failed, codes, recovered } = fixture({
    wait: 20,
    run: name => (name === 'schedules' ? new Promise(resolve => (finish = resolve)) : undefined),
  });
  await turn.run();
  assert.deepEqual(calls, ['gateway', 'recovery', ...ordinary]);
  assert.deepEqual(failed, [['schedules', 'schedules has not finished and is no longer waited for']]);
  assert.deepEqual(codes, ['stepUnfinished']);
  calls.length = 0;
  await turn.run();
  assert.deepEqual(calls, ['gateway', 'agent', 'backup', 'components']);
  assert.equal(failed.length, 1);
  state.run = undefined;
  state.now += 60_000;
  finish();
  await settle();
  assert.deepEqual(recovered, ['schedules']);
  calls.length = 0;
  await turn.run();
  assert.deepEqual(calls, ['gateway', ...ordinary]);
});

test('a step that was interrupted by the sleep of the computer is not reported as stuck', async () => {
  let finish;
  let readings = 0;
  const { turn, calls, failed } = fixture({
    wait: 20,
    // The first wait seems to take ten minutes. The step ends as soon as a new wait begins.
    clock: () => {
      if (!finish) return 0;
      if (++readings === 3) finish();
      return readings === 1 ? 0 : 600_000;
    },
    run: name => (name === 'schedules' ? new Promise(resolve => (finish = resolve)) : undefined),
  });
  await turn.run();
  assert.deepEqual(failed, []);
  assert.ok(readings >= 3);
  assert.deepEqual(calls, ['gateway', 'recovery', ...ordinary]);
});

test('no component is touched while recovery never ends', async () => {
  const { turn, calls, failed } = fixture({
    wait: 20,
    run: name => (name === 'recovery' ? new Promise(() => {}) : undefined),
  });
  await turn.run();
  await turn.run();
  assert.deepEqual(calls, ['gateway', 'recovery', 'gateway']);
  assert.equal(failed.length, 1);
  assert.equal(turn.recoveryDone, false);
});

test('a shutdown that begins during a turn starts no further step', async () => {
  const { turn, state, calls } = fixture();
  state.run = name => {
    if (name === 'agent') state.closing = true;
  };
  await turn.run();
  assert.deepEqual(calls, ['gateway', 'recovery', 'agent']);
  await turn.run();
  assert.equal(calls.length, 3);
});

test('the supervisor loop awaits nothing outside the contained turn', async () => {
  const source = await readFile(new URL('../platform/supervisor.mts', import.meta.url), 'utf8');
  const loop = source.slice(source.indexOf('while (true) {')).replaceAll('\r\n', '\n');
  assert.equal(
    loop,
    'while (true) {\n  turnStarted = performance.now();\n  await turn.run();\n  await sleepUntilWoken(2500);\n}\n',
  );
});

test('the supervisor ignores no failure without a stated reason', async () => {
  const source = await readFile(new URL('../platform/supervisor.mts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.catch\(\(\) => \{\s*\}\)|catch(?: \(\w+\))? \{\s*\}/);
});
