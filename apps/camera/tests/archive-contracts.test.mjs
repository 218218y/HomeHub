import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeArchiveCatalog,
  decodeArchiveEvents,
  readArchiveJson,
  readExportReceipt,
} from '../public/archive-contracts.js';
import { recordingCatalog, catalogDay, cachedCatalog } from '../recording-catalog.mts';
import { dayBounds } from '../public/archive-timeline-model.js';
const day = '2026-10-25';
const [start, end] = dayBounds(day);
const first = { start: start - 30, duration: 60, event: true };
const last = { start: end - 30, duration: 60, event: false };
const catalog = recordingCatalog();
const index = catalog.replace('camera', { clips: [last, first], partial: false });
const payload = catalogDay(index, day, start);
const scope = 'a'.repeat(64);
const data = {
  ...payload,
  catalogScope: scope,
  refreshing: false,
  attemptedAt: null,
  retryAt: null,
  lastRefresh: 'complete',
};
const encoder = new TextEncoder();
function stream(...chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
}
const signal = () => new AbortController().signal;
const read = (...chunks) => readExportReceipt(stream(...chunks), signal(), () => {});

test('archive catalogue accepts actual server contracts across midnight and DST', () => {
  assert.deepEqual(decodeArchiveCatalog(data, { at: start }), data);
  const next = catalogDay(index, '2026-10-26');
  assert.deepEqual(decodeArchiveCatalog(next, { date: '2026-10-26' }), next);
  const missing = cachedCatalog(undefined, new URLSearchParams('cacheOnly=1&date=' + day));
  assert.deepEqual(decodeArchiveCatalog(missing, { date: day }), missing);
  const empty = catalogDay(index, '2026-12-01');
  assert.deepEqual(decodeArchiveCatalog(empty, { date: '2026-12-01' }), empty);
});
test('archive catalogue rejects malformed dates, coverage, identities and status before publication', () => {
  for (const bad of [
    { date: '2026-02-30' },
    { days: [day, day] },
    { eventDays: ['2026-01-01'] },
    { clips: [first, first] },
    { clips: [{ start: 1, duration: 60 }] },
    { clips: [{ ...first, duration: 901 }] },
    { clips: [{ ...first, event: 'true' }] },
    { catalogScope: 'wrong' },
    { refreshing: 1 },
    { checkedAt: 'wrong' },
    { catalogStatus: null },
    { eventDays: null },
    { timeZone: 'UTC' },
    { catalogStatus: 'miss' },
  ]) {
    assert.throws(() => decodeArchiveCatalog({ ...data, ...bad }, { at: start }), { code: 'archiveCatalogInvalid' });
  }
});
test('archive catalogue rejects wrong seek and mismatched clip receipts', () => {
  for (const bad of [
    { match: last },
    { match: { ...first, duration: 61 } },
    { next: first },
    { previous: last },
    { match: undefined },
  ]) {
    assert.throws(() => decodeArchiveCatalog({ ...data, ...bad }, { at: start }), { code: 'archiveCatalogInvalid' });
  }
  assert.throws(() => decodeArchiveCatalog(data, { date: '2026-10-26' }), { code: 'archiveCatalogInvalid' });
});
test('archive catalogue sorts without mutation and missing status stays unverified', () => {
  const { catalogStatus, ...legacy } = data;
  const clips = Object.freeze([...legacy.clips].reverse());
  const result = decodeArchiveCatalog({ ...legacy, clips }, { at: start });
  assert.equal(result.catalogStatus, 'partial');
  assert.deepEqual(result.clips, data.clips);
  assert.deepEqual(clips, [last, first]);
});
test('archive events reject wrong day, invalid kind and unscoped image references', () => {
  const begin = start * 1000,
    until = end * 1000;
  const valid = { atMs: begin, kind: 'person', imageRef: scope };
  const result = { scope: 'lens', partial: false, checkedAt: until, events: [valid] };
  assert.deepEqual(decodeArchiveEvents(result, begin, until), result);
  for (const bad of [
    { ...valid, atMs: until },
    { ...valid, atMs: begin - 1 },
    { ...valid, kind: 'other' },
    { ...valid, imageRef: 'cloud-id' },
  ]) {
    assert.throws(() => decodeArchiveEvents({ ...result, events: [valid, bad] }, begin, until), {
      code: 'cameraEventsUnavailable',
    });
  }
  assert.throws(() => decodeArchiveEvents({ ...result, partial: 'false' }, begin, until), {
    code: 'cameraEventsUnavailable',
  });
});
test('archive export receipt handles arbitrary split chunks and waits for clean EOF', async () => {
  const updates = [];
  let writer;
  const body = new ReadableStream({
    start(controller) {
      writer = controller;
    },
  });
  let settled = false;
  const receipt = readExportReceipt(body, signal(), update => updates.push(update)).then(() => {
    settled = true;
  });
  for (const byte of encoder.encode(
    '{"phase":"waiting"}\n{"phase":"reading","bytes":123}\n{"phase":"verifying"}\n{"ready":true}\n',
  ))
    writer.enqueue(Uint8Array.of(byte));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  writer.close();
  await receipt;
  assert.deepEqual(updates, [{ phase: 'waiting' }, { phase: 'reading', bytes: 123 }, { phase: 'verifying' }]);
});
test('archive export rejects false, contradictory, trailing and truncated acknowledgements', async () => {
  for (const bad of [
    '{"ready":"true"}\n',
    '{"ready":true,"error":"archiveUnverified"}\n',
    '{"ready":true}\n{"error":"archiveUnverified"}\n',
    '{"ready":true}\n{"ready":true}\n',
    '{"ready":true}',
    '{"phase":"reading","bytes":-1}\n{"ready":true}\n',
    '{"phase":"reading","bytes":9}\n{"phase":"reading","bytes":8}\n{"ready":true}\n',
    '{"phase":"verifying"}\n',
    '{"ready":true}\n ',
  ])
    await assert.rejects(read(bad));
  await assert.rejects(read('{"ready":true}\n', Uint8Array.of(0xff)));
});
test('archive export bounds malformed transport and preserves typed producer errors', async () => {
  await assert.rejects(read('x'.repeat(4097)));
  await assert.rejects(read('x'.repeat(1024 * 1024 + 1)));
  await assert.rejects(read('{"error":"sessionExpired"}\n'), { code: 'sessionExpired' });
  await assert.rejects(readExportReceipt(null, signal(), () => {}));
});
test('archive export cancellation releases a waiting reader and cannot publish success', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    start(writer) {
      writer.enqueue(encoder.encode('{"ready":true}\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = readExportReceipt(body, controller.signal, () => {});
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('archive JSON deadline fences late body completion and cancels unread responses', async () => {
  const controller = new AbortController();
  const body = Promise.withResolvers();
  let decoded = false;
  const pending = readArchiveJson(
    new Response(
      new ReadableStream({
        pull() {
          return body.promise;
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    ),
    controller.signal,
    value => {
      decoded = true;
      return value;
    },
  );
  controller.abort();
  body.resolve(data);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(decoded, false);
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
  );
  await assert.rejects(readArchiveJson(response, controller.signal, decodeArchiveCatalog), { name: 'AbortError' });
  assert.equal(cancelled, true);
});
