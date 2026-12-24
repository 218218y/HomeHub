import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForNativeRelease } from '../native-camera-leases.mts';

test('go2rtc waits for an owned native release but refuses a foreign active viewer', async () => {
  const worker = Promise.withResolvers();
  const active = { released: worker.promise };
  const request = new AbortController();
  assert.equal(await waitForNativeRelease(active, false, request.signal), false);
  let acquired = false;
  const waiting = waitForNativeRelease(active, true, request.signal).then(result => {
    acquired = result;
  });
  await Promise.resolve();
  assert.equal(acquired, false);
  worker.resolve();
  await waiting;
  assert.equal(acquired, true);
});

test('closing the new go2rtc request abandons its wait without affecting native playback', async () => {
  const worker = Promise.withResolvers();
  const request = new AbortController();
  const waiting = waitForNativeRelease({ released: worker.promise }, true, request.signal);
  request.abort();
  assert.equal(await waiting, false);
});

import { nativeCameraLeases } from '../native-camera-leases.mts';

test('physical camera lease fences a replacement from stale cleanup and holds until real release', async () => {
  const leases = nativeCameraLeases();
  const first = new AbortController();
  const next = new AbortController();
  const old = leases.reserve('dual', first.signal, { owner: 'same', review: false });
  assert.throws(() => leases.reserve('dual', next.signal), { status: 409 });
  const independent = leases.reserve('other', next.signal);
  first.abort();
  let acquired = false;
  const waiting = leases
    .acquire(
      'dual',
      next.signal,
      { owner: 'same', review: true },
      () => false,
      () => {},
    )
    .then(lease => {
      acquired = true;
      return lease;
    });
  await Promise.resolve();
  assert.equal(acquired, false);
  old.release();
  const replacement = await waiting;
  old.release();
  assert.equal(leases.get('dual'), replacement);
  assert.equal(leases.size, 2);
  replacement.release();
  independent.release();
  assert.equal(leases.size, 0);
});

test('native lease refuses a foreign archive and cancelled wait cannot consume a control ticket', async t => {
  // The wait does not keep the process alive; in the service its connections do.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const leases = nativeCameraLeases();
  const signal = new AbortController().signal;
  const active = leases.reserve('dual', signal, { owner: 'a', review: true });
  let consumed = 0;
  const before = () => {
    consumed++;
  };
  await assert.rejects(
    leases.acquire('dual', signal, { owner: 'b', review: true }, () => false, before),
    { message: 'archiveInUse', status: 409 },
  );
  const request = new AbortController();
  const wait = assert.rejects(
    leases.acquire('dual', request.signal, { owner: 'a', review: true }, () => false, before),
    { name: 'AbortError' },
  );
  request.abort();
  await wait;
  assert.equal(consumed, 0);
  active.release();
  const replacement = await leases.acquire('dual', signal, { owner: 'b' }, () => false, before);
  assert.equal(consumed, 1);
  replacement.release();
  // A reloaded page may ask before the service noticed that the old one closed.
  const closing = leases.reserve('dual', signal, { owner: 'a', review: true });
  const reloaded = leases.acquire('dual', signal, { owner: 'c', review: true }, () => false, before);
  setTimeout(() => closing.release(), 60);
  (await reloaded).release();
  assert.equal(consumed, 2);
});
