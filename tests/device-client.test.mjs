// When a device page may tell the user that a command was not sent.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  boundedJson,
  deviceClient,
  jsonObject,
  optionalOutcome,
  refusedRequest,
} from '../shared/ui/react/device-client.ts';

import { readJson } from '../shared/ui/bounded-json.js';

test('strict JSON cancels stalled and oversized bodies and rejects invalid media types', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const stop = new AbortController();
  await assert.rejects(readJson(new Response('{}'), stop.signal, 5), /type/);
  await assert.rejects(readJson(new Response(null), stop.signal, 5), /Missing/);
  await assert.rejects(readJson(new Response('{', { headers }), stop.signal, 5), SyntaxError);
  let cancellations = 0;
  const stream = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(8));
        },
        cancel() {
          cancellations++;
        },
      }),
      { headers },
    );
  await assert.rejects(readJson(stream(), stop.signal, 7), /size limit/);
  const stalled = readJson(stream(), stop.signal, 8);
  await Promise.resolve();
  stop.abort();
  await assert.rejects(stalled, { name: 'AbortError' });
  assert.equal(cancellations, 2);
});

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
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}
const json = (status, value) => ({ status, body: JSON.stringify(value) });
const client = deviceClient('http://home.invalid/api', {});
const write = () => client('/devices/a/command', jsonObject, 'POST', { power: 1 });
async function failure(t, reply) {
  const requests = answering(t, reply);
  const error = await write().then(
    () => assert.fail('expected a failure'),
    error => error,
  );
  assert.deepEqual(requests, ['POST'], 'a write is sent once, whatever the answer');
  return error;
}

const refused = (status, value) => ({ ...json(status, value), headers: { 'X-HomeHub-Dispatch': 'none' } });

for (const [name, reply] of [
  ['an expired gateway session', refused(401, { error: 'Unauthorized' })],
  ['a view-only account', refused(403, { error: 'Forbidden', reason: 'viewOnly' })],
  ['a view-only answer from a gateway too old to mark it', json(403, { error: 'Forbidden', reason: 'viewOnly' })],
  ['a local-only answer from a gateway too old to mark it', json(403, { error: 'Forbidden', reason: 'homeOnly' })],
  ['an unknown device', refused(404, { detail: 'המזגן לא נמצא' })],
  ['a scene that changed', refused(409, { detail: 'התרחיש השתנה' })],
  ['a field validation error', refused(422, { detail: [{ msg: 'Value error, bad' }] })],
  ['a rate limit', refused(429, { detail: 'יותר מדי בקשות' })],
  ['a marked refusal with no body', { status: 413, body: null, headers: { 'X-HomeHub-Dispatch': 'none' } }],
])
  test(`${name} proves the command was not sent`, async t => {
    assert.equal(refusedRequest(await failure(t, reply)), true);
  });

for (const [name, reply] of [
  ['a content filter page', { status: 403, body: '<html>blocked</html>' }],
  ['a filter answering with its own JSON', json(418, { blocked: true })],
  ['a filter whose JSON has an error field', json(403, { error: 'Filter blocked response' })],
  ['a proxy whose JSON has a detail field', json(409, { detail: 'Upstream failed after forwarding' })],
  ['an empty validation list', json(422, { detail: [null] })],
  ['an unmarked service error', json(404, { detail: 'המזגן לא נמצא' })],
  ['another dispatch value', { ...json(409, { detail: 'busy' }), headers: { 'X-HomeHub-Dispatch': 'sent' } }],
  ['a marked server failure', refused(500, { detail: 'failed' })],
  ['a bodyless 403', { status: 403, body: null }],
  ['a request timeout', json(408, { detail: 'timeout' })],
  ['an unrecognised 4xx', json(499, { error: 'closed' })],
  ['a gateway failure after forwarding', json(502, { error: 'Bad Gateway' })],
  ['a gateway timeout', json(504, { error: 'Gateway Timeout' })],
  ['a service crash', { status: 500, body: 'Internal Server Error' }],
  ['a lost connection', new TypeError('fetch failed')],
])
  test(`${name} leaves the outcome unknown`, async t => {
    assert.equal(refusedRequest(await failure(t, reply)), false);
  });

test("only the refuser's own mark proves that a command was not sent", async t => {
  const body = { detail: 'refused', error: 'Forbidden' };
  assert.equal(refusedRequest(await failure(t, json(409, body))), false);
  assert.equal(refusedRequest(await failure(t, refused(409, body))), true);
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
    pull(controller) {
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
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

test('a reply that is not valid UTF-8 is not read as JSON', async () => {
  // Lossy decoding would turn the bad byte into U+FFFD and hand back a plausible object.
  const bytes = Uint8Array.of(...new TextEncoder().encode('{"state":"'), 0xff, ...new TextEncoder().encode('"}'));
  assert.equal(await boundedJson(new Response(bytes), 1024), null);
  assert.equal(await boundedJson(new Response(bytes.slice(0, 11)), 1024), null);
});

test('an oversized role reply does not grant controls', async t => {
  const page = await mountedPage(t);
  globalThis.document = { querySelector: () => null };
  answering(t, json(200, { role: 'control', padding: 'x'.repeat(70 * 1024) }));
  await page.establishPageRole();
  assert.equal(page.pageRole(), 'unknown');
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
])
  test(`re-checking an open page when ${name} shows ${expected}`, async t => {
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

test('every outcome that the Python applications send is accepted, and nothing beside them', async () => {
  // test_command_state.py proves that these are what the applications write, one for every state they have.
  const examples = JSON.parse(await readFile(new URL('./command-outcomes.json', import.meta.url), 'utf8'));
  for (const example of examples) assert.equal(optionalOutcome(example), true, example.code);
  const [accepted] = examples;
  for (const wrong of [{ state: 'done' }, { retryable: true }, { code: null }, { retryable: undefined }])
    assert.equal(optionalOutcome({ ...accepted, ...wrong }), false, JSON.stringify(wrong));
});

test('the time of a page follows the clock of the service that answers it', async t => {
  const { deviceClient } = await import('../shared/ui/react/device-client.ts');
  const { serviceNow } = await import('../shared/ui/react/service-clock.ts');
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const request = deviceClient('/api/test', {});
  const answered = async (ahead, status = 200) => {
    globalThis.fetch = async () =>
      new Response('{}', { status, headers: { Date: new Date(Date.now() + ahead).toUTCString() } });
    await request('/state', jsonObject).catch(() => {});
    return serviceNow() - Date.now();
  };
  // A computer that is right about the time is left alone, answer after answer.
  for (let count = 0; count < 3; count++) assert.ok(Math.abs(await answered(0)) <= 1000);
  // Five seconds are more than a service accepts from the future, and a minute is more than any command lives.
  for (const ahead of [-5000, 60_000, -3_600_000])
    assert.ok(Math.abs((await answered(ahead)) - ahead) <= 1000, String(ahead));
  // A refusal teaches the time as well, so the next attempt is right.
  assert.ok(Math.abs((await answered(7000, 408)) - 7000) <= 1000);
  globalThis.fetch = async () => new Response('{}');
  await request('/state', jsonObject);
  assert.ok(Math.abs(serviceNow() - Date.now() - 7000) <= 1000, 'an answer without a time changes nothing');
});
