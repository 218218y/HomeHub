import test from 'node:test';
import assert from 'node:assert/strict';
import {
  archiveHours,
  localInstants,
  localSeconds,
  timelineViewport,
  personSearchDays,
  coveredPersonTimes,
  findPersonAcrossDays,
} from '../public/archive-timeline.js';

test('continuous viewport clamps to day edges and supports second-level zoom', () => {
  assert.deepEqual(timelineViewport(0, 86400, 43200, 3600), { from: 41400, to: 45000 });
  assert.deepEqual(timelineViewport(0, 86400, 0, 1), { from: 0, to: 60 });
  assert.deepEqual(timelineViewport(0, 86400, 86400, 3600), { from: 82800, to: 86400 });
});

test('full-day viewport uses actual Israel clock day length across DST', () => {
  for (const [day, next, hours] of [
    ['2026-03-27', '2026-03-28', 23],
    ['2026-10-25', '2026-10-26', 25],
  ]) {
    const start = localSeconds(day, '00:00');
    const end = localSeconds(next, '00:00');
    assert.equal(end - start, hours * 3600);
    assert.deepEqual(timelineViewport(start, end, start, 100000), { from: start, to: end });
  }
});

test('an hour that starts during an existing clip keeps the original clip and covered seek point', () => {
  const day = '2026-11-26';
  const at = localSeconds(day, '15:00');
  const clip = { start: at - 120, duration: 300, event: true };
  const hours = archiveHours(day, [clip]);
  assert.deepEqual(hours[14].clips, [{ clip, at: clip.start }]);
  assert.deepEqual(hours[15].clips, [{ clip, at }]);
  assert.deepEqual(hours[16].clips, []);
  const midnight = localSeconds(day, '00:00');
  const crossing = { start: midnight - 10, duration: 30 };
  assert.deepEqual(archiveHours(day, [crossing])[0].clips, [{ clip: crossing, at: midnight }]);
});

test('the 23-hour day omits the skipped hour and the 25-hour day keeps repeated hours distinct', () => {
  assert.equal(
    archiveHours('2026-03-27', []).some(hour => hour.label === '02:00'),
    false,
  );
  const day = '2026-10-25';
  const starts = localInstants(day, '01:30');
  const clip = { start: starts[1], duration: 60, event: true };
  const repeated = archiveHours(day, [clip]).filter(hour => hour.label.startsWith('01:00'));
  assert.deepEqual(
    repeated.map(hour => hour.label),
    ['01:00 (1)', '01:00 (2)'],
  );
  assert.deepEqual(
    repeated.map(hour => hour.clips),
    [[], [{ clip, at: starts[1] }]],
  );
});

const personDay = '2026-11-24';
const knownDays = ['2026-11-22', '2026-11-24', '2026-11-25', '2026-11-21', '2026-11-23', '2026-11-23'];
const dayClip = day => ({ start: localSeconds(day, '00:00'), duration: 120 });
const event = (clip, offset, kind = 'person') => ({ atMs: (clip.start + offset) * 1000, kind });

test('person search visits only known recording days in chronological direction', () => {
  assert.deepEqual(personSearchDays(personDay, knownDays, -1), [personDay, '2026-11-23', '2026-11-22', '2026-11-21']);
  assert.deepEqual(personSearchDays(personDay, knownDays, 1), [personDay, '2026-11-25']);
});

test('person times are unique, sorted, within the day and actually covered by SD clips', () => {
  const clip = dayClip(personDay);
  assert.deepEqual(
    coveredPersonTimes(
      personDay,
      [clip],
      [event(clip, 30), event(clip, 5), event(clip, 30), event(clip, 60, 'motion'), event(clip, 121), event(clip, -1)],
    ),
    [clip.start + 5, clip.start + 30],
  );
});

test('previous skips empty days, motion-only days and uncovered events; stops at latest playable person', async () => {
  const visited = [];
  const found = await findPersonAcrossDays({
    day: personDay,
    days: knownDays,
    direction: -1,
    reference: dayClip(personDay).start + 80,
    signal: new AbortController().signal,
    async readDay(day) {
      visited.push(day);
      const clip = dayClip(day);
      return {
        clips: [clip],
        events:
          day === personDay
            ? [event(clip, 90)]
            : day === '2026-11-23'
              ? [event(clip, 50, 'motion'), event(clip, 150)]
              : [event(clip, 10), event(clip, 110)],
        partial: false,
      };
    },
  });
  assert.deepEqual(visited, [personDay, '2026-11-23', '2026-11-22']);
  assert.equal(found.at, dayClip('2026-11-22').start + 110);
  assert.equal(found.start, found.at - 8);
});

test('next selects earliest covered event on next day, without preroll moving to the previous date', async () => {
  const found = await findPersonAcrossDays({
    day: personDay,
    days: knownDays,
    direction: 1,
    reference: dayClip(personDay).start + 100,
    anchor: dayClip(personDay).start + 100,
    signal: new AbortController().signal,
    async readDay(day) {
      const clip = dayClip(day);
      return {
        clips: [{ start: clip.start - 10, duration: 130 }],
        events: day === personDay ? [event(clip, 100)] : [event(clip, 50), event(clip, 2)],
        partial: false,
      };
    },
  });
  assert.equal(found.at, dayClip('2026-11-25').start + 2);
  assert.equal(found.start, dayClip('2026-11-25').start);
});

test('incomplete metadata must not be treated as an empty day; abort stops scanning', async () => {
  const signal = new AbortController();
  let count = 0;
  const options = {
    day: personDay,
    days: knownDays,
    direction: -1,
    reference: dayClip(personDay).start + 100,
    signal: signal.signal,
  };
  assert.deepEqual(
    await findPersonAcrossDays({
      ...options,
      async readDay() {
        count++;
        return { clips: [], events: [], partial: true };
      },
    }),
    { incomplete: personDay },
  );
  assert.equal(count, 1);
  await assert.rejects(
    findPersonAcrossDays({
      ...options,
      async readDay() {
        count++;
        signal.abort();
        return { clips: [], events: [], partial: false };
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(count, 2);
});
