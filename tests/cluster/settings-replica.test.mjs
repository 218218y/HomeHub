import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { previousReceipts, sendEdits, WriteBudget } from '../../platform/cluster/settings-replica.mts';

const scope = 'this home';
const accepts = value => value === null || value === scope;
const edit = (value, change = {}) => ({
  value,
  editId: randomUUID(),
  editScope: scope,
  baseRevision: 0,
  priorEdit: null,
  ...change,
});

function setting(answer = value => ({ row: { value, revision: 1 }, conflict: false })) {
  const sent = [];
  return {
    sent,
    name: 'test setting',
    value(input) {
      if (typeof input !== 'string') throw new Error('Invalid test value');
      return input;
    },
    row: input => input,
    async change(key, value, expected, editId, previous) {
      sent.push({ key, value, expected, editId, previous });
      return answer(value);
    },
  };
}

test('an edit is sent once, and its receipt survives until the application replaces the edit', async () => {
  const target = setting();
  const first = edit('A', { baseRevision: 4, priorEdit: randomUUID() });
  const items = {};
  const sent = await sendEdits(target, [['x', first]], { items, receipts: {}, accepts });
  assert.deepEqual(target.sent, [
    { key: 'x', value: 'A', expected: 4, editId: first.editId, previous: first.priorEdit },
  ]);
  assert.deepEqual(sent, { processed: { x: { editId: first.editId, conflict: false } }, complete: true, sent: 1 });
  assert.deepEqual(items, { x: { value: 'A', revision: 1 } });

  const again = await sendEdits(target, [['x', first]], { items, receipts: sent.processed, accepts });
  assert.deepEqual(again, { processed: sent.processed, complete: true, sent: 0 });
  await sendEdits(target, [['x', edit('B')]], { items, receipts: sent.processed, accepts });
  assert.equal(target.sent.length, 2);
});

test('a conflict keeps the row of the cloud and is reported in the receipt', async () => {
  const target = setting(() => ({ row: { value: 'other computer', revision: 7 }, conflict: true }));
  const items = {};
  const change = edit('mine');
  const { processed } = await sendEdits(target, [['x', change]], { items, receipts: {}, accepts });
  assert.deepEqual(items.x, { value: 'other computer', revision: 7 });
  assert.deepEqual(processed.x, { editId: change.editId, conflict: true });
});

test('an initial value never replaces a shared row, a cleared one included, and has no receipt', async () => {
  const target = setting();
  const cleared = { value: null, revision: 3 };
  const items = { old: cleared };
  const initial = value => ({ value, initial: true });
  const result = await sendEdits(
    target,
    [
      // An unreadable old value matters only when it would be sent.
      ['old', initial(17)],
      ['new', initial('first')],
      ['new', initial('second')],
    ],
    { items, receipts: {}, accepts },
  );
  assert.deepEqual(
    target.sent.map(({ key, value, expected, previous }) => ({ key, value, expected, previous })),
    [{ key: 'new', value: 'first', expected: 0, previous: null }],
  );
  assert.equal(items.old, cleared);
  assert.deepEqual(result.processed, {});
});

test('edits and receipts of another home stay out', async () => {
  const target = setting();
  const foreign = edit('A', { editScope: 'another home' });
  const receipts = { x: { editId: foreign.editId, conflict: false } };
  assert.deepEqual(previousReceipts({ scope: 'another home', processed: receipts }, scope), {});
  assert.deepEqual(previousReceipts({ scope, processed: receipts }, scope), receipts);
  const result = await sendEdits(target, [['x', foreign]], { items: {}, receipts: {}, accepts });
  assert.deepEqual(result, { processed: {}, complete: true, sent: 0 });
});

test('one pass has a limit and says that work is left', async () => {
  const target = setting();
  const edits = Array.from({ length: 5 }, (_, index) => ['key' + index, edit('A')]);
  const budget = new WriteBudget(60_000, 3);
  const first = await sendEdits(target, edits, { items: {}, receipts: {}, accepts, budget });
  assert.deepEqual([first.complete, first.sent], [false, 3]);
  const rest = await sendEdits(target, edits, { items: {}, receipts: first.processed, accepts });
  assert.deepEqual([rest.complete, rest.sent, Object.keys(rest.processed).length], [true, 2, 5]);
  const late = await sendEdits(target, [['x', edit('A')]], {
    items: {},
    receipts: {},
    accepts,
    budget: new WriteBudget(0),
  });
  assert.deepEqual([late.complete, late.sent], [false, 0]);
});

test('a damaged edit or an answer without a verdict stops the pass', async () => {
  const run = (target, change) => sendEdits(target, [['x', change]], { items: {}, receipts: {}, accepts });
  const target = setting();
  for (const damage of [{ editId: 'x' }, { baseRevision: -1 }, { baseRevision: '1' }, { priorEdit: 'x' }])
    await assert.rejects(run(target, edit('A', damage)), /Invalid test setting edit/);
  assert.equal(target.sent.length, 0);
  await assert.rejects(
    run(
      setting(() => ({ row: null })),
      edit('A'),
    ),
    /Invalid test setting result/,
  );
});
