import assert from 'node:assert/strict';
import test from 'node:test';
import { VersionCleanup } from '../platform/version-cleanup.mts';

test('replaced versions are removed after things settle, and only leftovers are tried again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const log = [];
  const facts = { busy: false, result: { removed: 1, pending: 0 }, failure: null };
  const cleanup = new VersionCleanup({
    incidents: { failed: (_id, _action, error) => log.push(error.message), succeeded: () => log.push('ok') },
    busy: () => facts.busy,
    removed: async () => log.push('removed'),
    async clean(failed) {
      log.push('clean');
      if (facts.failure) failed(facts.failure);
      return facts.result;
    },
  });
  const turn = async (milliseconds = 0) => {
    t.mock.timers.tick(milliseconds);
    log.length = 0;
    await cleanup.tick();
    return log;
  };
  assert.deepEqual(await turn(), []);
  facts.busy = true;
  assert.deepEqual(await turn(20_000), []);
  facts.busy = false;
  assert.deepEqual(await turn(), ['clean', 'removed', 'ok']);
  assert.deepEqual(await turn(3_600_000), []);

  cleanup.request();
  facts.result = { removed: 0, pending: 1 };
  assert.deepEqual(await turn(19_999), []);
  assert.deepEqual(await turn(1), ['clean', 'ok']);
  facts.failure = new Error('locked');
  assert.deepEqual(await turn(299_999), []);
  assert.deepEqual(await turn(1), ['clean', 'locked']);
});
