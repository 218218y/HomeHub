import assert from 'node:assert/strict';
import test from 'node:test';
import { watchControl } from '../public/camera-role.js';

function page(t, reply, visibilityState = 'visible') {
  const document = Object.assign(new EventTarget(), { visibilityState });
  const window = new EventTarget();
  const paths = [];
  let lost = 0;
  const watcher = watchControl(
    () => {
      lost++;
    },
    {
      document,
      window,
      fetch: async path => {
        paths.push(path);
        if (reply instanceof Error) throw reply;
        return new Response(reply.body, { status: reply.status });
      },
    },
  );
  t.after(watcher.stop);
  return { check: watcher.check, paths, lost: () => lost };
}
const json = (status, value) => ({ status, body: JSON.stringify(value) });

for (const [name, reply, expected] of [
  ['the account became view-only', json(200, { role: 'view' }), 1],
  ['the session ended', json(401, { error: 'Unauthorized' }), 1],
  ['the account still has control', json(200, { role: 'control' }), 0],
  ['the home is unreachable', new TypeError('fetch failed'), 0],
  ['a filter answered instead', { status: 401, body: '<html>blocked</html>' }, 0],
  ['the gateway failed', json(502, { error: 'Bad Gateway' }), 0],
])
  test(`an open camera page ${expected ? 'gives up' : 'keeps'} its controls when ${name}`, async t => {
    const current = page(t, reply);
    await current.check();
    assert.equal(current.lost(), expected);
    assert.deepEqual(current.paths, ['/api/v1/status']);
  });

test('a status answer past the size limit is abandoned unread and keeps the controls', async t => {
  const big = { status: 200, body: JSON.stringify({ role: 'view', padding: 'x'.repeat(128 * 1024) }) };
  const current = page(t, big);
  await current.check();
  assert.equal(current.lost(), 0);
});

test('controls are given up once and not asked about again', async t => {
  const current = page(t, json(200, { role: 'view' }));
  await current.check();
  await current.check();
  assert.equal(current.lost(), 1);
  assert.equal(current.paths.length, 1);
});

test('a page in the background does not ask', async t => {
  const current = page(t, json(200, { role: 'view' }), 'hidden');
  await current.check();
  assert.deepEqual(current.paths, []);
});
