import assert from 'node:assert/strict';
import test from 'node:test';
import { compareSchemas, readFingerprint } from '../scripts/compare-schema.mts';

const [a, b] = ['a', 'b'].map(letter => letter.repeat(32));

test('a schema comparison names what a project lacks, adds and defines differently', () => {
  const expected = { 'function run()': a, 'column homes.id': a, 'table homes': a };
  const actual = { 'function run()': b, 'table homes': a, 'index extra': a };
  assert.deepEqual(compareSchemas(expected, actual), {
    missing: ['column homes.id'],
    unexpected: ['index extra'],
    changed: ['function run()'],
  });
  assert.deepEqual(compareSchemas(expected, expected), { missing: [], unexpected: [], changed: [] });
});

test('a fingerprint is read with or without the rows of a SQL client, and nothing else is accepted', () => {
  const value = { 'table homes': a };
  for (const shape of [value, { fingerprint: value }, [{ fingerprint: value }]])
    assert.deepEqual(readFingerprint(JSON.stringify(shape)), value);
  for (const wrong of ['{}', '[]', 'null', '{"table homes":"text"}', '[{"fingerprint":null}]'])
    assert.throws(() => readFingerprint(wrong), /Not a schema fingerprint/, wrong);
});
