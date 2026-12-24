import { readJson } from './bounded-json.js';
import { cameraErrors } from './camera-http.js';
import { dayBounds, localParts } from './archive-timeline-model.js';

/** @typedef {{start:number, duration:number, event:boolean}} Clip */
/** @typedef {'complete'|'partial'|'stale'|'miss'} CatalogStatus */
/** @typedef {{date:string|null, days:string[], eventDays:string[], clips:Clip[], timeZone:'Asia/Jerusalem', catalogStatus:CatalogStatus, checkedAt?:string|null, catalogScope?:string, refreshing?:boolean|undefined, partial?:boolean, lastRefresh?:'complete'|'partial'|'failed'|null|undefined, attemptedAt?:string|null, retryAt?:string|null, match?:Clip|null, next?:Clip|null, previous?:Clip|null}} Catalog */
/** @typedef {{atMs:number, kind:'person'|'motion'|'unknown', imageRef?:string}} CameraEvent */
/** @typedef {{events:CameraEvent[], partial:boolean, scope:'device'|'lens', checkedAt?:number}} EventResult */
const invalidCatalog = () =>
  Object.assign(new Error(cameraErrors.archiveCatalogInvalid), { code: 'archiveCatalogInvalid' });
const invalidEvents = () =>
  Object.assign(new Error(cameraErrors.cameraEventsUnavailable), { code: 'cameraEventsUnavailable' });
const invalidExport = () => new Error(cameraErrors.clipIncomplete);
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is string} */
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const stamp = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}
/** @param {unknown} value @returns {value is number} */
function instant(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}
/** @param {unknown} value @returns {Clip} */
function clip(value) {
  if (
    !record(value) ||
    !instant(value.start) ||
    typeof value.duration !== 'number' ||
    !Number.isInteger(value.duration) ||
    value.duration < 1 ||
    value.duration > 900 ||
    (value.event !== undefined && typeof value.event !== 'boolean')
  )
    throw invalidCatalog();
  return { start: value.start, duration: value.duration, event: value.event === true };
}
/** @param {unknown} value @returns {string[]} */
function dates(value) {
  if (!Array.isArray(value) || value.length > 50000 || !value.every(date) || new Set(value).size !== value.length)
    throw invalidCatalog();
  return [...value].sort().reverse();
}
/** @param {unknown} value @returns {value is string|null} */
function timestamp(value) {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}

/** Read and validate under the same deadline as the transport; a late body may
 * not publish a successful result after the read was cancelled.
 * @template T
 * @param {Response} response @param {AbortSignal} signal @param {(value:unknown)=>T} decode
 * @returns {Promise<T>} */
export async function readArchiveJson(response, signal, decode) {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  /** @type {unknown} */
  const value = await readJson(response, signal, 16 * 1024 * 1024);
  signal.throwIfAborted();
  return decode(value);
}

// Validate the complete document before publishing any timeline or selecting a clip.
// Missing optional metadata on older responses never implies a complete catalogue.
/** @param {unknown} value @param {{date?:string, at?:number}} [query] @returns {Catalog} */
export function decodeArchiveCatalog(value, query = {}) {
  if (
    !record(value) ||
    !(value.date === null || date(value.date)) ||
    !Array.isArray(value.clips) ||
    value.clips.length > 100000 ||
    (value.timeZone !== undefined && value.timeZone !== 'Asia/Jerusalem')
  )
    throw invalidCatalog();
  const status = value.catalogStatus === undefined ? 'partial' : value.catalogStatus;
  if (status !== 'complete' && status !== 'partial' && status !== 'stale' && status !== 'miss') throw invalidCatalog();
  const days = dates(value.days),
    eventDays = dates(value.eventDays === undefined ? [] : value.eventDays);
  const known = new Set(days);
  if (eventDays.some(day => !known.has(day))) throw invalidCatalog();
  if (
    status === 'miss'
      ? value.date !== null || days.length || value.clips.length || query.at !== undefined
      : (value.date === null && (days.length || value.clips.length)) ||
        (query.date !== undefined && value.date !== query.date) ||
        (query.at !== undefined && (!instant(query.at) || value.date !== localParts(query.at).date))
  )
    throw invalidCatalog();
  const clips = value.clips.map(clip).sort((a, b) => a.start - b.start);
  if (new Set(clips.map(item => item.start)).size !== clips.length) throw invalidCatalog();
  if (value.date !== null) {
    const [begin, end] = dayBounds(value.date);
    if (
      !Number.isFinite(begin) ||
      !Number.isFinite(end) ||
      clips.some(item => item.start >= end || item.start + item.duration <= begin)
    )
      throw invalidCatalog();
    if (clips.length && !known.has(value.date)) throw invalidCatalog();
  }
  /** @type {Catalog} */
  const result = { date: value.date, days, eventDays, clips, timeZone: 'Asia/Jerusalem', catalogStatus: status };
  for (const key of /** @type {const} */ (['checkedAt', 'attemptedAt', 'retryAt'])) {
    if (value[key] === undefined) continue;
    const stamp = value[key];
    if (!timestamp(stamp)) throw invalidCatalog();
    result[key] = stamp;
  }
  for (const key of /** @type {const} */ (['partial', 'refreshing'])) {
    if (value[key] === undefined) continue;
    const flag = value[key];
    if (typeof flag !== 'boolean') throw invalidCatalog();
    result[key] = flag;
  }
  if (value.catalogScope !== undefined) {
    if (typeof value.catalogScope !== 'string' || !/^[a-f0-9]{64}$/.test(value.catalogScope)) throw invalidCatalog();
    result.catalogScope = value.catalogScope;
  }
  if (value.lastRefresh !== undefined) {
    if (
      value.lastRefresh !== null &&
      value.lastRefresh !== 'complete' &&
      value.lastRefresh !== 'partial' &&
      value.lastRefresh !== 'failed'
    )
      throw invalidCatalog();
    result.lastRefresh = value.lastRefresh;
  }
  for (const key of /** @type {const} */ (['match', 'next', 'previous'])) {
    if (value[key] === undefined) continue;
    const item = value[key] === null ? null : clip(value[key]);
    if (
      item &&
      (status === 'miss' ||
        (key === 'match' &&
          !clips.some(row => row.start === item.start && row.duration === item.duration && row.event === item.event)))
    )
      throw invalidCatalog();
    const at = query.at;
    if (
      item &&
      at !== undefined &&
      (key === 'match'
        ? item.start > at || item.start + item.duration <= at
        : key === 'next'
          ? item.start <= at
          : item.start + item.duration > at)
    )
      throw invalidCatalog();
    result[key] = item;
  }
  // A positive selection requires an actual match in the same day and query.
  if (query.at !== undefined && result.match === undefined && status !== 'miss') throw invalidCatalog();
  return result;
}

/** @param {unknown} value @param {number} begin @param {number} end @returns {EventResult} */
export function decodeArchiveEvents(value, begin, end) {
  if (
    !record(value) ||
    !Array.isArray(value.events) ||
    value.events.length > 300 ||
    typeof value.partial !== 'boolean' ||
    (value.scope !== 'device' && value.scope !== 'lens') ||
    !Number.isSafeInteger(begin) ||
    !Number.isSafeInteger(end) ||
    end <= begin
  )
    throw invalidEvents();
  /** @type {CameraEvent[]} */
  const events = value.events.map(item => {
    if (
      !record(item) ||
      typeof item.atMs !== 'number' ||
      !Number.isSafeInteger(item.atMs) ||
      item.atMs < begin ||
      item.atMs >= end ||
      (item.kind !== 'person' && item.kind !== 'motion' && item.kind !== 'unknown') ||
      (item.imageRef !== undefined && (typeof item.imageRef !== 'string' || !/^[a-f0-9]{64}$/.test(item.imageRef)))
    )
      throw invalidEvents();
    return { atMs: item.atMs, kind: item.kind, ...(typeof item.imageRef === 'string' && { imageRef: item.imageRef }) };
  });
  /** @type {EventResult} */
  const result = { events: events.sort((a, b) => a.atMs - b.atMs), partial: value.partial, scope: value.scope };
  if (value.checkedAt !== undefined) {
    if (typeof value.checkedAt !== 'number' || !Number.isSafeInteger(value.checkedAt) || value.checkedAt < 0)
      throw invalidEvents();
    result.checkedAt = value.checkedAt;
  }
  return result;
}

/** @typedef {{phase:'waiting'|'verifying'}|{phase:'reading', bytes:number}} Progress */
/** Read the entire bounded NDJSON exchange. A success line is not proof of success until clean EOF.
 * @param {ReadableStream<Uint8Array>|null} body @param {AbortSignal} signal @param {(progress:Progress)=>void} progress */
export async function readExportReceipt(body, signal, progress) {
  if (signal.aborted) {
    if (body) await body.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  if (!body) throw invalidExport();
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '',
    ready = false,
    completed = false,
    total = 0,
    lastBytes = 0;
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 1024 * 1024) throw invalidExport();
      try {
        pending += decoder.decode(part.value, { stream: true });
      } catch {
        throw invalidExport();
      }
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        if (ready || newline > 4096) throw invalidExport();
        /** @type {unknown} */
        let update;
        try {
          update = JSON.parse(pending.slice(0, newline));
        } catch {
          throw invalidExport();
        }
        pending = pending.slice(newline + 1);
        if (!record(update)) throw invalidExport();
        if (update.ready === true && Object.keys(update).length === 1) {
          ready = true;
          continue;
        }
        if (
          typeof update.error === 'string' &&
          /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(update.error) &&
          Object.keys(update).length === 1
        ) {
          throw Object.assign(
            new Error(
              Object.hasOwn(cameraErrors, update.error) ? cameraErrors[update.error] : cameraErrors.clipIncomplete,
            ),
            { code: update.error },
          );
        }
        if ((update.phase === 'waiting' || update.phase === 'verifying') && Object.keys(update).length === 1)
          progress({ phase: update.phase });
        else if (
          update.phase === 'reading' &&
          Object.keys(update).length === 2 &&
          typeof update.bytes === 'number' &&
          Number.isSafeInteger(update.bytes) &&
          update.bytes >= lastBytes
        ) {
          lastBytes = update.bytes;
          progress({ phase: 'reading', bytes: lastBytes });
        } else throw invalidExport();
      }
      if (pending.length > 4096 || (ready && pending.length)) throw invalidExport();
    }
    try {
      pending += decoder.decode();
    } catch {
      throw invalidExport();
    }
    signal.throwIfAborted();
    if (pending || !ready) throw invalidExport();
    completed = true;
  } finally {
    signal.removeEventListener('abort', abort);
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
