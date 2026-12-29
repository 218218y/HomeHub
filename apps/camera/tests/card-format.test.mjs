import assert from 'node:assert/strict';
import test from 'node:test';
import { followFormat, formatEvidence } from '../card-format.mts';

const total = 125_000_000;
const card = (used, sdStatus = 'ready') => ({
  ...(sdStatus && { sdStatus }),
  sdTotalKiB: total,
  sdFreeKiB: total - used,
  sdFreePercent: ((total - used) * 100) / total,
});
const full = card(total - 200_000, 'full');
const emptied = card(150_000);

/** What is said after these readings: at once when one of them proves the format, and otherwise at the end. */
function judge(before, readings) {
  const evidence = formatEvidence(before);
  return readings.some(reading => evidence.add(reading)) ? 'formatted' : evidence.conclude();
}

test('the card itself tells whether the camera formatted it', () => {
  const cases = [
    ['an emptied card', full, [full, emptied], 'formatted'],
    ['a camera that works on it first', full, [{ sdStatus: 'formatting' }, undefined, emptied], 'formatted'],
    ['a state that is withheld after the work', full, [card(150_000, null)], 'formatted'],
    ['a faulty card that can be used again', { sdStatus: 'fault' }, [{ sdStatus: 'formatting' }, emptied], 'formatted'],
    ['an accepted request that did nothing', full, [full, full], 'unchanged'],
    ['old recordings that new ones replaced', full, [card(total * 0.93)], 'unchanged'],
    ['a format that failed', full, [{ sdStatus: 'formatting' }, full], 'unchanged'],
    ['a fault that stayed', { sdStatus: 'uninitialized' }, [{ sdStatus: 'uninitialized' }], 'unchanged'],
    ['a card that was empty before', emptied, [card(160_000)], 'wasEmpty'],
    ['an empty card that was worked on', emptied, [{ sdStatus: 'formatting' }, card(160_000)], 'formatted'],
    ['work that goes on', full, [full, { sdStatus: 'formatting' }], 'formatting'],
    ['a camera that stopped answering', full, [full, undefined], 'unknown'],
    ['a card that is gone', full, [{ sdStatus: 'absent' }], 'unknown'],
    ['a report without a card', full, [{}], 'unknown'],
    ['a card whose content was not known before', { sdStatus: 'ready' }, [emptied], 'unknown'],
  ];
  for (const [name, before, readings, outcome] of cases) assert.equal(judge(before, readings), outcome, name);
});

test('the card is followed until it proves the format, and only for a limited time', async () => {
  const signal = new AbortController().signal;
  const shown = [];
  const answers = [new Error('the camera is away'), { sdStatus: 'formatting' }, emptied, full];
  const read = async () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const seen = reading => shown.push(reading.sdStatus);
  assert.equal(await followFormat(full, { read, signal, seen, interval: 1, limit: 5000 }), 'formatted');
  assert.deepEqual([shown, answers.length], [['formatting', 'ready'], 1]);
  let reads = 0;
  const stuck = async () => (reads++, full);
  assert.equal(await followFormat(full, { read: stuck, signal, interval: 10, limit: 60 }), 'unchanged');
  assert.ok(reads > 0 && reads <= 6);
});

test('closing the window ends the reading at once', async () => {
  const window = new AbortController();
  let reads = 0;
  const following = followFormat(full, { read: async () => (reads++, full), signal: window.signal, interval: 60_000 });
  window.abort();
  await assert.rejects(following, { name: 'AbortError' });
  assert.equal(reads, 0);
});
