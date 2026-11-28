import { timeZone } from './archive-output.mjs';

const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const localDate = seconds => calendar.format(new Date(seconds * 1000));

export function recordingCatalog({ lifetime = 15 * 60 * 1000, capacity = 128, now = Date.now } = {}) {
  const indexes = new Map();
  function touch(key, index) {
    if (indexes.get(key) !== index) return;
    index.expires = now() + lifetime;
    indexes.delete(key);
    indexes.set(key, index);
  }
  return {
    get(key) {
      const index = indexes.get(key);
      if (index && index.expires <= now()) { indexes.delete(key); return; }
      return index;
    },
    touch,
    replace(key, entries) {
      const byDay = new Map();
      const starts = new Map();
      for (const clip of entries ?? []) {
        if (!Number.isSafeInteger(clip?.start) || clip.start <= 0 || clip.start > 0xffffffff ||
            !Number.isInteger(clip.duration) || clip.duration <= 0 || clip.duration > 900 || starts.has(clip.start)) continue;
        const date = localDate(clip.start);
        if (!byDay.has(date)) byDay.set(date, []);
        const entry = { start: clip.start, duration: clip.duration, event: clip.event === true };
        starts.set(clip.start, entry);
        byDay.get(date).push(entry);
      }
      for (const day of byDay.values()) day.sort((a, b) => a.start - b.start);
      const days = [...byDay.keys()].sort().reverse();
      const eventDays = days.filter(day => byDay.get(day).some(clip => clip.event));
      const index = { byDay, starts, days, eventDays, ordered: [...starts.values()].sort((a, b) => a.start - b.start) };
      indexes.set(key, index);
      touch(key, index);
      while (indexes.size > capacity) indexes.delete(indexes.keys().next().value);
      return index;
    },
    clear() { indexes.clear(); },
  };
}

export function catalogDay(index, requestedDate, at) {
  const { days, eventDays } = index;
  const date = at === undefined ? requestedDate ?? days[0] ?? null : localDate(at);
  const clips = index.byDay.get(date) ?? [];
  const preceding = date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
    ? new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10) : null;
  const previous = (index.byDay.get(preceding) ?? []).filter(clip => localDate(clip.start + clip.duration - 1) === date);
  const dayClips = previous.length ? [...previous, ...clips] : clips;
  const result = { timeZone, days, eventDays, date, clips: dayClips };
  if (at === undefined) return result;
  return { ...result,
    match: dayClips.findLast(clip => clip.start <= at && at < clip.start + clip.duration) ?? null,
    next: index.ordered.find(clip => clip.start > at) ?? null,
    previous: index.ordered.findLast(clip => clip.start + clip.duration <= at) ?? null,
  };
}
