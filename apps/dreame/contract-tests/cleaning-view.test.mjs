import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleaningView } from '../apps/web/src/cleaningView.ts';
import { decodeSnapshot } from '../packages/api-contracts/decode.ts';
import { emptySnapshot } from '../packages/api-contracts/index.ts';

const vacuum = { program: 'sweepThenMop', activity: 'sweep', stage: 1, stages: 2, stageDone: false };
const mop = { ...vacuum, activity: 'mop', stage: 2 };
const base = { ...emptySnapshot, connection: 'online', phase: 'cleaning', cleaningJob: true, mode: 'sweepThenMop' };
// Every case goes through the decoder, as a real report does.
const view = (change, fresh = true) => cleaningView(decodeSnapshot({ ...base, ...change }), fresh);

test('mop after vacuuming at 94% of the vacuum stage names the stage and does not claim 94% of the program', () => {
  assert.deepEqual(view({ cleaningTask: vacuum, cleaningProgress: 94 }), {
    title: 'sweepThenMop',
    tone: 'active',
    note: undefined,
    activity: 'sweep',
    stage: 1,
    stages: 2,
    percent: 94,
    estimated: false,
    overall: 47,
    steps: [
      { state: 'current', activity: 'sweep' },
      { state: 'next', activity: 'mop' },
    ],
  });
});

test('the two stages, the wait between them and the end follow the robot', () => {
  assert.equal(view({ cleaningTask: vacuum, cleaningProgress: 100 }).note, undefined);
  const between = view({
    phase: 'docked',
    cleaningJob: false,
    cleaningTask: { ...vacuum, activity: null, stageDone: true },
  });
  assert.equal(between.note, 'cleaningNextStage');
  assert.equal(between.overall, 50);
  assert.deepEqual(
    between.steps.map(step => step.state),
    ['done', 'next'],
  );
  const washing = view({
    phase: 'stationBusy',
    stationStatus: 'stationWashing',
    cleaningTask: mop,
    cleaningProgress: null,
    cleaningEstimate: 0,
  });
  assert.deepEqual([washing.stage, washing.percent, washing.overall, washing.note], [2, 0, 50, undefined]);
  const second = view({ cleaningTask: mop, cleaningProgress: 2 });
  assert.deepEqual([second.stage, second.percent, second.overall], [2, 2, 51]);
  assert.deepEqual(
    second.steps.map(step => step.state),
    ['done', 'current'],
  );
  assert.equal(view({ phase: 'docked', cleaningJob: false, cleaningTask: null }), undefined);
});

test('pauses, faults and station trips change nothing but the colour', () => {
  const cleaning = view({ cleaningTask: vacuum, cleaningProgress: 40 });
  for (const [change, tone] of [
    [{ phase: 'paused' }, 'paused'],
    [{ phase: 'error' }, 'alert'],
    [{ phase: 'returning' }, 'active'],
    [{ phase: 'stationBusy', stationStatus: 'stationWashing' }, 'active'],
    [{ phase: 'stationBusy', stationStatus: 'stationIdle' }, 'active'],
  ])
    assert.deepEqual(view({ ...change, cleaningTask: vacuum, cleaningProgress: 40 }), { ...cleaning, tone });
});

test('what was not reported is left out', () => {
  const unknown = view({ cleaningTask: { ...vacuum, activity: null, stage: null }, cleaningProgress: 30 });
  assert.deepEqual(
    [unknown.stage, unknown.stages, unknown.percent, unknown.overall, unknown.steps],
    [undefined, 2, 30, undefined, []],
  );
  assert.equal(view({ cleaningTask: vacuum }).note, 'cleaningPercentPending');
  assert.equal(view({ cleaningTask: vacuum, phase: 'stationBusy' }).note, undefined);
  const stale = view({ connection: 'stale', cleaningTask: null, cleaningProgress: 94 });
  assert.deepEqual(
    [stale.title, stale.stage, stale.percent, stale.note],
    ['cleaningProgramUnknown', undefined, undefined, 'cleaningProgressUnavailable'],
  );
  const shortcut = view({
    cleaningTask: { program: 'shortcut', activity: 'mop', stage: null, stages: null, stageDone: false },
    cleaningProgress: 30,
  });
  assert.deepEqual(
    [shortcut.title, shortcut.activity, shortcut.stage, shortcut.overall],
    ['cleaningProgramShortcut', 'mop', undefined, undefined],
  );
  assert.throws(() => decodeSnapshot({ ...base, cleaningTask: { ...vacuum, stage: 3 } }));
});

test('the covered floor stands in for a percentage that the robot did not report', () => {
  const estimate = view({ cleaningTask: vacuum, cleaningProgress: null, cleaningEstimate: 40 });
  assert.deepEqual(
    [estimate.percent, estimate.estimated, estimate.overall, estimate.note],
    [40, true, 20, 'cleaningPercentEstimated'],
  );
  assert.deepEqual(view({ cleaningTask: vacuum, cleaningEstimate: 40, phase: 'stationBusy' }), estimate);
  const reported = view({ cleaningTask: vacuum, cleaningProgress: 0, cleaningEstimate: 40 });
  assert.deepEqual([reported.percent, reported.estimated, reported.note], [0, false, undefined]);
  const stale = view({ connection: 'stale', cleaningTask: null, cleaningEstimate: 40 });
  assert.deepEqual([stale.percent, stale.estimated], [undefined, false]);
  assert.throws(() => decodeSnapshot({ ...base, cleaningEstimate: 101 }));
});

test('a shortcut names every stage, and 100% of the first one is not the end', () => {
  const task = {
    program: 'shortcut',
    activity: 'sweep',
    stage: 1,
    stages: 2,
    stageDone: false,
    stageActivities: ['sweep', 'mop'],
  };
  const first = view({ cleaningTask: task, cleaningProgress: 100 });
  assert.deepEqual([first.stage, first.stages, first.overall, first.note], [1, 2, 50, undefined]);
  assert.deepEqual(first.steps, [
    { state: 'current', activity: 'sweep' },
    { state: 'next', activity: 'mop' },
  ]);
  const second = view({ cleaningTask: { ...task, activity: 'mop', stage: 2 }, cleaningProgress: 10 });
  assert.deepEqual([second.activity, second.overall, second.steps[0].state], ['mop', 55, 'done']);
  // Rooms with different modes leave their stage with its number alone.
  const mixed = view({
    cleaningTask: { ...task, activity: null, stageActivities: [null, 'mop'] },
    cleaningProgress: 5,
  });
  assert.deepEqual(mixed.steps, [{ state: 'current' }, { state: 'next', activity: 'mop' }]);
  assert.throws(() => decodeSnapshot({ ...base, cleaningTask: { ...task, stageActivities: ['sweep'] } }));
});

test('a program of one stage has no program estimate', () => {
  const shown = view({
    mode: 'mop',
    cleaningTask: { program: 'mop', activity: 'mop', stage: 1, stages: 1, stageDone: false },
    cleaningProgress: 63,
  });
  assert.deepEqual([shown.title, shown.percent, shown.overall, shown.steps], ['mop', 63, undefined, []]);
});

test('separate passes use the stages of the run, not the mode the robot has for one of them', () => {
  const sharedRun = {
    id: 'run',
    state: 'dispatching',
    stage: 1,
    total: 3,
    controlPaused: false,
    program: 'sweepThenMop',
  };
  const single = { program: 'mop', activity: 'mop', stage: 1, stages: 1, stageDone: false };
  const running = { mode: 'mop', cleaningTask: single, cleaningProgress: 42, sharedRun };
  const shown = view(running);
  assert.deepEqual(
    [shown.title, shown.activity, shown.stage, shown.stages, shown.percent, shown.overall],
    ['sweepThenMop', 'mop', 2, 3, 42, 47],
  );
  assert.deepEqual(
    shown.steps.map(step => step.state),
    ['done', 'current', 'next'],
  );
  for (const change of [{ state: 'ready' }, { stationPending: true }, { startUnconfirmed: true }]) {
    const waiting = view({ ...running, sharedRun: { ...sharedRun, ...change } });
    assert.deepEqual([waiting.percent, waiting.activity, waiting.note], [undefined, undefined, 'cleaningNextStage']);
  }
  const unverified = view(running, false);
  assert.deepEqual(
    [unverified.stage, unverified.percent, unverified.note],
    [undefined, undefined, 'cleaningProgressUnavailable'],
  );
  const local = view({
    ...running,
    sharedRun: null,
    localRun: { stage: 0, total: 2, program: 'sweepThenMop' },
    cleaningTask: { ...single, program: 'sweep', activity: 'sweep' },
  });
  assert.deepEqual([local.title, local.stage, local.stages, local.overall], ['sweepThenMop', 1, 2, 21]);
  // A map restriction held for a person is not a cleaning program.
  assert.equal(view({ ...running, sharedRun: { ...sharedRun, stage: 0, total: 1, mapHold: 'held' } }).title, 'mop');
});
