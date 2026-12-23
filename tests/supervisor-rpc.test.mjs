import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { rpc, rpcServer } from '../platform/rpc.mts';
import { testWorkspace } from './workspace.mjs';

async function listen(t, server) {
  const dir = await testWorkspace(t, 'rpc', async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const socketPath =
    process.platform === 'win32' ? '\\\\.\\pipe\\HomeHub-rpc-' + crypto.randomUUID() : join(dir, 'rpc.sock');
  server.listen(socketPath);
  await once(server, 'listening');
  return socketPath;
}
function raw(socketPath, body, token = 'operator') {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: 'POST',
        path: '/rpc',
        agent: false,
        headers: {
          Authorization: token,
          'Content-Length': Buffer.byteLength(body),
          'Content-Type': 'application/json',
        },
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString()) }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('RPC rejects malformed envelopes before dispatch and preserves valid legacy envelopes', async t => {
  let calls = 0;
  const path = await listen(
    t,
    rpcServer('operator', 'web', (command, args, mode) => ({ command, args, mode, calls: ++calls })),
  );
  for (const value of [
    { command: '', args: [] },
    { command: 'status', args: [], extra: true },
    { command: 'a'.repeat(200), args: [] },
    { command: 'status', args: [1] },
    { command: 'status', args: Array(9).fill('a') },
  ]) {
    assert.equal((await raw(path, JSON.stringify(value))).status, 400);
  }
  assert.equal((await raw(path, JSON.stringify({ command: 'status', args: [] }), 'bad')).status, 403);
  assert.equal((await raw(path, Buffer.from([123, 34, 255, 34, 58, 49, 125]))).status, 400);
  assert.equal(calls, 0);
  assert.deepEqual(await rpc(path, 'web', 'status'), { command: 'status', args: [], mode: 'web', calls: 1 });
});

test('RPC does not crash or lose its response when the fault reporter fails', async t => {
  const path = await listen(
    t,
    rpcServer(
      'operator',
      'web',
      command => {
        if (command === 'status') return { ready: true };
        throw new Error('private failure');
      },
      () => {
        throw new Error('private diagnostics failure');
      },
    ),
  );
  await assert.rejects(
    rpc(path, 'operator', 'backup', ['all'], 2000),
    error => error.status === 409 && error.errorCode === 'diagnosticsUnavailable' && !error.message.includes('private'),
  );
  assert.deepEqual(await rpc(path, 'operator', 'status'), { ready: true });
});

test('RPC treats an unserializable or oversized result as a bounded failure and remains available', async t => {
  const path = await listen(
    t,
    rpcServer('operator', 'web', command => {
      if (command === 'status') return { ready: true };
      if (command === 'backup') return undefined;
      if (command === 'support') return 'x'.repeat(512000);
      return { value: 1n };
    }),
  );
  for (const command of ['backup', 'support', 'events']) {
    await assert.rejects(
      rpc(path, 'operator', command, [], 2000),
      error =>
        error.status === 409 && error.errorCode === 'responseUnavailable' && /before retrying/.test(error.message),
    );
  }
  assert.deepEqual(await rpc(path, 'operator', 'status'), { ready: true });
});

test('RPC rejects a truncated or invalid UTF-8 response rather than accepting replacement characters', async t => {
  const path = await listen(
    t,
    createServer((req, res) => {
      req.resume();
      if (req.headers.authorization === 'invalid') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(Buffer.from([34, 255, 34]));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
        res.end('{}');
      }
    }),
  );
  await assert.rejects(rpc(path, 'invalid', 'status', [], 2000));
  await assert.rejects(rpc(path, 'truncated', 'status', [], 2000));
});

test('RPC keeps response uncertainty even when diagnostics fail after a committed command', async t => {
  let executions = 0;
  const path = await listen(
    t,
    rpcServer(
      'operator',
      'web',
      () => {
        executions++;
        return 1n;
      },
      () => {
        throw new Error('Private path');
      },
    ),
  );
  await assert.rejects(
    rpc(path, 'operator', 'backup', ['all']),
    error => error.status === 409 && error.errorCode === 'responseUnavailable' && /before retrying/.test(error.message),
  );
  assert.equal(executions, 1);
});
