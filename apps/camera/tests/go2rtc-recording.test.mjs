import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { observeGo2rtcMse } from '../go2rtc-recording.mjs';

function frame(opcode, message) {
  const body = Buffer.from(message);
  const header = Buffer.alloc(body.length >= 65536 ? 10 : body.length >= 126 ? 4 : 2);
  header[0] = 0x80 | opcode;
  if (header.length === 10) { header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
  else if (header.length === 4) { header[1] = 126; header.writeUInt16BE(body.length, 2); }
  else header[1] = body.length;
  return Buffer.concat([header, body]);
}

async function forward(chunks, recording) {
  const seen = [];
  for await (const bytes of Readable.from(chunks).pipe(observeGo2rtcMse(recording))) seen.push(bytes);
  return Buffer.concat(seen);
}

test('go2rtc observer adds capability only on MSE and preserves all original frames', async () => {
  const controls = frame(1, '{"type":"webrtc/answer","value":"fixture"}');
  const format = frame(1, '{"type":"mse","value":"video/mp4; codecs=\\"avc1.42E01E\\""}');
  const init = frame(2, Buffer.alloc(300, 2));
  const sample = frame(2, Buffer.alloc(130000, 3));
  const data = Buffer.concat([controls, format, init, sample]);
  const samples = [];
  const recording = { close() { assert.fail('valid MSE'); }, receive(kind, bytes) {
    samples.push([kind, bytes.length]);
    if (bytes[0] === 2) return { generation: 'fixture', audio: false };
  } };
  const chunks = Array.from({ length: Math.ceil(data.length / 3) }, (_, index) => data.subarray(index * 3, index * 3 + 3));
  const forwarded = await forward(chunks, recording);
  const insert = frame(1, JSON.stringify({ type: 'recording-source', value: { generation: 'fixture', audio: false } }));
  assert.deepEqual(forwarded, Buffer.concat([controls, format, init, insert, sample]));
  assert.deepEqual(samples, [['F', Buffer.byteLength('video/mp4; codecs="avc1.42E01E"')], ['M', 300], ['M', 130000]]);
});

test('unqualified flows and fragmented websocket messages pass through without becoming recordable', async () => {
  const other = frame(1, '{"type":"webrtc/answer","value":"fixture"}');
  const opaque = frame(2, Buffer.alloc(512));
  const unsupported = Buffer.from([0x02, 1, 12]);
  let closed = 0;
  const recording = { close() { closed++; }, receive() { assert.fail('not negotiated as MSE'); } };
  assert.deepEqual(await forward([other, opaque, unsupported, other], recording), Buffer.concat([other, opaque, unsupported, other]));
  assert.equal(closed, 1);
});
