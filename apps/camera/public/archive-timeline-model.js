const zone = 'Asia/Jerusalem';
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: zone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const dayTitle = new Intl.DateTimeFormat('he-IL', { timeZone: 'UTC', dateStyle: 'full' });

/** @param {number} seconds */
export function localParts(seconds) {
  const parts = Object.fromEntries(clock.formatToParts(new Date(seconds * 1000)).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

/** @param {string} day @param {string} clockTime */
export function localInstants(day, clockTime) {
  const wanted = clockTime.length === 5 ? clockTime + ':00' : clockTime;
  const wall = Date.parse(day + 'T' + wanted + 'Z');
  if (!Number.isFinite(wall)) return [];
  const candidates = [-86400000, 0, 86400000]
    .map(delta => {
      const sample = wall + delta;
      const local = localParts(sample / 1000);
      return (wall + sample - Date.parse(local.date + 'T' + local.time + 'Z')) / 1000;
    })
    .sort((a, b) => a - b);
  return [...new Set(candidates)].filter(candidate => {
    const local = localParts(candidate);
    return local.date === day && local.time === wanted;
  });
}

/** @param {string} day @param {string} clockTime */
export function localSeconds(day, clockTime) {
  return localInstants(day, clockTime)[0];
}

/** @param {string} day @returns {[number, number]} */
export function dayBounds(day) {
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return [NaN, NaN];
  const next = new Date(midnight + 86400000).toISOString().slice(0, 10);
  return [localSeconds(day, '00:00:00') ?? NaN, localSeconds(next, '00:00:00') ?? NaN];
}

/** @typedef {{start: number, duration: number, event?: boolean}} Clip */
/** @typedef {{start: number, end: number}} Span */
/** @template {Clip} T @param {string} day @param {readonly T[]} clips */
export function archiveHours(day, clips) {
  const [start, end] = dayBounds(day);
  /** @type {{start: number, end: number, label: string, clips: {clip: T, at: number}[]}[]} */
  const hours = [];
  for (let at = start; at < end; at += 3600) {
    hours.push({ start: at, end: Math.min(end, at + 3600), label: localParts(at).time.slice(0, 5), clips: [] });
  }
  for (const clip of clips) {
    if (!validClip(clip)) continue;
    const first = Math.max(0, Math.floor((clip.start - start) / 3600));
    const last = Math.min(hours.length, Math.ceil((clip.start + clip.duration - start) / 3600));
    for (let i = first; i < last; i++) {
      const hour = hours[i];
      if (hour) hour.clips.push({ clip, at: Math.max(clip.start, hour.start) });
    }
  }
  /** @type {Map<string, typeof hours>} */
  const duplicates = new Map();
  for (const hour of hours) {
    const group = duplicates.get(hour.label) ?? [];
    group.push(hour);
    duplicates.set(hour.label, group);
  }
  for (const group of duplicates.values()) {
    if (group.length > 1)
      group.forEach((hour, index) => {
        hour.label += ' (' + (index + 1) + ')';
      });
  }
  return hours;
}

/** @param {Clip} clip */
function validClip(clip) {
  return (
    Number.isFinite(clip.start) &&
    Number.isFinite(clip.duration) &&
    clip.duration > 0 &&
    Number.isFinite(clip.start + clip.duration)
  );
}

/** Merge coverage in chronological order without modifying the caller's catalogue.
 * @param {readonly Clip[]} clips @returns {Span[]} */
export function mergeCoverage(clips) {
  /** @type {Span[]} */
  const spans = [];
  for (const clip of clips.filter(validClip).sort((a, b) => a.start - b.start)) {
    const end = clip.start + clip.duration;
    const last = spans.at(-1);
    if (last && clip.start <= last.end) last.end = Math.max(last.end, end);
    else spans.push({ start: clip.start, end });
  }
  return spans;
}

/** @template {Clip} T @param {readonly T[]} clips @param {number} at */
export function coveringClip(clips, at) {
  return clips.findLast(clip => clip.start <= at && at < clip.start + clip.duration);
}

/** @param {readonly Clip[]} clips @param {number} at */
export function personPlaybackStart(clips, at) {
  let clip = coveringClip(clips, at);
  if (!clip) return;
  const desired = at - 8;
  let coveredFrom = clip.start;
  while (coveredFrom > desired) {
    clip = coveringClip(clips, coveredFrom - 1);
    if (!clip) break;
    coveredFrom = clip.start;
  }
  return Math.max(desired, coveredFrom);
}

/** @template {Clip} T @param {readonly T[]} clips @param {number} end */
export function adjacentClip(clips, end) {
  return clips.find(clip => Math.abs(clip.start - end) <= 1 && clip.start + clip.duration > end + 1);
}

// Keep the viewport in real elapsed seconds, including 23/25-hour days.
/** @param {number} value @param {number} min @param {number} max */
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
/** @param {number} start @param {number} end @param {number} center @param {number} duration */
export function timelineViewport(start, end, center, duration) {
  const span = clamp(duration, Math.min(60, end - start), end - start);
  const from = clamp(center - span / 2, start, end - span);
  return { from, to: from + span };
}

// SD catalog dates describe actual recording coverage; eventDays only describes
// generic motion flags, not Xiaomi's person classification.
/** @param {string} day @param {readonly string[] | undefined} days @param {number} direction */
export function personSearchDays(day, days, direction) {
  return [
    day,
    ...[...new Set(days ?? [])]
      .filter(value => (direction < 0 ? value < day : value > day))
      .sort((a, b) => (direction < 0 ? b.localeCompare(a) : a.localeCompare(b))),
  ];
}

/** @typedef {{kind: string, atMs: number}} CameraEvent */
/** @param {string} day @param {readonly Clip[]} clips @param {readonly CameraEvent[]} events */
export function coveredPersonTimes(day, clips, events) {
  const [start, end] = dayBounds(day);
  return [
    ...new Set(
      events
        .filter(event => event.kind === 'person')
        .map(event => Math.floor(event.atMs / 1000))
        .filter(at => at >= start && at < end && coveringClip(clips, at)),
    ),
  ].sort((a, b) => a - b);
}

/** @param {{day: string, days?: readonly string[], direction: number, reference: number, anchor?: number | undefined, readDay: (date: string) => Promise<{clips: readonly Clip[], events: readonly CameraEvent[], partial: boolean}>, signal: AbortSignal}} options */
export async function findPersonAcrossDays({ day, days, direction, reference, anchor, readDay, signal }) {
  for (const date of personSearchDays(day, days, direction)) {
    signal.throwIfAborted();
    const { clips, events, partial } = await readDay(date);
    signal.throwIfAborted();
    const times = coveredPersonTimes(date, clips, events);
    /** @param {number} at */
    const eligible = at => at !== anchor && (date !== day || (direction < 0 ? at < reference : at > reference));
    const at = direction < 0 ? times.findLast(eligible) : times.find(eligible);
    if (at !== undefined) {
      const start = personPlaybackStart(clips, at);
      if (start !== undefined) return { at, start: Math.max(dayBounds(date)[0], start), partial };
    }
    // A truncated or failed event response is not proof that this day is empty.
    if (partial) return { incomplete: date };
  }
  return {};
}

/** @param {string} day @param {readonly string[]} [days] */
export function timelineDates(day, days = []) {
  return [...new Set([...days, day])]
    .filter(value => {
      const midnight = Date.parse(value + 'T00:00:00Z');
      return Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === value;
    })
    .sort()
    .map(value => ({
      value,
      label: value.slice(8, 10) + '/' + value.slice(5, 7),
      title: dayTitle.format(new Date(value + 'T12:00:00Z')),
    }));
}

/** @typedef {{kind: 'coverage' | 'event' | 'person' | 'unloaded', left: number, right?: number}} TimelineSegment */
/** @typedef {{kind: 'hour' | 'half' | 'quarter' | 'minor', left: number, caption?: {text: string, leftPx: number}}} TimelineTick */
/** The view projection contains only data, not nodes, events or browser state.
 * @param {{start: number, end?: number, from: number, to: number, trackWidth: number, loaded?: readonly Span[], coverage: readonly Span[], events: readonly Span[], people: readonly number[]}} input
 * @returns {{segments: TimelineSegment[], ticks: TimelineTick[]}} */
export function timelineProjection({ start, end, from, to, trackWidth, loaded = [], coverage, events, people }) {
  /** @type {TimelineSegment[]} */
  const segments = [];
  /** @type {TimelineTick[]} */
  const ticks = [];
  const width = to - from;
  if (![start, from, to, trackWidth].every(Number.isFinite) || width <= 0 || trackWidth <= 0)
    return { segments, ticks };
  /** @param {number} at */
  const percent = at => ((at - from) * 100) / width;
  // Outside the selected day and the neighbouring days already read, indicate
  // that coverage has not yet been loaded rather than implying an empty card.
  if (end !== undefined) {
    let known = from;
    /** @param {number} until */
    const unloaded = until => {
      if (until > known) segments.push({ kind: 'unloaded', left: percent(known), right: 100 - percent(until) });
    };
    for (const span of [{ start, end }, ...loaded]
      .filter(value => value.start < to && value.end > from)
      .sort((a, b) => a.start - b.start)) {
      unloaded(span.start);
      known = Math.max(known, span.end);
    }
    unloaded(to);
  }
  /** @param {readonly Span[]} values @param {'coverage' | 'event'} kind */
  function addSpans(values, kind) {
    for (const value of values) {
      if (value.start < to && value.end > from)
        segments.push({
          kind,
          left: percent(Math.max(from, value.start)),
          right: 100 - Math.min(100, percent(value.end)),
        });
    }
  }
  addSpans(coverage, 'coverage');
  addSpans(events, 'event');
  for (const at of people) if (at >= from && at < to) segments.push({ kind: 'person', left: percent(at) });
  const pixelsPerSecond = trackWidth / width;
  const fullHours = pixelsPerSecond * 3600 >= 43;
  const interval = [5, 15, 30, 60, 180, 300, 900].find(value => value * pixelsPerSecond >= 6) ?? 900;
  let labelRight = -Infinity;
  for (let at = start + Math.ceil((from - start) / interval) * interval; at < to; at += interval) {
    const seconds = at - start;
    const hour = seconds % 3600 === 0;
    /** @type {TimelineTick} */
    const tick = {
      left: percent(at),
      kind: hour ? 'hour' : seconds % 1800 === 0 ? 'half' : seconds % 900 === 0 ? 'quarter' : 'minor',
    };
    ticks.push(tick);
    const withLabel =
      hour || interval * pixelsPerSecond >= 52 || (seconds % (interval * 2) === 0 && interval * pixelsPerSecond >= 26);
    if (!withLabel) continue;
    const parts = localParts(at);
    const crossing = end !== undefined && (from < start || to > end) && parts.time === '00:00:00';
    const text = crossing
      ? parts.date.slice(8) + '/' + parts.date.slice(5, 7)
      : parts.time.slice(0, hour ? (fullHours ? 5 : 2) : interval < 60 ? 8 : 5);
    const halfWidth = (text.length * 6.1) / 2;
    const edge = halfWidth + 2;
    if (2 * edge > trackWidth) continue;
    const center = clamp((at - from) * pixelsPerSecond, edge, trackWidth - edge);
    if (center - halfWidth < labelRight + 3) continue;
    labelRight = center + halfWidth;
    tick.caption = { text, leftPx: center };
  }
  return { segments, ticks };
}
