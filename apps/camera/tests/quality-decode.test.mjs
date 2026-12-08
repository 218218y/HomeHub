import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { takeQualityCapture, decodeQualityCapture } from './quality-decode.mjs';
import { qualityPlan } from './measure-quality.mjs';

test('HEVC decoding is explicitly opted in and private payloads never remain in reports', () => {
  const base = ['--runtime', 'local', '--single-reader'];
  assert.equal(qualityPlan(base).trials[0].options.decodeHEVC, undefined);
  assert.equal(qualityPlan([...base, '--decode-ffmpeg','ffmpeg.exe']).trials[0].options.decodeHEVC, true);
  const report = { videoFrames: 10, rawHEVC: { data: 'AAABJgFQ', frames: 1, truncated: false } };
  assert.deepEqual(takeQualityCapture(report), { bytes: Buffer.from([0,0,1,38,1,80]), frames: 1, truncated: false });
  assert.deepEqual(report, { videoFrames: 10 });
  for (const bad of [{ frames: 241, data: 'AA==' }, { frames: 1, data: 'invalid!' }, { frames: 0, data: 'AA==' }]) {
    const r = { rawHEVC: { ...bad, truncated: false } };
    assert.throws(() => takeQualityCapture(r), /Invalid HEVC/);
    assert.equal(r.rawHEVC, undefined);
  }
});

test('empty HEVC capture and unavailable decoder have explicit non-success statuses', async () => {
  assert.equal((await decodeQualityCapture('not-a-decoder', null)).status, 'no-hevc');
  assert.equal((await decodeQualityCapture('homehub-nonexistent-ffmpeg-executable', { bytes: Buffer.from([1]), frames: 1, truncated: false })).status, 'decoder-unavailable');
});

const ffmpeg = process.env.HOMEHUB_TEST_FFMPEG;
test('real FFmpeg decodes synthetic HEVC and rejects invalid input', { skip: !ffmpeg }, async () => {
  const generated = spawnSync(ffmpeg, ['-hide_banner','-loglevel','error','-f','lavfi','-i','color=size=64x64:rate=10:color=black',
    '-frames:v','10','-c:v','libx265','-x265-params','pools=1:frame-threads=1:log-level=error','-f','hevc','pipe:1'], { maxBuffer: 1024*1024, timeout: 15000 });
  assert.equal(generated.status, 0, 'could not generate synthetic HEVC fixture');
  const decoded = await decodeQualityCapture(ffmpeg, { bytes: generated.stdout, frames: 10, truncated: false });
  assert.equal(decoded.status, 'decoded', JSON.stringify(decoded));
  assert.equal(decoded.decodedFrames, 10);
  assert.equal((await decodeQualityCapture(ffmpeg, { bytes: Buffer.from('invalid hevc'), frames: 1, truncated: false })).status, 'decode-failed');
});
