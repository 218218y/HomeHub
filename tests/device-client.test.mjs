// When a device page may tell the user that a command was not sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedJson, deviceClient, jsonObject, refusedRequest } from '../shared/ui/react/device-client.ts';

// Role state belongs to the page, so each scenario loads its own copy of the module.
let pages = 0;
async function mountedPage(t) {
  const originals = { document: globalThis.document, location: globalThis.location };
  globalThis.location = { pathname: '/apps/climate/' };
  globalThis.document = { querySelector: () => ({ getAttribute: () => 'control' }) };
  t.after(() => Object.assign(globalThis, originals));
  return import('../shared/ui/react/device-client.ts?page=' + ++pages);
}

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

test('controls are withdrawn when the gateway says the account became view-only', async t => {
  const page = await mountedPage(t);
  let notified = 0;
  page.subscribePageRole(() => notified++);
  assert.equal(page.viewOnlyPage(), false);
  const requests = answering(t, json(403, { error: 'Forbidden', reason: 'viewOnly' }));
  await assert.rejects(page.deviceClient('http://home.invalid', {})('/command', page.jsonObject, 'POST', {}));
  assert.deepEqual(requests, ['POST'], 'the write is not sent again');
  assert.equal(page.pageRole(), 'view');
  assert.equal(notified, 1);
});

test('a local-only refusal does not change what the account may do elsewhere', async t => {
  const page = await mountedPage(t);
  answering(t, json(403, { error: 'Forbidden', reason: 'homeOnly' }));
  await assert.rejects(page.deviceClient('http://home.invalid', {})('/backup', page.jsonObject, 'POST', {}));
  assert.equal(page.pageRole(), 'control');
});

for (const [name, reply, expected] of [
  ['the account became view-only', json(200, { role: 'view' }), 'view'],
  ['the session ended', json(401, { error: 'Unauthorized' }), 'unknown'],
  ['the account still has control', json(200, { role: 'control' }), 'control'],
  ['the home is unreachable', new TypeError('fetch failed'), 'control'],
  ['a filter answered instead', { status: 401, body: '<html>blocked</html>' }, 'control'],
  ['the gateway failed', json(502, { error: 'Bad Gateway' }), 'control'],
]) test(`re-checking an open page when ${name} shows ${expected}`, async t => {
  const page = await mountedPage(t);
  answering(t, reply);
  await page.recheckPageRole();
  assert.equal(page.pageRole(), expected);
});

test('a withdrawn page does not regain controls without a fresh page', async t => {
  const page = await mountedPage(t);
  answering(t, json(200, { role: 'view' }), json(200, { role: 'control' }));
  await page.recheckPageRole();
  await page.recheckPageRole();
  assert.equal(page.pageRole(), 'view');
});
