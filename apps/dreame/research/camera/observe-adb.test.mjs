import assert from 'node:assert/strict';
import test from 'node:test';
import { classify } from './observe-adb.mjs';

test('allows vendor evidence only in the SDK tag or the audited React Native callback', () => {
  const prefix = '  1797419255.231  8509  8701 D ';
  assert.deepEqual(classify(prefix + 'AliFySdk_APITracker: arbitrary private data', 1797419255), ['alibabaSdkTracker']);
  assert.deepEqual(classify(prefix + "ReactNativeJS: 'onRemoteVideoStateChanged', { state: 2 }", 1797419255), ['alibabaVideoCallback']);
  assert.deepEqual(classify(prefix + 'other: onRemoteVideoStateChanged', 1797419255), []);
});

test('reports operation labels only and discards earlier and unrelated events', () => {
  const prefix = '1797419255.231  8509  8701 D ReactNativeJS: ';
  assert.deepEqual(classify(prefix + 'unrelated receipt with private text', 1797419255), []);
  assert.deepEqual(classify(prefix + '{"piid":1102,"value":"sentinel access-code data"}', 1797419255), ['pinCheck']);
  assert.deepEqual(classify(prefix + 'onFirstVideoFrame', 1797419256), []);
  assert.deepEqual(classify('unstructured onFirstVideoFrame', 0), []);
});
