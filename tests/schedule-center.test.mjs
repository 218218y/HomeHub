import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from '../hub/frontend/schedule-catalog.mts';
import { dueTracking, executeTracking } from '../platform/cluster/camera-rule-replica.mts';
const basic = { id: 'a', enabled: true, name: 'Schedule', time: '08:00', days: [5] };
test('Saturday maps to one source record in every app', () => {
  for (const app of ['lighting', 'climate']) assert.equal(catalog(app, [basic])[0].repeat, 'ש׳');
  assert.equal(catalog('switcher', { items: [{ ...basic, start: '08:00', end: '08:30' }] }, 'a', 'A')[0].repeat, 'ש׳');
  assert.equal(
    catalog(
      'dreame',
      { supported: true, items: [{ ...basic, weekly: true, days: [false, false, false, false, false, true, false] }] },
      'a',
      'A',
    )[0].repeat,
    'ש׳',
  );
  assert.match(
    catalog('aircare', { schedules: [{ id: 'a', value: { ...basic, device: 'a', days: 64, minute: 480 } }] })[0].repeat,
    /^ש׳/,
  );
  assert.throws(() => catalog('climate', [basic, basic]));
});
test('one time Jerusalem conversion and invalid response isolation', () => {
  assert.equal(catalog('climate', [{ ...basic, kind: 'once', at: '2026-12-01T22:10:00Z' }])[0].time, '00:10');
  assert.throws(() => catalog('lighting', [{ ...basic, time: '24:10' }]));
  assert.equal(catalog('lighting', [{ ...basic, skipping: true }])[0].state, 'דילוג חד־פעמי');
});
const rule = { setting: 'humanTracking', time: '08:00', days: 64, on: true };
test('tracking uses Israel wall time without depending on Intl punctuation', () => {
  assert.deepEqual(dueTracking([rule], new Date('2026-12-05T06:00:02Z')), rule);
  assert.equal(dueTracking([rule], new Date('2026-12-06T06:00:02Z')), undefined);
  assert.throws(() => dueTracking([{ ...rule, setting: 'format' }]));
});
test('only a claimed target sends, uncertain provider reply never replays', async t => {
  let writes = 0,
    claims = 0;
  const outcomes = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.body) {
      writes++;
      throw Error('lost');
    }
    return Response.json({ values: { humanTracking: false }, writable: ['humanTracking'], schedule: { id: 'a' } });
  });
  const api = {
    claimCameraRule: async () => (claims++ === 0 ? crypto.randomUUID() : null),
    finishCameraRule: async (_, o) => outcomes.push(o),
  };
  const run = (id = 'a') => executeTracking(api, 'http://127.0.0.1/settings', id, 1, rule);
  await run('other');
  assert.equal(claims, 0);
  await assert.rejects(run());
  await run();
  assert.equal(writes, 1);
  assert.deepEqual(outcomes, ['unconfirmed']);
});
test('historical thresholds require continuous observations and rearming', async () => {
  const { crossings } = await import('../hub/frontend/threshold.mts');
  const samples = [10, 35, 36, 37, 34, 36, 37, 25, 35, 39].map((pm25, i) => ({ time: i * 60, pm25 }));
  assert.deepEqual(crossings({ samples }, 35, 25, 1, 600), { events: [120, 540], count: 10, stale: false });
  assert.deepEqual(crossings({ samples: samples.filter(s => s.time !== 120) }, 35, 25, 1, 900).events, [540]);
  assert.throws(() => crossings({ samples: [samples[0], samples[0]] }, 35, 25, 1, 600));
});
