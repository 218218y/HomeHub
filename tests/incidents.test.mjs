// The event journal is short, so a failure that repeats every few seconds is one event and not hundreds.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SyncGate } from '../platform/cluster/sync-gate.mts';
import { faultCode } from '../platform/faults.mjs';
import { Incidents } from '../platform/incidents.mts';
import { rejected } from '../platform/operation-coordinator.mts';

function fixture() {
  const events = [];
  const clock = { now: 0 };
  const incidents = new Incidents(
    (id, action, error) => events.push([id, action, faultCode(error)]),
    (id, action) => events.push([id, action, 'recovered']),
    () => clock.now,
  );
  return { incidents, events, clock };
}
const denied = Object.assign(new Error('private path'), { code: 'EACCES' });

test('a failure that repeats for an hour is reported once with its component and code, and once when it is over', async () => {
  const { incidents, events, clock } = fixture();
  for (; clock.now < 3_600_000; clock.now += 2500) {
    assert.equal(
      await incidents.watch('camera', 'reconcile', () => {
        throw denied;
      }),
      false,
    );
    assert.equal(await incidents.watch('hub', 'reconcile', () => {}), true);
  }
  assert.deepEqual(events, [['camera', 'reconcile', 'accessDenied']]);
  assert.equal(await incidents.watch('camera', 'reconcile', async () => {}), true);
  assert.equal(events.length, 1, 'a success right after a failure is not a recovery yet');
  clock.now += 60_000;
  await incidents.watch('camera', 'reconcile', async () => {});
  assert.deepEqual(events[1], ['camera', 'reconcile', 'recovered']);
  await incidents.watch('camera', 'reconcile', () => Promise.reject(denied));
  assert.equal(events.length, 3);
});

test('a failure that passes within its patience is not reported, a lasting one is', () => {
  const { incidents, events, clock } = fixture();
  const fail = () => incidents.failed('climate', 'sync:climate', denied, 300_000);
  for (; clock.now < 240_000; clock.now += 60_000) fail();
  incidents.succeeded('climate', 'sync:climate');
  for (const end = clock.now + 240_000; clock.now < end; clock.now += 60_000) fail();
  assert.deepEqual(events, [], 'a success between two short failures separates them');
  clock.now += 600_000;
  fail();
  assert.deepEqual(events, [], 'a long pause without attempts is not a lasting failure');
  for (const end = clock.now + 300_000; clock.now < end;) {
    clock.now += 60_000;
    fail();
  }
  assert.deepEqual(events, [['climate', 'sync:climate', 'accessDenied']]);
});

test('rare work is over with its first success, and a later failure is new', () => {
  const { incidents, events } = fixture();
  incidents.failed('system', 'backup-auto', denied);
  incidents.succeeded('system', 'backup-auto', 0);
  incidents.failed('system', 'backup-auto', denied);
  assert.deepEqual(
    events.map(([, , outcome]) => outcome),
    ['accessDenied', 'recovered', 'accessDenied'],
  );
});

test('every failed cloud read reaches the report with its scope and cause', async () => {
  const gate = new SyncGate();
  const seen = [];
  gate.onOutcome((scope, error) => seen.push([scope, error === undefined ? 'ok' : faultCode(error)]));
  const refusal = Object.assign(new Error('refused'), { status: 400 });
  await assert.rejects(
    gate.read('camera', () => Promise.reject(refusal)),
    refusal,
  );
  gate.failed('dreame-shortcuts', undefined);
  await gate.read('camera', async () => {});
  assert.deepEqual(seen, [
    ['camera', 'serviceRefused'],
    ['dreame-shortcuts', 'operationFailed'],
    ['camera', 'ok'],
  ]);
});

test('a code names the kind of failure and never its text', () => {
  const failure = (name, fields) => Object.assign(new Error('secret'), { name, ...fields });
  assert.deepEqual(
    [
      failure('TimeoutError'),
      failure('Error', { status: 503 }),
      failure('Error', { status: 403 }),
      failure('Error', { status: 409 }),
      new TypeError('fetch failed'),
      failure('Error', { code: 'ENOSPC' }),
      new Error('secret'),
      null,
      rejected('Shown'),
      rejected('Shown', denied),
      rejected('Shown', new Error('secret')),
    ].map(faultCode),
    [
      'timedOut',
      'serviceFailed',
      'accessDenied',
      'serviceRefused',
      'connectionFailed',
      'diskFull',
      'operationFailed',
      'operationFailed',
      'rejected',
      'accessDenied',
      'operationFailed',
    ],
  );
});
