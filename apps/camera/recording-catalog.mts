import { DeviceError } from './device-protocol.mts';

export const timeZone = 'Asia/Jerusalem';
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const localDate = (seconds: number) => calendar.format(new Date(seconds * 1000));

interface Clip {
  start: number;
  duration: number;
  event: boolean;
}

interface RecordingIndex {
  byDay: Map<string, Clip[]>;
  starts: Map<number, Clip>;
  days: string[];
  eventDays: string[];
  ordered: Clip[];
  expires: number;
  checkedAt: string;
  partial: boolean;
  stale: boolean;
}

function catalogEntries(input: unknown) {
  if (!input || typeof input !== 'object' || !('clips' in input) || !Array.isArray(input.clips) ||
      !('partial' in input) || typeof input.partial !== 'boolean' || (input.partial && !input.clips.length)) {
    throw new DeviceError('archiveCatalogInvalid');
  }
  const clips: Clip[] = [];
  const starts = new Set<number>();
  for (const item of input.clips as unknown[]) {
    if (!item || typeof item !== 'object' || !('start' in item) || typeof item.start !== 'number' ||
        !Number.isSafeInteger(item.start) || item.start <= 0 || item.start > 0xffffffff || starts.has(item.start) ||
        !('duration' in item) || typeof item.duration !== 'number' || !Number.isInteger(item.duration) ||
        item.duration <= 0 || item.duration > 900 || ('event' in item && typeof item.event !== 'boolean')) {
      throw new DeviceError('archiveCatalogInvalid');
    }
    starts.add(item.start);
    clips.push({ start: item.start, duration: item.duration, event: 'event' in item && item.event === true });
  }
  return { clips, partial: input.partial };
}

export function recordingCatalog({ lifetime = 15 * 60 * 1000, capacity = 128, now = Date.now } = {}) {
  const indexes = new Map<string, RecordingIndex>();
  function get(key: string) {
    const index = indexes.get(key);
    if (index && index.expires <= now()) { indexes.delete(key); return undefined; }
    return index;
  }
  function touch(key: string, index: RecordingIndex) {
    if (indexes.get(key) !== index) return;
    index.expires = now() + lifetime;
    indexes.delete(key);
    indexes.set(key, index);
  }
  function stale(key: string) {
    const index = get(key);
    if (index) index.stale = true;
    return index;
  }
  return {
    get, touch, stale,
    replace(key: string, input: unknown) {
      const { clips, partial } = catalogEntries(input);
      const previous = get(key);
      if (partial && previous && !previous.partial) {
        previous.stale = true;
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
      const index: RecordingIndex = { byDay, starts, days, eventDays, ordered,
        expires: 0, checkedAt: new Date(now()).toISOString(), partial, stale: false };
      indexes.set(key, index);
      touch(key, index);
      if (indexes.size > capacity) {
        const oldest = indexes.keys().next().value;
        if (oldest !== undefined) indexes.delete(oldest);
      }
      return index;
    },
    clear() { indexes.clear(); },
  };
}

export function catalogDay(index: RecordingIndex, requestedDate: string | null, at?: number) {
  const { days, eventDays } = index;
  const date = at === undefined ? requestedDate ?? days[0] ?? null : localDate(at);
  const clips = date ? index.byDay.get(date) ?? [] : [];
  const catalogStatus = index.stale ? 'stale' : index.partial ? 'partial' : 'complete';
  const result = { timeZone, days, eventDays, date, clips, catalogStatus, checkedAt: index.checkedAt };
  if (at === undefined) return result;
  return { ...result,
    match: clips.findLast(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
    next: index.ordered.find(clip => clip.start > at) ?? null,
    previous: index.ordered.findLast(clip => clip.start + clip.duration <= at) ?? null,
  };
}
