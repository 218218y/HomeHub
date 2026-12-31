// The page's half of the contract with the engine. The engine's half is
// services/dreame-engine/src/contract.rs; both read the files in shared/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { decodeExclusionRun, decodeSnapshot, InvalidBridgePayload } from '../packages/api-contracts/decode.ts';
import { requests } from './examples.ts';

const shared = name => new URL(`./shared/${name}.json`, import.meta.url);

test('the engine is tested on everything the page may send', () => {
  const wire = JSON.parse(JSON.stringify(requests));
  if (process.env.HOMEHUB_UPDATE_CONTRACT) writeFileSync(shared('requests'), JSON.stringify(requests, null, 2) + '\n');
  assert.deepEqual(
    JSON.parse(readFileSync(shared('requests'), 'utf8')),
    wire,
    'the requests changed: run npm run test:contracts with HOMEHUB_UPDATE_CONTRACT=1, then the engine tests',
  );
});

/** The path of every value in the answer, the fields that hold null included. */
function* paths(value, path = []) {
  if (path.length) yield path;
  if (value !== null && typeof value === 'object')
    for (const [key, field] of Object.entries(value)) yield* paths(field, [...path, key]);
}
function replaced(value, [key, ...rest], field) {
  const copy = Array.isArray(value) ? [...value] : { ...value };
  copy[key] = rest.length ? replaced(value[key], rest, field) : field;
  return copy;
}

test('the page reads every state of a temporary zone the engine reports', () => {
  for (const phase of JSON.parse(readFileSync(shared('zone-phases'), 'utf8')))
    assert.equal(decodeExclusionRun({ phase, floor: '7', plan: 'zone', restriction: 'unknown' }).phase, phase);
  // Words of the engine's own journal: it translates them before it answers.
  for (const phase of ['reconciled', 'restored', 'checkpoint'])
    assert.throws(() => decodeExclusionRun({ phase, floor: '7', restriction: 'inactive' }), InvalidBridgePayload);
});

test('the page reads every field of a snapshot the engine published', () => {
  const published = JSON.parse(readFileSync(shared('snapshot'), 'utf8'));
  const read = decodeSnapshot(published);
  assert.equal(read.sharedRun.mapHold, 'held');
  assert.equal(read.deviceSettings.autoDry, true);
  // A decoder leaves a field it does not know unread, so it also accepts nonsense there. A list
  // with one stray value is wrong everywhere, also for an object whose fields are all optional.
  const nonsense = [Symbol('nonsense')];
  const unread = [...paths(published)].filter(path => {
    try {
      decodeSnapshot(replaced(published, path, nonsense));
      return true;
    } catch (error) {
      assert.ok(error instanceof InvalidBridgePayload);
      return false;
    }
  });
  assert.deepEqual(
    unread.map(path => path.join('.')),
    [],
  );
});
