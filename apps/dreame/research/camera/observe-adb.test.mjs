import assert from 'node:assert/strict';
import test from 'node:test';
import { classify, trafficDelta } from './observe-adb.mjs';

test('allows vendor evidence only in the SDK tag or the audited React Native callback', () => {
  const prefix = '  1797419255.231  8509  8701 D ';
  assert.deepEqual(classify(prefix + 'AliFySdk_APITracker: arbitrary private data', 1797419255), ['alibabaSdkTracker']);
  assert.deepEqual(classify(prefix + "ReactNativeJS: 'onRemoteVideoStateChanged', { state: 2 }", 1797419255), [
    'alibabaVideoCallback',
  ]);
  assert.deepEqual(classify(prefix + 'other: onRemoteVideoStateChanged', 1797419255), []);
});

test('only explicit LinkVisual connection fields identify transport', () => {
  const prefix = '1797419255.231  8509  8701 D ';
  assert.deepEqual(classify(prefix + 'LVLivePlayer: connectionType=LOCAL', 0), ['linkVisualLOCAL']);
  assert.deepEqual(classify(prefix + 'AliFySdk: {"playType":"SRFLX","private":"RELAY"}', 0), ['linkVisualSRFLX']);
  assert.deepEqual(classify(prefix + 'AliPlayerEngine: connect_type: RELAY', 0), ['linkVisualRELAY']);
  assert.deepEqual(classify(prefix + 'ReactNativeJS: connectionType=RELAY', 0), []);
  assert.deepEqual(classify(prefix + 'LinkVisual: broker=RELAY', 0), []);
  assert.deepEqual(classify(prefix + 'LVLivePlayer: connectionType=LOCAL_HOST', 0), []);
});

test('reports only phase deltas and skips counters that reset or are unavailable', () => {
  const start = { rxBytes: 4, txBytes: 9 };
  assert.deepEqual(trafficDelta(start, { rxBytes: 19, txBytes: 9 }), { rxBytes: 15, txBytes: 0 });
  assert.equal(trafficDelta(start, { rxBytes: 19, txBytes: 7 }), null);
  assert.equal(trafficDelta(null, start), null);
  assert.equal(trafficDelta(start, null), null);
});

test('reports operation labels only and discards earlier and unrelated events', () => {
  const prefix = '1797419255.231  8509  8701 D ReactNativeJS: ';
  assert.deepEqual(classify(prefix + 'unrelated receipt with private text', 1797419255), []);
  assert.deepEqual(classify(prefix + '{"piid":1102,"value":"sentinel access-code data"}', 1797419255), ['pinCheck']);
  assert.deepEqual(classify(prefix + 'onFirstVideoFrame', 1797419256), []);
  assert.deepEqual(classify('unstructured onFirstVideoFrame', 0), []);
});
