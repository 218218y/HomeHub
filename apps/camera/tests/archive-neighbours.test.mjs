import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { neighbourDays } from '../public/archive-neighbours.js';

const settle = async () => {
  for (let i = 0; i < 5; i++) await turn();
};
const clip = [{ start: 100, duration: 60 }];

function fixture(overrides = {}) {
  const reads = [],
    shown = [],
    clock = { now: 1000 };
  const neighbours = neighbourDays({
    async readClips(day) {
      reads.push('clips ' + day);
      return clip;
    },
    async readPeople(day) {
      reads.push('people ' + day);
      return [120];
    },
    mayReadPeople: () => true,
    show: days => shown.push(days),
    now: () => clock.now,
    ...overrides,
  });
  return { neighbours, reads, shown, clock };
}

test('neighbouring days are read closest first, once, and shown with their markers', async () => {
  const { neighbours, reads, shown, clock } = fixture();
  neighbours.want(['day-2', 'day-1']);
  neighbours.want(['day-2', 'day-1']);
  await settle();
  assert.deepEqual(
    reads.filter(value => value.startsWith('clips')),
    ['clips day-2', 'clips day-1'],
  );
  assert.deepEqual(
    reads.filter(value => value.startsWith('people')),
    ['people day-2', 'people day-1'],
  );
  assert.deepEqual(
    shown.at(-1),
    ['day-2', 'day-1'].map(day => ({ day, clips: clip, people: [120] })),
  );
  const count = reads.length;
  neighbours.want(['day-1']);
  await settle();
  assert.equal(reads.length, count, 'a fresh day is not read again while dragging');
  clock.now += 120001;
  neighbours.want(['day-1']);
  await settle();
  assert.deepEqual(reads.slice(count), ['clips day-1', 'people day-1']);
});

test('markers wait for the selected day, and a failed read keeps what is shown until its retry', async () => {
  let allowed = false,
    fail = false;
  const { neighbours, reads, shown, clock } = fixture({
    mayReadPeople: () => allowed,
    async readClips(day) {
      reads.push('clips ' + day);
      if (fail) throw new Error('offline');
      return clip;
    },
  });
  neighbours.want(['day-1']);
  await settle();
  assert.deepEqual(reads, ['clips day-1']);
  allowed = true;
  neighbours.resume();
  await settle();
  assert.deepEqual(reads, ['clips day-1', 'people day-1']);
  fail = true;
  clock.now += 120001;
  neighbours.want(['day-1']);
  await settle();
  assert.deepEqual(shown.at(-1), [{ day: 'day-1', clips: clip, people: [120] }]);
  const count = reads.filter(value => value.startsWith('clips')).length;
  neighbours.want(['day-1']);
  await settle();
  assert.equal(
    reads.filter(value => value.startsWith('clips')).length,
    count,
    'dragging does not hammer a failed read',
  );
});

test('changing camera drops late answers and starts clean', async () => {
  const gate = Promise.withResolvers();
  let signal;
  const { neighbours, shown } = fixture({
    async readClips(day, value) {
      signal ??= value;
      await gate.promise;
      return clip;
    },
  });
  neighbours.keep('selected', clip, [130]);
  neighbours.want(['day-1']);
  neighbours.clear();
  assert.equal(signal.aborted, true);
  gate.resolve();
  await settle();
  assert.deepEqual(shown.at(-1), []);
  neighbours.want(['day-1']);
  await settle();
  assert.equal(shown.at(-1)[0].day, 'day-1');
});
