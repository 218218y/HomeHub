import { clamp, dayBounds, localParts, mergeCoverage, timelineDates, timelineProjection, timelineViewport } from './archive-timeline-model.js';

// Keep the existing public time-helper entry point for browser integrations.
export { archiveHours, localParts, localInstants, localSeconds, dayBounds, coveringClip, personPlaybackStart, adjacentClip, timelineViewport, personSearchDays, coveredPersonTimes, findPersonAcrossDays } from './archive-timeline-model.js';

/** @typedef {import('./archive-timeline-model.js').Clip} Clip */
/** @typedef {import('./archive-timeline-model.js').Span} Span */
/** @typedef {{x: number, y: number}} PointerPosition */
/** @typedef {{x: number, from: number, width: number, moved: boolean, pinch: boolean}} Gesture */
/** @template T @param {T | null} value @param {string} selector @returns {T} */
function required(value, selector) {
  if (!value) throw new Error('Missing archive timeline element: ' + selector);
  return value;
}
/** @param {HTMLElement} container
 * @param {{onSeek: (at: number) => void, onDate: (date: string, position: number) => void, onPerson: (at: number) => void, onPersonSearch?: (direction: number, reference: number, anchor: number | undefined, day: string | undefined) => void, onPreview?: (at: number | null) => void, controlsRoot?: HTMLElement}} options */
export function archiveTimeline(container, { onSeek, onDate, onPerson, onPersonSearch, onPreview = () => {}, controlsRoot = container }) {
  const lifetime = new AbortController();
  /** @template {keyof HTMLElementEventMap} K @param {HTMLElement} target @param {K} type @param {(event: HTMLElementEventMap[K]) => void} handler @param {AddEventListenerOptions} [options] */
  const listen = (target, type, handler, options = {}) => target.addEventListener(type, handler, { ...options, signal: lifetime.signal });
  /** @param {string} selector @returns {HTMLElement} */
  const find = selector => required(container.querySelector(selector), selector);
  /** @type {HTMLElement} */
  const dates = required(controlsRoot.querySelector('.day-rail-dates'), '.day-rail-dates');
  const compactDates = dates.tagName === 'SELECT' ? /** @type {HTMLSelectElement} */ (dates) : undefined;
  const track = find('.day-rail-track');
  const spans = find('.day-rail-spans');
  const ticks = find('.day-rail-ticks');
  const marker = find('.day-rail-marker');
  const range = required(track.querySelector('input'), 'input');
  /** @type {HTMLElement} */
  const label = required(controlsRoot.querySelector('.day-rail-clock'), '.day-rail-clock');
  if (compactDates) listen(dates, 'change', () => {
    const chosen = compactDates.value;
    if (chosen !== day && day) { compactDates.value = day; cancelGesture(); void onDate(chosen, position); }
  });
  if (!compactDates) listen(dates, 'click', event => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button[data-date]');
    if (!(button instanceof HTMLButtonElement) || !dates.contains(button) || !day || !button.dataset.date || button.dataset.date === day) return;
    cancelGesture();
    void onDate(button.dataset.date, position);
  });
  /** @type {HTMLButtonElement} */
  const previousPerson = required(container.querySelector('.day-rail-person-previous'), '.day-rail-person-previous');
  /** @type {HTMLButtonElement} */
  const nextPerson = required(container.querySelector('.day-rail-person-next'), '.day-rail-person-next');
  /** @type {Map<number, PointerPosition>} */
  const pointers = new Map();
  let start = NaN, end = NaN, from = NaN, to = NaN, position = NaN;
  /** @type {string | undefined} */ let day;
  /** @type {number | undefined} */ let preview;
  /** @type {number | undefined} */ let wheelTimer;
  /** @type {number | undefined} */ let frame;
  /** @type {Gesture | undefined} */ let gesture;
  /** @type {Span[]} */ let coverage = [];
  /** @type {Span[]} */ let events = [];
  /** @type {number[]} */ let people = [];
  /** @type {number | undefined} */ let personBefore;
  /** @type {number | undefined} */ let personAfter;
  /** @type {number | undefined} */ let personAnchor;
  /** @type {number | undefined} */ let liveReference;
  let earlierPersonDay = false, laterPersonDay = false, personSupported = false, personReady = false, personBusy = false;
  const width = () => to - from;
  const midpoint = () => (from + to) / 2;
  /** @param {number} x */
  const fraction = x => clamp((x - track.getBoundingClientRect().left) / Math.max(1, track.clientWidth), 0, 1);
  /** @param {number} x */
  const atX = x => from + fraction(x) * width();
  /** @param {number} at */
  const valid = at => clamp(Math.floor(at), start, end - 1);
  /** @param {number} at */
  const percent = at => (at - from) * 100 / width() + '%';

  /** @param {number} value */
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
    if (lifetime.signal.aborted || container.hidden || !Number.isFinite(from)) return;
    const projection = timelineProjection({ start, from, to, trackWidth: Math.max(1, track.clientWidth), coverage, events, people });
    spans.replaceChildren(...projection.segments.map(value => {
      const segment = document.createElement('span');
      if (value.kind !== 'coverage') segment.className = 'day-rail-' + value.kind;
      segment.style.left = value.left + '%';
      if (value.right !== undefined) segment.style.right = value.right + '%';
      return segment;
    }));
    ticks.replaceChildren(...projection.ticks.flatMap(value => {
      const mark = document.createElement('span');
      mark.className = 'day-tick-' + value.kind;
      mark.style.left = value.left + '%';
      if (!value.caption) return [mark];
      const caption = document.createElement('span');
      caption.className = 'day-tick-label';
      caption.textContent = value.caption.text;
      caption.style.left = value.caption.leftPx + 'px';
      return [mark, caption];
    }));
    place(preview ?? position);
  }
  function schedulePaint() { if (!lifetime.signal.aborted && !container.hidden && frame === undefined) frame = requestAnimationFrame(paint); }

  function personReference() {
    return liveReference === undefined ? Math.max(position, personAnchor ?? -Infinity) : clamp(liveReference, start, end);
  }

  function updatePersonNavigation() {
    const at = personReference();
    personBefore = people.findLast(time => time < at && time !== personAnchor);
    personAfter = people.find(time => time > at && time !== personAnchor);
    /** @type {[HTMLButtonElement, number, number | undefined][]} */
    const navigation = [[previousPerson, -1, personBefore], [nextPerson, 1, personAfter]];
    for (const [button, direction, local] of navigation) {
      const remote = day && (!personReady || (direction < 0 ? earlierPersonDay : laterPersonDay));
      const changingDay = personAnchor !== undefined && (personAnchor < start || personAnchor >= end);
      button.hidden = !personSupported || !day;
      button.disabled = button.hidden || personBusy || changingDay || (local === undefined && !remote);
      button.setAttribute('aria-busy', String(personBusy));
      button.title = personBusy ? 'מחפש זיהויי אדם…' : direction < 0 ? 'אירוע האדם הקודם (גם בימים קודמים)' : 'אירוע האדם הבא (גם בימים הבאים)';
    }
  }

  /** @param {readonly number[]} times @param {{ready?: boolean}} [options] */
  function setPersonEvents(times, { ready = false } = {}) {
    people = times.filter(at => at >= start && at < end);
    personReady = ready;
    updatePersonNavigation();
    schedulePaint();
  }

  /** @param {number} direction */
  function jumpToPerson(direction) {
    const button = direction < 0 ? previousPerson : nextPerson;
    if (button.disabled) return;
    const at = direction < 0 ? personBefore : personAfter;
    cancelGesture();
    if (at !== undefined) void onPerson(at);
    else void onPersonSearch?.(direction, personReference(), personAnchor, day);
  }
  listen(previousPerson, 'click', () => jumpToPerson(-1));
  listen(nextPerson, 'click', () => jumpToPerson(1));
  /** @param {number} center */
  function viewport(center, duration = width()) {
    ({ from, to } = timelineViewport(start, end, center, duration));
    schedulePaint();
  }
  /** @param {number} factor @param {number} anchor @param {number} f */
  function zoom(factor, anchor, f) {
    const span = clamp(width() * factor, Math.min(60, end - start), end - start);
    viewport(anchor + (0.5 - f) * span, span);
  }
  /** @param {number} at */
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
    if (!a || !b) return;
    return { x: (a.x + b.x) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
  }
  listen(track, 'pointerdown', event => {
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
    if (pointers.size === 2 && gesture) {
      gesture.pinch = true;
      clearPreview();
    }
  });
  listen(track, 'pointermove', event => {
    if (!pointers.has(event.pointerId)) return;
    const before = pointers.size === 2 ? pair() : null;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (before) {
      const after = pair();
      if (after && before.distance > 0 && after.distance > 0) zoom(before.distance / after.distance, atX(before.x), fraction(after.x));
      return;
    }
    if (!gesture || gesture.pinch) return;
    const dx = event.clientX - gesture.x;
    if (Math.abs(dx) > 5) gesture.moved = true;
    if (gesture.moved && gesture.width < end - start - 1) {
      viewport(gesture.from + gesture.width / 2 - dx * gesture.width / Math.max(1, track.clientWidth));
      showPreview(midpoint());
    } else showPreview(atX(event.clientX));
  });
  listen(track, 'pointerup', event => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) return;
    const commit = Boolean(gesture && !gesture.pinch);
    gesture = undefined;
    clearPreview(commit);
  });
  for (const name of /** @type {const} */ (['pointercancel', 'lostpointercapture'])) listen(track, name, event => {
    if (pointers.has(event.pointerId)) cancelGesture();
  });
  listen(track, 'wheel', event => {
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
  listen(range, 'keydown', event => {
    if (container.hidden || pointers.size) return;
    const delta = event.key === 'ArrowRight' ? 15 : event.key === 'ArrowLeft' ? -15 : event.key === 'ArrowUp' ? 60 : event.key === 'ArrowDown' ? -60 : 0;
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
  listen(range, 'keyup', event => {
    if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) && preview !== undefined) clearPreview(true);
  });
  listen(range, 'blur', () => { if (!pointers.size && wheelTimer === undefined) clearPreview(); });
  // Support assistive technology that changes the native slider directly.
  listen(range, 'change', () => { if (!container.hidden && !pointers.size && Number.isFinite(Number(range.value))) { showPreview(Number(range.value)); clearPreview(true); } });
  const resize = new ResizeObserver(schedulePaint);

  function hide() {
    cancelGesture();
    resize.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    container.hidden = true;
    if (compactDates) dates.hidden = label.hidden = true;
    day = personAnchor = liveReference = undefined;
    setPersonEvents([]);
  }
  return {
    hide() { if (!lifetime.signal.aborted) hide(); },
    dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      hide();
    },
    /** @param {readonly number[]} times @param {{ready?: boolean}} [options] */
    setPersonEvents(times, options) { if (!lifetime.signal.aborted) setPersonEvents(times, options); },
    setPersonNavigation({ supported = personSupported, busy = personBusy } = {}) {
      if (lifetime.signal.aborted) return;
      personSupported = supported;
      personBusy = busy;
      updatePersonNavigation();
    },
    /** @param {number | undefined} at */
    anchorPerson(at) { if (!lifetime.signal.aborted) { personAnchor = at; updatePersonNavigation(); } },
    /** @param {number | undefined} at */
    setLiveReference(at) {
      if (lifetime.signal.aborted) return;
      liveReference = at;
      if (at !== undefined) personAnchor = undefined;
      updatePersonNavigation();
    },
    /** @param {{date?: string, days?: readonly string[], clips: readonly Clip[], catalogStatus?: string}} catalog @param {number | undefined} [at] */
    setDay({ date, days, clips, catalogStatus }, at, { preservePosition = false } = {}) {
      if (lifetime.signal.aborted) return;
      if (!date) return hide();
      const bounds = dayBounds(date);
      if (!bounds.every(Number.isFinite)) return hide();
      const sameDay = day === date && !container.hidden;
      // A catalog refresh during a gesture must not replace its viewport or preview.
      if (!sameDay) cancelGesture();
      day = date;
      container.dataset.catalogStatus = catalogStatus ?? 'complete';
      [start, end] = bounds;
      const chosen = sameDay && preservePosition ? position : at ?? clips[0]?.start ?? start;
      position = valid(Number.isFinite(chosen) ? chosen : start);
      earlierPersonDay = (days ?? []).some(value => value < date);
      laterPersonDay = (days ?? []).some(value => value > date);
      if (!sameDay) {
        if (personAnchor !== undefined && localParts(personAnchor).date !== day) personAnchor = undefined;
        setPersonEvents([]);
      } else updatePersonNavigation();
      coverage = mergeCoverage(clips);
      events = mergeCoverage(clips.filter(clip => clip.event));
      const dayList = timelineDates(day, days);
      const dateKey = dayList.map(item => item.value).join(',') + ':' + day;
      if (dates.dataset.key !== dateKey) {
        dates.dataset.key = dateKey;
        dates.replaceChildren(...dayList.map(({ value, label, title }) => {
          if (compactDates) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            option.title = title;
            return option;
          }
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          button.title = title;
          button.setAttribute('aria-label', button.title);
          button.setAttribute('aria-pressed', String(value === day));
          button.dataset.date = value;
          return button;
        }));
      }
      if (compactDates) { compactDates.value = day; dates.title = dayList.find(item => item.value === day)?.title ?? ''; dates.hidden = label.hidden = false; }
      if (container.hidden) resize.observe(track);
      container.hidden = false;
      if (!sameDay) viewport(position, end - start);
      else if (preview === undefined && !pointers.size && (position < from || position >= to)) viewport(position);
      if (frame !== undefined) cancelAnimationFrame(frame);
      paint();
      /** @type {HTMLElement | null} */
      const selected = dates.querySelector('[aria-pressed="true"]');
      if (selected && !sameDay) dates.scrollLeft += selected.getBoundingClientRect().left - dates.getBoundingClientRect().left - (dates.clientWidth - selected.clientWidth) / 2;
    },
    /** @param {number} at */
    position(at) {
      if (lifetime.signal.aborted || container.hidden || !Number.isFinite(at) || at < start || at >= end) return;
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
