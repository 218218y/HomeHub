import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { cameraEnrollment } from '../camera-enrollment.mts';

test('Xiaomi enrollment scopes its challenge to the initiating browser and commits only after the worker exits', async t => {
  let origin;
  let login;
  let saved = 0;
  const controller = {
    send(res, code, type = 'text/plain', content = '') {
      res.writeHead(code, { 'Content-Type': type });
      res.end(content);
    },
    async start(target, operation, fields, signal) {
      assert.equal(operation, 'xiaomiEnrollment');
      assert.equal(fields.enrollment.password, 'fixture-secret');
      const stdin = new PassThrough(),
        stdout = new PassThrough();
      const result = Promise.withResolvers();
      signal.addEventListener(
        'abort',
        () => {
          stdout.end();
          stdin.end();
          result.resolve(new Error('cancelled'));
        },
        { once: true },
      );
      stdout.write(JSON.stringify({ state: 'captcha', image: 'data:image/png;base64,iVBORw0KGgo=' }) + '\n');
      stdin.on('data', chunk => {
        const { code } = JSON.parse(chunk.toString());
        if (code === '1234') {
          stdout.write(JSON.stringify({ state: 'verify', target: 'private phone number' }) + '\n');
        } else if (code === '5678') {
          stdout.end(JSON.stringify({ state: 'connected', secret: 'ignored' }) + '\n');
          result.resolve(null);
        }
      });
      return { worker: { stdin, stdout }, done: result.promise };
    },
    busy: () => false,
    changed: () => {
      saved++;
    },
  };
  const server = createServer((req, res) => void login.handle(req, res, new URL(req.url, origin)));
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  login = cameraEnrollment({ ...controller, origin });
  t.after(login.stop);
  const post = (body, caller = origin) =>
    fetch(origin + '/signin', {
      method: 'POST',
      headers: { Origin: caller, 'X-Camera-Action': 'xiaomi-account', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  // A page may cancel after the attempt is already over.
  assert.equal((await post({ action: 'cancel' })).status, 200);
  const input = { action: 'start', username: 'fixture', password: 'fixture-secret', region: 'de' };
  assert.equal((await post(input, 'https://foreign.invalid')).status, 403);
  const challenge = await (await post(input)).json();
  assert.equal(challenge.state, 'captcha');
  assert.equal((await post(input)).status, 429);
  assert.equal((await post({ action: 'answer', key: 'foreign', code: '1234' })).status, 400);
  const step = await (await post({ action: 'answer', key: challenge.key, code: '1234' })).json();
  assert.deepEqual(step, { state: 'verify', key: challenge.key });
  assert.equal(saved, 0);
  const connected = await (await post({ action: 'answer', key: challenge.key, code: '5678' })).json();
  assert.deepEqual(connected, { state: 'connected' });
  assert.equal(saved, 1);
  assert.equal(login.active(), false);
  assert.equal((await post({ action: 'answer', key: challenge.key, code: '5678' })).status, 400);
});
