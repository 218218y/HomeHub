import assert from 'node:assert/strict';
import test from 'node:test';
import { createServiceCheck, describeCameraHealth } from '../public/camera-service-check.js';
import { addPlaybackTotals, finishFreeze, finishWatching } from '../public/playback-metrics.js';

const healthy = {
  go2rtc: { available: true, streamsReadable: true, version: '1.9.9' },
  device: { sessions: 2, processes: 1, manifestVerified: false },
};

test('the service summary names the engine, the recording tool and its connections', () => {
  assert.equal(describeCameraHealth(healthy), 'go2rtc 1.9.9 · מנוע ההקלטות זמין · 2 חיבורים ישירים · 1 תהליכי מצלמות');
  assert.match(describeCameraHealth({ ...healthy, go2rtc: { available: false } }), /^go2rtc אינו זמין · /);
  assert.match(
    describeCameraHealth({ ...healthy, device: { ...healthy.device, issue: 'missingExecutable' } }),
    /מנוע ההקלטות חסר/,
  );
});

test('a camera address used by a second device is named with that device', () => {
  const conflicts = [
    { host: '192.168.1.3', other: '7c:b8:e6:00:00:02' },
    { host: '<b>', other: '7c:b8:e6:00:00:02' },
    { host: '192.168.1.4' },
  ];
  const text = describeCameraHealth({ ...healthy, device: { ...healthy.device, addressConflicts: conflicts } });
  assert.match(text, /כתובת המצלמה 192\.168\.1\.3 משמשת גם מכשיר נוסף \(7c:b8:e6:00:00:02\)/);
  assert.equal(text.match(/משמשת גם/g).length, 1);
  assert.doesNotMatch(text, /<b>/);
});

test('build details appear only for a verified manifest and only in their expected shape', () => {
  const build = { baseVersion: '1.2.3', backportVersion: '<script>', sha256: 'a'.repeat(64), go2rtcLibrary: '1.9.8' };
  assert.doesNotMatch(describeCameraHealth({ ...healthy, build }), /Xiaomi/);
  const verified = describeCameraHealth({ ...healthy, build, device: { ...healthy.device, manifestVerified: true } });
  assert.match(verified, /Xiaomi מותאם · בסיס 1\.2\.3 · בנייה aaaaaaaa · go2rtc פנימי 1\.9\.8 · גיבוב תואם/);
  assert.doesNotMatch(verified, /script/);
});

test('a service check reports its result once and releases the button', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(healthy));
  const updates = [];
  await createServiceCheck({ mount: '', update: state => updates.push(state), active: () => true }).run();
  assert.deepEqual(updates, [
    { serviceStatus: 'בודק שירותים…', serviceBusy: true, serviceReport: false },
    { serviceStatus: describeCameraHealth(healthy), serviceReport: true },
    { serviceBusy: false },
  ]);
});

test('a cancelled service check never publishes a late answer', async t => {
  let answer;
  t.mock.method(
    globalThis,
    'fetch',
    () =>
      new Promise(resolve => {
        answer = resolve;
      }),
  );
  const updates = [];
  const check = createServiceCheck({ mount: '', update: state => updates.push(state), active: () => true });
  const running = check.run();
  check.cancel();
  answer(Response.json(healthy));
  await running;
  assert.deepEqual(updates, [
    { serviceStatus: 'בודק שירותים…', serviceBusy: true, serviceReport: false },
    { serviceStatus: '', serviceBusy: false },
  ]);
});

test('an inactive page does not start a service check', async t => {
  const fetching = t.mock.method(globalThis, 'fetch', async () => Response.json(healthy));
  await createServiceCheck({ mount: '', update: () => assert.fail('no update expected'), active: () => false }).run();
  assert.equal(fetching.mock.callCount(), 0);
});

test('watch time and freeze time close once and add into the channel totals', () => {
  const attempt = {
    watchMs: 100,
    playingSince: 1000,
    freezeMs: 20,
    freezeCount: 1,
    stalledSince: 1500,
    reason: 'playbackStalled',
  };
  finishWatching(attempt, 1400);
  finishWatching(attempt, 9000);
  finishFreeze(attempt, 1800);
  finishFreeze(attempt, 9000);
  assert.equal(attempt.watchMs, 500);
  assert.equal(attempt.freezeMs, 320);
  const totals = { watchMs: 0, freezeMs: 0, freezeCount: 0, peakPendingBytes: 7, failures: {} };
  addPlaybackTotals(totals, attempt);
  addPlaybackTotals(totals, null);
  assert.deepEqual(totals, {
    watchMs: 500,
    freezeMs: 320,
    freezeCount: 1,
    peakPendingBytes: 7,
    failures: { playbackStalled: 1 },
  });
});
