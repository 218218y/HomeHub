import { DeviceError } from './device-protocol.mts';

export const timeZone = 'Asia/Jerusalem';
export const catalogRetention = 60 * 60 * 1000;
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const localDate = (seconds: number) => calendar.format(new Date(seconds * 1000));

export interface Clip {
  start: number;
  duration: number;
  event: boolean;
}

export interface RecordingIndex {
  byDay: Map<string, Clip[]>;
  starts: Map<number, Clip>;
  days: string[];
  eventDays: string[];
  ordered: Clip[];
  accessedAt: number;
  verifiedAt: number;
  attemptedAt: number;
  partial: boolean;
  stale: boolean;
}

export function catalogEntries(input: unknown) {
  if (
    !input ||
    typeof input !== 'object' ||
    !('clips' in input) ||
    !Array.isArray(input.clips) ||
    input.clips.length > 100000 ||
    !('partial' in input) ||
    typeof input.partial !== 'boolean' ||
    (input.partial && !input.clips.length)
  ) {
    throw new DeviceError('archiveCatalogInvalid');
  }
  const clips: Clip[] = [];
  const starts = new Set<number>();
  for (const item of input.clips as unknown[]) {
    if (
      !item ||
      typeof item !== 'object' ||
      !('start' in item) ||
      typeof item.start !== 'number' ||
      !Number.isSafeInteger(item.start) ||
      item.start <= 0 ||
      item.start > 0xffffffff ||
      starts.has(item.start) ||
      !('duration' in item) ||
      typeof item.duration !== 'number' ||
      !Number.isInteger(item.duration) ||
      item.duration <= 0 ||
      item.duration > 900 ||
      ('event' in item && typeof item.event !== 'boolean')
    ) {
      throw new DeviceError('archiveCatalogInvalid');
    }
    starts.add(item.start);
    clips.push({ start: item.start, duration: item.duration, event: 'event' in item && item.event === true });
  }
  return { clips, partial: input.partial };
}

export function recordingCatalog({
  lifetime = 15 * 60 * 1000,
  maxAge = 60000,
  retryAfter = 15000,
  maxRetention = catalogRetention,
  capacity = 128,
  now = Date.now,
} = {}) {
  const indexes = new Map<string, RecordingIndex>();
  function get(key: string) {
    const index = indexes.get(key);
    if (index) {
      const time = now();
      if (time - index.accessedAt >= lifetime || time - index.verifiedAt >= maxRetention) {
        indexes.delete(key);
        return undefined;
      }
      if (time - index.verifiedAt >= maxAge) index.stale = true;
    }
    return index;
  }
  function touch(key: string, index: RecordingIndex) {
    if (indexes.get(key) !== index) return;
    index.accessedAt = now();
    indexes.delete(key);
    indexes.set(key, index);
  }
  function stale(key: string) {
    const index = get(key);
    if (index) {
      index.stale = true;
      index.attemptedAt = now();
    }
    return index;
  }
  return {
    get,
    touch,
    stale,
    needsRefresh(index: RecordingIndex | undefined) {
      return !index || ((index.stale || index.partial) && now() - index.attemptedAt >= retryAfter);
    },
    replace(key: string, input: unknown, checkedAt?: number) {
      const { clips, partial } = catalogEntries(input);
      const previous = get(key);
      if (partial && previous && (!previous.partial || clips.length < previous.ordered.length)) {
        stale(key);
        return previous;
      }
      const byDay = new Map<string, Clip[]>();
      const starts = new Map<number, Clip>();
      const ordered = clips.sort((a, b) => a.start - b.start);
      for (const clip of ordered) {
        const first = localDate(clip.start);
        const last = localDate(clip.start + clip.duration - 1);
        for (const date of first === last ? [first] : [first, last]) {
          const day = byDay.get(date) ?? [];
          day.push(clip);
          byDay.set(date, day);
        }
        starts.set(clip.start, clip);
      }
      const days = [...byDay.keys()].sort().reverse();
      const eventDays = days.filter(day => byDay.get(day)?.some(clip => clip.event));
      const time = now();
      const index: RecordingIndex = {
        byDay,
        starts,
        days,
        eventDays,
        ordered,
        accessedAt: time,
        verifiedAt: checkedAt ?? time,
        attemptedAt: checkedAt ?? time,
        partial,
        stale: checkedAt !== undefined,
      };
      indexes.set(key, index);
      touch(key, index);
      if (indexes.size > capacity) {
        const oldest = indexes.keys().next().value;
        if (oldest !== undefined) indexes.delete(oldest);
      }
      return index;
    },
    forget(key: string) {
      indexes.delete(key);
    },
    clear() {
      indexes.clear();
    },
  };
}

export function needsPlaybackCatalog(
  index: RecordingIndex | undefined,
  start: number,
  needsRefresh: (index: RecordingIndex | undefined) => boolean,
) {
  // Revalidate a miss using the existing cooldown. The exact requested start
  // must still exist after refresh; a nearby clip is never substituted.
  return !index?.starts.has(start) && needsRefresh(index);
}

/** A list never holds the minute that is being recorded, so a moment after its
 * last file asks the card again sooner than an ordinary refresh. */
export function recordedSinceList(index: RecordingIndex | undefined, at: number, now = Date.now()) {
  const last = index?.ordered.at(-1);
  return Boolean(index && last && at >= last.start + last.duration && now - index.attemptedAt >= 15000);
}

/** Finding a recording well before the newest one does not depend on what was
 * recorded in the last minutes. Reading the whole card again first added about
 * a second to every jump on the ruler. */
export function needsLookupCatalog(
  index: RecordingIndex | undefined,
  at: number,
  needsRefresh: (index: RecordingIndex | undefined) => boolean,
  now = Date.now(),
) {
  if (!needsRefresh(index)) return recordedSinceList(index, at, now);
  if (!index || now - index.verifiedAt >= 600000) return true;
  const newest = index.ordered.at(-1);
  return (
    !newest ||
    newest.start - at < 900 ||
    !index.ordered.some(clip => clip.start <= at && at < clip.start + clip.duration)
  );
}

export function catalogDay(index: RecordingIndex, requestedDate: string | null, at?: number) {
  const { days, eventDays } = index;
  const date = at === undefined ? (requestedDate ?? days[0] ?? null) : localDate(at);
  const clips = date ? (index.byDay.get(date) ?? []) : [];
  const catalogStatus = index.stale ? 'stale' : index.partial ? 'partial' : 'complete';
  const result = {
    timeZone,
    days,
    eventDays,
    date,
    clips,
    catalogStatus,
    checkedAt: new Date(index.verifiedAt).toISOString(),
  };
  if (at === undefined) return result;
  return {
    ...result,
    match: clips.findLast(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
    next: index.ordered.find(clip => clip.start > at) ?? null,
    previous: index.ordered.findLast(clip => clip.start + clip.duration <= at) ?? null,
  };
}

export function cachedCatalog(index: RecordingIndex | undefined, query: URLSearchParams) {
  for (const key of query.keys()) {
    if (query.getAll(key).length !== 1 || (key !== 'cacheOnly' && key !== 'date'))
      throw new DeviceError('invalidRequest', 400);
  }
  const date = query.get('date');
  const parsed = date && new Date(date + 'T00:00:00Z');
  if (
    query.get('cacheOnly') !== '1' ||
    (parsed && (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date)) ||
    date === ''
  )
    throw new DeviceError('invalidRequest', 400);
  if (!index)
    return { timeZone, date: null, days: [], eventDays: [], clips: [], catalogStatus: 'miss', checkedAt: null };
  return { ...catalogDay(index, date), partial: index.partial };
}
