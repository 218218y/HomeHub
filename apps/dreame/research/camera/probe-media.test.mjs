import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { probeMedia } from './probe-media.mjs';

const ffmpeg = process.env.DREAME_CAMERA_TEST_FFMPEG;

async function fixture(testContext, respond) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.url]);
    req.resume();
    respond(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  testContext.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { adapter: `http://127.0.0.1:${server.address().port}`, calls };
}

test('decodes two frames from a live HTTP response and closes the same adapter session', { skip: !ffmpeg }, async t => {
  const video = execFileSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x240:r=10',
      '-t',
      '4',
      '-c:v',
      'libx264',
      '-f',
      'mpegts',
      'pipe:1',
    ],
    { windowsHide: true, timeout: 10000 },
  );
  const { adapter, calls } = await fixture(t, (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.write(video); // The probe must close a stream that remains open.
      return;
    }
    res.writeHead(req.method === 'POST' ? 201 : 204).end();
  });
  const result = await probeMedia({ ffmpeg, adapter, seconds: 8 });
  assert.deepEqual(result, {
    opened: true,
    status: 'decoded',
    frames: 2,
    firstFrameMs: result.firstFrameMs,
    close: 'confirmedByAdapter',
  });
  assert.ok(Number.isInteger(result.firstFrameMs) && result.firstFrameMs >= 0);
  assert.match(calls[0][1], /^\/sessions\/[a-f0-9-]{36}$/);
  assert.deepEqual(calls, [
    ['POST', calls[0][1]],
    ['GET', calls[0][1] + '/video'],
    ['DELETE', calls[0][1]],
  ]);
});

test('attempts cleanup on timeout with an unconfirmed open and does not count an accepted close as confirmation', async t => {
  const { adapter, calls } = await fixture(t, (req, res) => {
    if (req.method === 'DELETE') res.writeHead(202).end();
  });
  const result = await probeMedia({ ffmpeg: process.execPath, adapter, seconds: 2 });
  assert.deepEqual(result, { opened: false, status: 'timedOut', frames: 0, firstFrameMs: null, close: 'unconfirmed' });
  assert.deepEqual(calls, [
    ['POST', calls[0][1]],
    ['DELETE', calls[0][1]],
  ]);
});

test('closes an opened session when the source returns no decodable frame', { skip: !ffmpeg }, async t => {
  const { adapter, calls } = await fixture(t, (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'video/x-flv' }).end('invalid video');
      return;
    }
    res.writeHead(req.method === 'POST' ? 201 : 204).end();
  });
  const result = await probeMedia({ ffmpeg, adapter, seconds: 8 });
  assert.deepEqual(result, {
    opened: true,
    status: 'incomplete',
    frames: 0,
    firstFrameMs: null,
    close: 'confirmedByAdapter',
  });
  assert.deepEqual(calls, [
    ['POST', calls[0][1]],
    ['GET', calls[0][1] + '/video'],
    ['DELETE', calls[0][1]],
  ]);
});
