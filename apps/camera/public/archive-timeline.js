const zone = 'Asia/Jerusalem';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const dayTitle = new Intl.DateTimeFormat('he-IL', { timeZone: 'UTC', dateStyle: 'full' });

export function localParts(seconds) {
  const parts = Object.fromEntries(clock.formatToParts(new Date(seconds * 1000)).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

export function localInstants(day, clockTime) {
  const wanted = clockTime.length === 5 ? clockTime + ':00' : clockTime;
  const wall = Date.parse(day + 'T' + wanted + 'Z');
  if (!Number.isFinite(wall)) return [];
  const candidates = [-86400000, 0, 86400000].map(delta => {
    const sample = wall + delta;
    const local = localParts(sample / 1000);
    return (wall + sample - Date.parse(local.date + 'T' + local.time + 'Z')) / 1000;
  }).sort((a, b) => a - b);
  return [...new Set(candidates)].filter(candidate => {
    const local = localParts(candidate);
    return local.date === day && local.time === wanted;
  });
}

export function localSeconds(day, clockTime) {
  return localInstants(day, clockTime)[0];
}

export function dayBounds(day) {
  const next = new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  return [localSeconds(day, '00:00:00'), localSeconds(next, '00:00:00')];
}

export function archiveHours(day, clips) {
  const [start, end] = dayBounds(day);
  const hours = [];
  for (let at = start; at < end; at += 3600) {
    hours.push({ start: at, end: Math.min(end, at + 3600), label: localParts(at).time.slice(0, 5), clips: [] });
  }
  for (const clip of clips) {
    const first = Math.max(0, Math.floor((clip.start - start) / 3600));
    const last = Math.min(hours.length, Math.ceil((clip.start + clip.duration - start) / 3600));
    for (let i = first; i < last; i++) hours[i].clips.push({ clip, at: Math.max(clip.start, hours[i].start) });
  }
  const duplicates = new Map();
  for (const hour of hours) {
    const group = duplicates.get(hour.label) ?? [];
    group.push(hour);
    duplicates.set(hour.label, group);
  }
  for (const group of duplicates.values()) {
    if (group.length > 1) group.forEach((hour, index) => { hour.label += ' (' + (index + 1) + ')'; });
  }
  return hours;
}

function merged(clips) {
  const spans = [];
  for (const clip of clips) {
    const end = clip.start + clip.duration;
    const last = spans.at(-1);
    if (last && clip.start <= last.end) last.end = Math.max(last.end, end);
    else spans.push({ start: clip.start, end });
  }
  return spans;
}

export function coveringClip(clips, at) {
  return clips.findLast(clip => clip.start <= at && at < clip.start + clip.duration);
}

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

export function adjacentClip(clips, end) {
  return clips.find(clip => Math.abs(clip.start - end) <= 1 && clip.start + clip.duration > end + 1);
}

// Keep the viewport in real elapsed seconds, including 23/25-hour days.
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export function timelineViewport(start, end, center, duration) {
  const span = clamp(duration, Math.min(60, end - start), end - start);
  const from = clamp(center - span / 2, start, end - span);
  return { from, to: from + span };
}

// SD catalog dates describe actual recording coverage; eventDays only describes
// generic motion flags, not Xiaomi's person classification.
export function personSearchDays(day, days, direction) {
  return [day, ...[...new Set(days ?? [])].filter(value => direction < 0 ? value < day : value > day)
    .sort((a, b) => direction < 0 ? b.localeCompare(a) : a.localeCompare(b))];
}

export function coveredPersonTimes(day, clips, events) {
  const [start, end] = dayBounds(day);
  return [...new Set(events.filter(event => event.kind === 'person').map(event => Math.floor(event.atMs / 1000))
    .filter(at => at >= start && at < end && coveringClip(clips, at)))].sort((a, b) => a - b);
}

export async function findPersonAcrossDays({ day, days, direction, reference, anchor, readDay, signal }) {
  for (const date of personSearchDays(day, days, direction)) {
    signal.throwIfAborted();
    const { clips, events, partial } = await readDay(date);
    signal.throwIfAborted();
    const times = coveredPersonTimes(date, clips, events);
    const eligible = at => at !== anchor && (date !== day || (direction < 0 ? at < reference : at > reference));
    const at = direction < 0 ? times.findLast(eligible) : times.find(eligible);
    if (at !== undefined) return { at, start: Math.max(dayBounds(date)[0], personPlaybackStart(clips, at)), partial };
    // A truncated or failed event response is not proof that this day is empty.
    if (partial) return { incomplete: date };
  }
  return {};
}

export function archiveTimeline(container, { onSeek, onDate, onPerson, onPersonSearch, onPreview = () => {}, controlsRoot = container }) {
  const find = selector => container.querySelector(selector);
  const dates = controlsRoot.querySelector('.day-rail-dates');
  const compactDates = dates.tagName === 'SELECT';
  const track = find('.day-rail-track');
  const spans = find('.day-rail-spans');
  const ticks = find('.day-rail-ticks');
  const marker = find('.day-rail-marker');
  const range = track.querySelector('input');
  const label = controlsRoot.querySelector('.day-rail-clock');
  if (compactDates) dates.addEventListener('change', () => {
    const chosen = dates.value;
    if (chosen !== day && day) { dates.value = day; cancelGesture(); void onDate(chosen, position); }
  });
  const previousPerson = find('.day-rail-person-previous');
  const nextPerson = find('.day-rail-person-next');
  const pointers = new Map();
  let start, end, from, to, position, day, preview, gesture, wheelTimer, frame;
  let coverage = [], events = [], people = [];
  let personBefore, personAfter, personAnchor, liveReference;
  let earlierPersonDay = false, laterPersonDay = false, personSupported = false, personReady = false, personBusy = false;
  const width = () => to - from;
  const midpoint = () => (from + to) / 2;
  const fraction = x => clamp((x - track.getBoundingClientRect().left) / Math.max(1, track.clientWidth), 0, 1);
  const atX = x => from + fraction(x) * width();
  const valid = at => clamp(Math.floor(at), start, end - 1);
  const percent = at => (at - from) * 100 / width() + '%';

  function place(value) {
    const at = valid(value);
    range.min = String(start);
    range.max = String(end - 1);
    range.value = String(at);
    marker.hidden = at < from || at >= to;
    marker.style.left = percent(at);
    const local = localParts(at);
    label.textContent = localParts(position).time;
    range.setAttribute('aria-valuetext', local.time);
  }
  function paint() {
    frame = undefined;
    if (container.hidden || !Number.isFinite(from)) return;
    function segments(values, event) {
      return values.filter(value => value.start < to && value.end > from).map(value => {
        const segment = document.createElement('span');
        if (event) segment.className = 'day-rail-event';
        segment.style.left = percent(Math.max(from, value.start));
        segment.style.right = 100 - Math.min(100, (value.end - from) * 100 / width()) + '%';
        return segment;
      });
    }
    const personMarkers = people.filter(at => at >= from && at < to).map(at => {
      const mark = document.createElement('span');
      mark.className = 'day-rail-person';
      mark.style.left = percent(at);
      return mark;
    });
    spans.replaceChildren(...segments(coverage, false), ...segments(events, true), ...personMarkers);
    const trackWidth = Math.max(1, track.clientWidth);
    const pixelsPerSecond = trackWidth / width();
    const hourWidth = pixelsPerSecond * 3600;
    const fullHours = hourWidth >= 43;
    // Retain hour, half-hour and quarter-hour marks. At higher zoom, subdivide
    // the quarters along the same elapsed-time grid.
    const interval = [5, 15, 30, 60, 180, 300, 900].find(value => value * pixelsPerSecond >= 6) ?? 900;
    const marks = [];
    let labelRight = -Infinity;
    for (let at = start + Math.ceil((from - start) / interval) * interval; at < to; at += interval) {
      const seconds = at - start;
      const hour = seconds % 3600 === 0;
      const half = seconds % 1800 === 0;
      const quarter = seconds % 900 === 0;
      const mark = document.createElement('span');
      mark.style.left = percent(at);
      mark.className = hour ? 'day-tick-hour' : half ? 'day-tick-half' : quarter ? 'day-tick-quarter' : 'day-tick-minor';
      marks.push(mark);
      const withLabel = hour || interval * pixelsPerSecond >= 52 ||
        seconds % (interval * 2) === 0 && interval * pixelsPerSecond >= 26;
      if (!withLabel) continue;
      const time = localParts(at).time.slice(0, hour ? (fullHours ? 5 : 2) : (interval < 60 ? 8 : 5));
      const halfWidth = time.length * 6.1 / 2;
      const edge = halfWidth + 2;
      if (2 * edge > trackWidth) continue;
      const center = clamp((at - from) * pixelsPerSecond, edge, trackWidth - edge);
      if (center - halfWidth < labelRight + 3) continue;
      labelRight = center + halfWidth;
      const caption = document.createElement('span');
      caption.className = 'day-tick-label';
      caption.textContent = time;
      caption.style.left = center + 'px';
      marks.push(caption);
    }
    ticks.replaceChildren(...marks);
    place(preview ?? position);
  }
  function schedulePaint() { if (frame === undefined) frame = requestAnimationFrame(paint); }

  function personReference() {
    return liveReference === undefined ? Math.max(position, personAnchor ?? -Infinity) : clamp(liveReference, start, end);
  }

  function updatePersonNavigation() {
    const at = personReference();
    personBefore = people.findLast(time => time < at && time !== personAnchor);
    personAfter = people.find(time => time > at && time !== personAnchor);
    for (const [button, direction, local] of [[previousPerson, -1, personBefore], [nextPerson, 1, personAfter]]) {
      const remote = day && (!personReady || (direction < 0 ? earlierPersonDay : laterPersonDay));
      const changingDay = personAnchor !== undefined && (personAnchor < start || personAnchor >= end);
      button.hidden = !personSupported || !day;
      button.disabled = button.hidden || personBusy || changingDay || (local === undefined && !remote);
      button.setAttribute('aria-busy', String(personBusy));
      button.title = personBusy ? 'מחפש זיהויי אדם…' : direction < 0 ? 'אירוע האדם הקודם (גם בימים קודמים)' : 'אירוע האדם הבא (גם בימים הבאים)';
    }
  }

  function setPersonEvents(times, { ready = false } = {}) {
    people = times.filter(at => at >= start && at < end);
    personReady = ready;
    updatePersonNavigation();
    schedulePaint();
  }

  function jumpToPerson(direction) {
    const button = direction < 0 ? previousPerson : nextPerson;
    if (button.disabled) return;
    const at = direction < 0 ? personBefore : personAfter;
    cancelGesture();
    if (at !== undefined) void onPerson(at);
    else void onPersonSearch?.(direction, personReference(), personAnchor, day);
  }
  previousPerson.addEventListener('click', () => jumpToPerson(-1));
  nextPerson.addEventListener('click', () => jumpToPerson(1));
  function viewport(center, duration = width()) {
    ({ from, to } = timelineViewport(start, end, center, duration));
    schedulePaint();
  }
  function zoom(factor, anchor, f) {
    const span = clamp(width() * factor, Math.min(60, end - start), end - start);
    viewport(anchor + (0.5 - f) * span, span);
  }
  function showPreview(at) {
    preview = valid(at);
    place(preview);
    onPreview(preview);
  }
  function clearPreview(commit = false) {
    clearTimeout(wheelTimer);
    wheelTimer = undefined;
    const at = preview;
    preview = undefined;
    onPreview(null);
    if (commit && at !== undefined) {
      position = at;
      place(position);
      void onSeek(position);
    } else if (Number.isFinite(position)) place(position);
  }
  function cancelGesture() {
    gesture = undefined;
    const ids = [...pointers.keys()];
    pointers.clear();
    for (const id of ids) if (track.hasPointerCapture(id)) track.releasePointerCapture(id);
    clearPreview();
  }
  function pair() {
    const [a, b] = pointers.values();
    return { x: (a.x + b.x) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
  }
  track.addEventListener('pointerdown', event => {
    if (container.hidden || pointers.size >= 2 || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    if (event.pointerType === 'mouse') range.focus({ preventScroll: true });
    if (!pointers.size) {
      clearPreview();
      gesture = { x: event.clientX, from, width: width(), moved: false, pinch: false };
      showPreview(atX(event.clientX));
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    track.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      gesture.pinch = true;
      clearPreview();
    }
  });
  track.addEventListener('pointermove', event => {
    if (!pointers.has(event.pointerId)) return;
    const before = pointers.size === 2 ? pair() : null;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (before) {
      const after = pair();
      if (before.distance > 0 && after.distance > 0) zoom(before.distance / after.distance, atX(before.x), fraction(after.x));
      return;
    }
    if (gesture.pinch) return;
    const dx = event.clientX - gesture.x;
    if (Math.abs(dx) > 5) gesture.moved = true;
    if (gesture.moved && gesture.width < end - start - 1) {
      viewport(gesture.from + gesture.width / 2 - dx * gesture.width / Math.max(1, track.clientWidth));
      showPreview(midpoint());
    } else showPreview(atX(event.clientX));
  });
  track.addEventListener('pointerup', event => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) return;
    const commit = !gesture.pinch;
    gesture = undefined;
    clearPreview(commit);
  });
  for (const name of ['pointercancel', 'lostpointercapture']) track.addEventListener(name, event => {
    if (pointers.has(event.pointerId)) cancelGesture();
  });
  track.addEventListener('wheel', event => {
    if (container.hidden || pointers.size) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1;
    if (!event.ctrlKey && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
      if (width() >= end - start - 1) return;
      const dx = (event.deltaX || event.deltaY) * unit;
      const previous = from;
      viewport(midpoint() + dx * width() / Math.max(1, track.clientWidth));
      if (from === previous) return;
      showPreview(midpoint());
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => clearPreview(true), 220);
    } else {
      clearPreview();
      zoom(Math.exp(clamp(event.deltaY * unit, -180, 180) * 0.004), atX(event.clientX), fraction(event.clientX));
    }
  }, { passive: false });
  range.addEventListener('keydown', event => {
    if (container.hidden || pointers.size) return;
    const delta = { ArrowRight: 15, ArrowLeft: -15, ArrowUp: 60, ArrowDown: -60 }[event.key];
    if (event.key === '+' || event.key === '=' || event.key === '-') {
      event.preventDefault();
      const center = clamp(position, from, to);
      zoom(event.key === '-' ? 2 : 0.5, center, (center - from) / width());
      return;
    }
    if (!delta && !['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.shiftKey && delta) {
      viewport(midpoint() + Math.sign(delta) * width() / 3);
      showPreview(midpoint());
    } else {
      const at = valid(event.key === 'Home' ? start : event.key === 'End' ? end - 1 : (preview ?? position) + delta);
      if (at < from || at >= to) viewport(at);
      showPreview(at);
    }
  });
  range.addEventListener('keyup', event => {
    if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) && preview !== undefined) clearPreview(true);
  });
  range.addEventListener('blur', () => { if (!pointers.size && wheelTimer === undefined) clearPreview(); });
  // Support assistive technology that changes the native slider directly.
  range.addEventListener('change', () => { if (!pointers.size) { showPreview(Number(range.value)); clearPreview(true); } });
  const resize = new ResizeObserver(schedulePaint);

  return {
    hide() { cancelGesture(); resize.disconnect(); container.hidden = true; if (compactDates) dates.hidden = label.hidden = true; day = personAnchor = liveReference = undefined; setPersonEvents([]); },
    setPersonEvents,
    setPersonNavigation({ supported = personSupported, busy = personBusy } = {}) {
      personSupported = supported;
      personBusy = busy;
      updatePersonNavigation();
    },
    anchorPerson(at) { personAnchor = at; updatePersonNavigation(); },
    setLiveReference(at) {
      liveReference = at;
      if (at !== undefined) personAnchor = undefined;
      updatePersonNavigation();
    },
    setDay({ date, days, clips, catalogStatus }, at, { preservePosition = false } = {}) {
      if (!date) return this.hide();
      const sameDay = day === date && !container.hidden;
      // A catalog refresh during a gesture must not replace its viewport or preview.
      if (!sameDay) cancelGesture();
      day = date;
      container.dataset.catalogStatus = catalogStatus ?? 'complete';
      [start, end] = dayBounds(day);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return this.hide();
      position = valid(sameDay && preservePosition ? position : at ?? clips[0]?.start ?? start);
      earlierPersonDay = (days ?? []).some(value => value < day);
      laterPersonDay = (days ?? []).some(value => value > day);
      if (!sameDay) {
        if (personAnchor !== undefined && localParts(personAnchor).date !== day) personAnchor = undefined;
        setPersonEvents([]);
      } else updatePersonNavigation();
      coverage = merged(clips);
      events = merged(clips.filter(clip => clip.event));
      const dayList = [...new Set([...(days ?? []), day])].sort();
      const dateKey = dayList.join(',') + ':' + day;
      if (dates.dataset.key !== dateKey) {
        dates.dataset.key = dateKey;
        dates.replaceChildren(...dayList.map(value => {
          if (compactDates) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value.slice(8, 10) + '/' + value.slice(5, 7);
            option.title = dayTitle.format(new Date(value + 'T12:00:00Z'));
            return option;
          }
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = value.slice(8, 10) + '/' + value.slice(5, 7);
          button.title = dayTitle.format(new Date(value + 'T12:00:00Z'));
          button.setAttribute('aria-label', button.title);
          button.setAttribute('aria-pressed', String(value === day));
          button.addEventListener('click', () => {
            if (value !== day) { cancelGesture(); void onDate(value, position); }
          });
          return button;
        }));
      }
      if (compactDates) { dates.value = day; dates.title = dayTitle.format(new Date(day + 'T12:00:00Z')); dates.hidden = label.hidden = false; }
      if (container.hidden) resize.observe(track);
      container.hidden = false;
      if (!sameDay) viewport(position, end - start);
      else if (preview === undefined && !pointers.size && (position < from || position >= to)) viewport(position);
      if (frame !== undefined) cancelAnimationFrame(frame);
      paint();
      const selected = dates.querySelector('[aria-pressed="true"]');
      if (selected && !sameDay) dates.scrollLeft += selected.getBoundingClientRect().left - dates.getBoundingClientRect().left - (dates.clientWidth - selected.clientWidth) / 2;
    },
    position(at) {
      if (container.hidden || at < start || at >= end) return;
      const old = position;
      position = valid(at);
      updatePersonNavigation();
      if (old === position) return;
      label.textContent = localParts(position).time;
      if (preview !== undefined || pointers.size) return;
      if (old >= from && old < to && (position < from || position >= to)) viewport(position);
      else place(position);
    },
  };
}
