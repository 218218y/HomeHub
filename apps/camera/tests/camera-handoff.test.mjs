import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForNativeRelease } from '../device-service.mjs';

test('go2rtc waits for an owned native release but refuses a foreign active viewer', async () => {
  const worker = Promise.withResolvers();
  const active = { released: worker.promise };
  const request = new AbortController();
  assert.equal(await waitForNativeRelease(active, false, request.signal), false);
  let acquired = false;
  const waiting = waitForNativeRelease(active, true, request.signal).then(result => { acquired = result; });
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
