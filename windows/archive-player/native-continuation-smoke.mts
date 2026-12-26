import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { playArchive } from './archive-playback.mts';

const args = process.argv.slice(2);
const qualify = args.includes('--qualify');
const [host, ffmpeg, sample, output, reference] = args.filter(arg => arg !== '--qualify').map(value => resolve(value));
assert.ok(host && ffmpeg && sample, 'Name the player, FFmpeg and a fragmented MP4');
const baseline = reference ? JSON.parse(await readFile(reference, 'utf8')).reports[0] : null;
const media = await readFile(sample);
assert.ok(media.length && media.length < 4 * 1024 * 1024, 'Use a small six-second synthetic fragmented MP4');
const start = 1750000000;
const id = '1'.repeat(24);
const camera = 'device-' + id;
const device = '/api/devices/' + id;
let requests = 0,
  leases = 0,
  leaseOpen = false,
  owner: string | null = null,
  concurrent = 0,
  maximum = 0;

function frame(kind: string, payload: Buffer) {
  const header = Buffer.alloc(5);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/api/cameras') return res.end(JSON.stringify({ cameras: [{ id, layoutId: camera }] }));
  const view = url.searchParams.get('view');
  if (url.pathname === device + '/session') {
    assert.equal(leaseOpen, false);
    leases++;
    owner = view;
    leaseOpen = true;
    res.on('close', () => {
      leaseOpen = false;
    });
    return res.writeHead(200).flushHeaders();
  }
  assert.equal(leaseOpen, true);
  assert.equal(view, owner);
  if (url.pathname === device + '/archive') {
    const current = Number(url.searchParams.get('at'));
    return res.end(JSON.stringify({ match: { start: current, duration: 6 }, catalogStatus: 'complete' }));
  }
  assert.equal(url.pathname, device + '/archive/' + (start + requests * 6));
  const current = start + requests++ * 6;
  concurrent++;
  maximum = Math.max(concurrent, maximum);
  res.on('close', () => {
    concurrent--;
  });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'X-Camera-Video-Type': 'video/mp4',
    'X-Camera-Run-End': String(current + 6),
    ...(requests < 3 && { 'X-Camera-Next-Window': '1:' + (current + 6) + ':6' }),
  });
  const receipt = { start: current, speed: 1, firstMs: 0, lastMs: 5960, videoMs: 6000, reason: 'finished' };
  res.end(
    Buffer.concat([frame('M', media), frame('A', Buffer.from(JSON.stringify(receipt))), frame('X', Buffer.alloc(0))]),
  );
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const cancelled = new AbortController();
try {
  const result = await playArchive({
    host,
    ffmpeg,
    port: (server.address() as AddressInfo).port,
    at: start * 1000,
    camera,
    container: 'mkv',
    budget: 12000,
    input: 'http',
    windows: 3,
    signal: cancelled.signal,
  });
  const minimumPictures = baseline?.picturesDisplayed ?? 140;
  const candidate = result.reports.map(item => item.renderer?.picturesDisplayed ?? 0);
  const report = {
    ...result,
    leases,
    requests,
    maxConcurrentMedia: maximum,
    inputSha256: createHash('sha256').update(media).digest('hex'),
    minimumPictures,
    referencePictures: baseline?.picturesDisplayed ?? null,
    expectedFixturePictures: 150,
    physicalFrameIdentityObserved: false,
    counterThresholdMet: candidate.length === 3 && candidate.every(count => count === 150),
    coverageQualified: false,
  };
  if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  assert.equal(result.failure, null);
  assert.equal(result.nativeExit, 0);
  assert.equal(result.forcedPlayer, false);
  assert.equal(requests, 1);
  assert.equal(leases, 1);
  assert.equal(maximum, 1);
  assert.equal(result.cameraLeaseEnded, 'cancelled');
  assert.deepEqual(
    result.reports.map(item => item.status),
    ['source-and-player-ended'],
  );
  assert.equal(result.reports[0]?.nextWindow, 'source-av-unverified');
  assert.equal(result.reports[0].evidence.qualification.result, 'BLOCKED');
  for (const item of result.reports) {
    assert.ok(item.renderer && item.delivery);
    assert.equal(item.renderer.finalStatsAvailable, true);
    assert.ok(item.renderer.picturesDisplayed >= minimumPictures);
    assert.ok((item.renderer.audioBuffersPlayed ?? 0) > 0);
    assert.equal(item.delivery.remuxInputBytes, media.length);
    assert.equal(item.delivery.forcedRemux, false);
  }
  console.log(JSON.stringify(report));
  if (qualify && !report.coverageQualified) process.exitCode = 2;
} finally {
  cancelled.abort();
  server.close();
  server.closeAllConnections();
}
