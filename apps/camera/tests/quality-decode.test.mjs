import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { takeQualityCapture, decodeQualityCapture } from './quality-decode.mjs';
import { qualityPlan } from './measure-quality.mjs';

test('HEVC decoding is explicitly opted in and private payloads never remain in reports', () => {
  const base = ['--runtime', 'local', '--single-reader'];
  assert.equal(qualityPlan(base).trials[0].options.decodeHEVC, undefined);
  assert.equal(qualityPlan([...base, '--decode-ffmpeg', 'ffmpeg.exe']).trials[0].options.decodeHEVC, true);
  const report = { videoFrames: 10, rawHEVC: { data: 'AAABJgFQ', frames: 1, truncated: false } };
  assert.deepEqual(takeQualityCapture(report), {
    bytes: Buffer.from([0, 0, 1, 38, 1, 80]),
    frames: 1,
    truncated: false,
  });
  assert.deepEqual(report, { videoFrames: 10 });
  for (const bad of [
    { frames: 241, data: 'AA==' },
    { frames: 1, data: 'invalid!' },
    { frames: 0, data: 'AA==' },
  ]) {
    const r = { rawHEVC: { ...bad, truncated: false } };
    assert.throws(() => takeQualityCapture(r), /Invalid HEVC/);
    assert.equal(r.rawHEVC, undefined);
  }
});

test('empty HEVC capture and unavailable decoder have explicit non-success statuses', async () => {
  assert.equal((await decodeQualityCapture('not-a-decoder', null)).status, 'no-hevc');
  assert.equal(
    (
      await decodeQualityCapture('homehub-nonexistent-ffmpeg-executable', {
        bytes: Buffer.from([1]),
        frames: 1,
        truncated: false,
      })
    ).status,
    'decoder-unavailable',
  );
});

// The release build supplies the verified decoder. Standalone development
// tests can use FFmpeg on PATH or specify an explicit executable. Neither
// path may silently skip the mandatory decode regression.
const ffmpeg = process.env.HOMEHUB_TEST_FFMPEG || 'ffmpeg';
test('real FFmpeg decodes synthetic HEVC and rejects invalid input', async () => {
  // Ten black 64x64 frames at 10 fps, generated with libx265. Keep a fixed
  // input so decoder regression tests do not depend on an HEVC encoder.
  const bytes = await readFile(new URL('./fixtures/quality-synthetic.hevc', import.meta.url));
  const decoded = await decodeQualityCapture(ffmpeg, { bytes, frames: 10, truncated: false });
  assert.equal(
    decoded.status,
    'decoded',
    `FFmpeg decode regression: ${JSON.stringify(decoded)}. Supply HOMEHUB_TEST_FFMPEG or install FFmpeg on PATH.`,
  );
  assert.equal(decoded.decodedFrames, 10);
  assert.equal(
    (await decodeQualityCapture(ffmpeg, { bytes: Buffer.from('invalid hevc'), frames: 1, truncated: false })).status,
    'decode-failed',
  );
});
