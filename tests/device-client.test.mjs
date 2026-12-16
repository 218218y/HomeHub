// When a device page may tell the user that a command was not sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedJson, deviceClient, jsonObject, refusedRequest } from '../shared/ui/react/device-client.ts';

function answering(t, ...replies) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push(init.method);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  };
  t.after(() => { globalThis.fetch = original; });
  return requests;
}
const json = (status, value) => ({ status, body: JSON.stringify(value) });
const client = deviceClient('http://home.invalid/api', {});
const write = () => client('/devices/a/command', jsonObject, 'POST', { power: 1 });
async function failure(t, reply) {
  const requests = answering(t, reply);
  const error = await write().then(() => assert.fail('expected a failure'), error => error);
  assert.deepEqual(requests, ['POST'], 'a write is sent once, whatever the answer');
  return error;
}

for (const [name, reply] of [
  ['an expired gateway session', json(401, { error: 'Unauthorized' })],
  ['a view-only account', json(403, { error: 'Forbidden', reason: 'viewOnly' })],
  ['a local-only action', json(403, { error: 'Forbidden', reason: 'homeOnly' })],
  ['an unknown device', json(404, { detail: 'המזגן לא נמצא' })],
  ['a scene that changed', json(409, { detail: 'התרחיש השתנה' })],
  ['a field validation error', json(422, { detail: [{ msg: 'Value error, bad' }] })],
  ['a rate limit', json(429, { detail: 'יותר מדי בקשות' })],
]) test(`${name} proves the command was not sent`, async t => {
  assert.equal(refusedRequest(await failure(t, reply)), true);
});

for (const [name, reply] of [
  ['a content filter page', { status: 403, body: '<html>blocked</html>' }],
  ['a filter answering with its own JSON', json(418, { blocked: true })],
  ['a bodyless 403', { status: 403, body: null }],
  ['a request timeout', json(408, { detail: 'timeout' })],
  ['an unrecognised 4xx', json(499, { error: 'closed' })],
  ['a gateway failure after forwarding', json(502, { error: 'Bad Gateway' })],
  ['a gateway timeout', json(504, { error: 'Gateway Timeout' })],
  ['a service crash', { status: 500, body: 'Internal Server Error' }],
  ['a lost connection', new TypeError('fetch failed')],
]) test(`${name} leaves the outcome unknown`, async t => {
  assert.equal(refusedRequest(await failure(t, reply)), false);
});

test('a success reply that is not JSON is not a result', async t => {
  answering(t, { status: 200, body: '<html>' });
  await assert.rejects(write(), error => !refusedRequest(error));
});

test('a reply is read only up to its limit', async () => {
  assert.deepEqual(await boundedJson(new Response('{"ok":true}'), 64), { ok: true });
  assert.equal(await boundedJson(new Response('not json'), 64), null);
  assert.equal(await boundedJson(new Response(null, { status: 204 }), 64), null);
  let cancelled = false;
  const endless = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(boundedJson(new Response(endless), 4096));
  assert.ok(cancelled, 'the rest of an oversized reply is not downloaded');
});

test('multi-byte text split across chunks is decoded intact', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ name: 'סלון' }));
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assert.deepEqual(await boundedJson(new Response(stream), 1024), { name: 'סלון' });
});
