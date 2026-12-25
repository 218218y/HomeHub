import {
  clamp,
  dayBounds,
  localParts,
  mergeCoverage,
  timelineDates,
  timelineProjection,
  timelineViewport,
} from './archive-timeline-model.js';

// Keep the existing public time-helper entry point for browser integrations.
export {
  archiveHours,
  localParts,
  localInstants,
  localSeconds,
  dayBounds,
  coveringClip,
  personPlaybackStart,
  adjacentClip,
  timelineViewport,
  personSearchDays,
  coveredPersonTimes,
  findPersonAcrossDays,
} from './archive-timeline-model.js';

/** @typedef {import('./archive-timeline-model.js').Clip} Clip */
/** @typedef {import('./archive-timeline-model.js').Span} Span */
/** @typedef {{x: number, y: number}} PointerPosition */
/** @typedef {{at: number, offset: number}} Pan */
/** @typedef {{x: number, pan: Pan, width: number, moved: boolean, pinch: boolean}} Gesture */
/** @typedef {{hidden: boolean, disabled: boolean, busy: boolean, title: string}} PersonStep */
/** @typedef {{min: number, max: number, value: number, text: string, markerLeft: number, markerHidden: boolean}} TimelineCursor */
/** @typedef {{day: string, dates: ReturnType<typeof timelineDates>, clock: string, cursor: TimelineCursor, hover: number | null,
 * projection: ReturnType<typeof timelineProjection>, previous: PersonStep, next: PersonStep}} TimelineViewState */
/** @typedef {(container: HTMLElement, controlsRoot: HTMLElement, actions: {
 * chooseDate: (day: string) => void, choosePerson: (direction: number) => void
 * }) => {track: HTMLElement, range: HTMLInputElement, update: (change: Partial<TimelineViewState>) => void, dispose: () => void}} TimelineViewFactory */

// A resting pointer gives the picture back after this long. Moving shows the time again.
const hoverRestMs = 3000;

/** @param {HTMLElement} container
 * @param {{onSeek: (at: number) => void, onDate: (date: string, position: number) => void, onPerson: (at: number) => void, onPersonSearch?: (direction: number, reference: number, anchor: number | undefined, day: string | undefined) => void, onPreview?: (at: number | null) => void, onDays?: (days: string[]) => void, controlsRoot?: HTMLElement, createView: TimelineViewFactory}} options */
export function archiveTimeline(
  container,
  {
    onSeek,
    onDate,
    onPerson,
    onPersonSearch,
    onPreview = () => {},
    onDays = () => {},
    controlsRoot = container,
    createView,
  },
) {
  const lifetime = new AbortController();
  /** @template {keyof HTMLElementEventMap} K @param {HTMLElement} target @param {K} type @param {(event: HTMLElementEventMap[K]) => void} handler @param {AddEventListenerOptions} [options] */
  const listen = (target, type, handler, options = {}) =>
    target.addEventListener(type, handler, { ...options, signal: lifetime.signal });
  const view = createView(container, controlsRoot, { chooseDate, choosePerson: jumpToPerson });
  const { track, range } = view;
  /** @type {Map<number, PointerPosition>} */
  const pointers = new Map();
  let start = NaN,
    end = NaN,
    from = NaN,
    to = NaN,
    position = NaN;
  let navigationStart = NaN,
    navigationEnd = NaN;
  // The instant that panning moves, and how far the middle of the ruler is from it.
  /** @type {Pan | undefined} */ let panned;
  /** @type {string | undefined} */ let day;
  /** @type {number | undefined} */ let preview;
  /** @type {number | undefined} */ let wheelTimer;
  /** @type {number | undefined} */ let hoverX;
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let hoverTimer;
  /** @type {number | undefined} */ let frame;
  /** @type {Gesture | undefined} */ let gesture;
  /** @type {Span[]} */ let coverage = [];
  /** @type {Span[]} */ let events = [];
  /** @type {number[]} */ let people = [];
  /** @type {readonly Clip[]} */ let clips = [];
  /** @type {readonly import('./archive-neighbours.js').KnownDay[]} */ let neighbours = [];
  /** @type {Span[]} */ let loaded = [];
  /** @type {number[]} */ let otherPeople = [];
  /** @type {{day: string, start: number, end: number}[]} */ let otherDays = [];
  /** @type {Map<string, [number, number]>} */ const boundsOf = new Map();
  /** @type {number | undefined} */ let personBefore;
  /** @type {number | undefined} */ let personAfter;
  /** @type {number | undefined} */ let personAnchor;
  /** @type {number | undefined} */ let liveReference;
  let earlierPersonDay = false,
    laterPersonDay = false,
    personSupported = false,
    personReady = false,
    personBusy = false;
  const width = () => to - from;
  const midpoint = () => (from + to) / 2;
  /** @param {number} x */
  const fraction = x => clamp((x - track.getBoundingClientRect().left) / Math.max(1, track.clientWidth), 0, 1);
  /** @param {number} x */
  const atX = x => from + fraction(x) * width();
  /** @param {number} at */
  const valid = at => clamp(Math.floor(at), navigationStart, navigationEnd - 1);
  /** @param {number} at */
  const percent = at => ((at - from) * 100) / width();

  /** @param {number} value */
  function place(value) {
    const at = valid(value);
    const parts = localParts(at);
    const label =
      parts.date === day ? parts.time : parts.date.slice(8) + '/' + parts.date.slice(5, 7) + ' · ' + parts.time;
    view.update({
      clock: localParts(position).time,
      cursor: {
        min: navigationStart,
        max: navigationEnd - 1,
        value: at,
        text: label,
        markerHidden: at < from || at >= to,
        markerLeft: percent(at),
      },
    });
  }
  /** @param {string} date */
  function boundsFor(date) {
    const known = boundsOf.get(date) ?? dayBounds(date);
    boundsOf.set(date, known);
    return known;
  }
  // The selected day stays authoritative. Other days only add what is drawn.
  function combine() {
    const others = neighbours.filter(item => item.day !== day);
    loaded = others.map(item => {
      const [first, last] = boundsFor(item.day);
      return { start: first, end: last };
    });
    const all = [...clips, ...others.flatMap(item => item.clips)];
    coverage = mergeCoverage(all);
    events = mergeCoverage(all.filter(clip => clip.event));
    otherPeople = others.flatMap(item => item.people);
  }
  function requestDays() {
    const center = midpoint();
    const closest = otherDays
      .map(item => ({ day: item.day, distance: Math.max(item.start - center, center - item.end) }))
      .sort((a, b) => a.distance - b.distance);
    onDays(closest.slice(0, from >= start && to <= end ? 2 : 3).map(item => item.day));
  }
  function paint() {
    frame = undefined;
    if (lifetime.signal.aborted || container.hidden || !Number.isFinite(from)) return;
    view.update({
      projection: timelineProjection({
        start,
        end,
        from,
        to,
        trackWidth: Math.max(1, track.clientWidth),
        loaded,
        coverage,
        events,
        people: [...people, ...otherPeople],
      }),
    });
    place(preview ?? position);
    // The ruler may move under a pointer that stays still.
    if (hoverX !== undefined) showHover();
    requestDays();
  }
  function schedulePaint() {
    if (!lifetime.signal.aborted && !container.hidden && frame === undefined) frame = requestAnimationFrame(paint);
  }

  function personReference() {
    return liveReference === undefined
      ? Math.max(position, personAnchor ?? -Infinity)
      : clamp(liveReference, start, end);
  }

  /** @param {number} direction @param {number | undefined} local @returns {PersonStep} */
  function personStep(direction, local) {
    const remote = day && (!personReady || (direction < 0 ? earlierPersonDay : laterPersonDay));
    const changingDay = personAnchor !== undefined && (personAnchor < start || personAnchor >= end);
    const hidden = !personSupported || !day;
    return {
      hidden,
      disabled: hidden || personBusy || changingDay || (local === undefined && !remote),
      busy: personBusy,
      title: personBusy
        ? 'מחפש זיהויי אדם…'
        : direction < 0
          ? 'אירוע האדם הקודם (גם בימים קודמים)'
          : 'אירוע האדם הבא (גם בימים הבאים)',
    };
  }

  function updatePersonNavigation() {
    const at = personReference();
    personBefore = people.findLast(time => time < at && time !== personAnchor);
    personAfter = people.find(time => time > at && time !== personAnchor);
    view.update({ previous: personStep(-1, personBefore), next: personStep(1, personAfter) });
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
    const at = direction < 0 ? personBefore : personAfter;
    if (lifetime.signal.aborted || personStep(direction, at).disabled) return;
    cancelGesture();
    if (at !== undefined) void onPerson(at);
    else void onPersonSearch?.(direction, personReference(), personAnchor, day);
  }
  /** @param {string} chosen */
  function chooseDate(chosen) {
    if (lifetime.signal.aborted || !day || chosen === day) return;
    cancelGesture();
    void onDate(chosen, position);
  }
  /** @param {number} center */
  function viewport(center, duration = width()) {
    ({ from, to } = timelineViewport(navigationStart, navigationEnd, center, duration));
    schedulePaint();
  }
  /** The marker keeps its place while the ruler moves under it. At the first and
   * last day the ruler stops and the marker goes on, so every hour is reachable.
   * @returns {Pan} */
  function panStart() {
    if (panned) return panned;
    const at = preview ?? position;
    return at >= from && at < to ? { at, offset: midpoint() - at } : { at: midpoint(), offset: 0 };
  }
  /** @param {Pan} start @param {number} distance */
  function pan({ at: origin, offset }, distance) {
    const at = clamp(origin + distance, navigationStart, navigationEnd);
    viewport(at + offset);
    showPreview(at);
    panned = { at, offset };
  }
  /** @param {number} factor @param {number} anchor @param {number} f */
  function zoom(factor, anchor, f) {
    const span = clamp(width() * factor, Math.min(60, end - start), end - start);
    viewport(anchor + (0.5 - f) * span, span);
  }
  /** @param {number} at */
  function showPreview(at) {
    clearHover();
    preview = valid(at);
    place(preview);
    onPreview(preview);
  }
  /** The time a click at the pointer would choose. It never becomes the chosen time by itself. */
  function showHover() {
    if (hoverX === undefined || preview !== undefined || pointers.size) return;
    const at = valid(atX(hoverX));
    view.update({ hover: percent(at) });
    if (hoverTimer !== undefined) onPreview(at);
  }
  function clearHover() {
    if (hoverX === undefined) return;
    clearTimeout(hoverTimer);
    hoverX = hoverTimer = undefined;
    view.update({ hover: null });
    if (preview === undefined) onPreview(null);
  }
  function clearPreview(commit = false) {
    clearTimeout(wheelTimer);
    wheelTimer = undefined;
    const at = preview;
    preview = undefined;
    panned = undefined;
    onPreview(null);
    if (commit && at !== undefined) {
      // Keep the selected catalogue day authoritative until the seek loads
      // the neighbouring day. The request itself uses the absolute instant.
      if (at >= start && at < end) position = at;
      place(at);
      void onSeek(at);
    } else if (Number.isFinite(position)) place(position);
  }
  function cancelGesture() {
    clearHover();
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
      gesture = { x: event.clientX, pan: panStart(), width: width(), moved: false, pinch: false };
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
    if (!pointers.has(event.pointerId)) {
      if (event.pointerType !== 'mouse' || event.buttons || pointers.size || container.hidden) return;
      hoverX = event.clientX;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        hoverTimer = undefined;
        if (preview === undefined) onPreview(null);
      }, hoverRestMs);
      showHover();
      return;
    }
    const before = pointers.size === 2 ? pair() : null;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (before) {
      const after = pair();
      if (after && before.distance > 0 && after.distance > 0)
        zoom(before.distance / after.distance, atX(before.x), fraction(after.x));
      return;
    }
    if (!gesture || gesture.pinch) return;
    const dx = event.clientX - gesture.x;
    if (Math.abs(dx) > 5) gesture.moved = true;
    if (gesture.moved && gesture.width < navigationEnd - navigationStart - 1) {
      pan(gesture.pan, (-dx * gesture.width) / Math.max(1, track.clientWidth));
    } else showPreview(atX(event.clientX));
  });
  listen(track, 'pointerup', event => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) return;
    const commit = Boolean(gesture && !gesture.pinch);
    gesture = undefined;
    clearPreview(commit);
  });
  listen(track, 'pointerleave', clearHover);
  for (const name of /** @type {const} */ (['pointercancel', 'lostpointercapture']))
    listen(track, name, event => {
      if (pointers.has(event.pointerId)) cancelGesture();
    });
  listen(
    track,
    'wheel',
    event => {
      if (container.hidden || pointers.size) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1;
      if (!event.ctrlKey && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
        const dx = (event.deltaX || event.deltaY) * unit;
        pan(panStart(), (dx * width()) / Math.max(1, track.clientWidth));
        clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => clearPreview(true), 220);
      } else {
        clearPreview();
        zoom(Math.exp(clamp(event.deltaY * unit, -180, 180) * 0.004), atX(event.clientX), fraction(event.clientX));
      }
    },
    { passive: false },
  );
  listen(range, 'keydown', event => {
    if (container.hidden || pointers.size) return;
    const delta =
      event.key === 'ArrowRight'
        ? 15
        : event.key === 'ArrowLeft'
          ? -15
          : event.key === 'ArrowUp'
            ? 60
            : event.key === 'ArrowDown'
              ? -60
              : 0;
    if (event.key === '+' || event.key === '=' || event.key === '-') {
      event.preventDefault();
      const center = clamp(position, from, to);
      zoom(event.key === '-' ? 2 : 0.5, center, (center - from) / width());
      return;
    }
    if (!delta && !['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.shiftKey && delta) {
      pan(panStart(), (Math.sign(delta) * width()) / 3);
    } else {
      const at = valid(event.key === 'Home' ? start : event.key === 'End' ? end - 1 : (preview ?? position) + delta);
      if (at < from || at >= to) viewport(at);
      showPreview(at);
    }
  });
  listen(range, 'keyup', event => {
    if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) && preview !== undefined)
      clearPreview(true);
  });
  listen(range, 'blur', () => {
    if (!pointers.size && wheelTimer === undefined) clearPreview();
  });
  // Support assistive technology that changes the native slider directly.
  listen(range, 'change', () => {
    if (!container.hidden && !pointers.size && Number.isFinite(Number(range.value))) {
      showPreview(Number(range.value));
      clearPreview(true);
    }
  });
  const resize = new ResizeObserver(schedulePaint);

  function hide() {
    cancelGesture();
    resize.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    container.hidden = true;
    view.update({ day: '', dates: [], clock: '' });
    day = personAnchor = liveReference = undefined;
    setPersonEvents([]);
  }
  return {
    hide() {
      if (!lifetime.signal.aborted) hide();
    },
    dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      hide();
      view.dispose();
    },
    /** @param {readonly number[]} times @param {{ready?: boolean}} [options] */
    setPersonEvents(times, options) {
      if (!lifetime.signal.aborted) setPersonEvents(times, options);
    },
    setPersonNavigation({ supported = personSupported, busy = personBusy } = {}) {
      if (lifetime.signal.aborted) return;
      personSupported = supported;
      personBusy = busy;
      updatePersonNavigation();
    },
    /** @param {number | undefined} at */
    anchorPerson(at) {
      if (!lifetime.signal.aborted) {
        personAnchor = at;
        updatePersonNavigation();
      }
    },
    /** @param {number | undefined} at */
    setLiveReference(at) {
      if (lifetime.signal.aborted) return;
      liveReference = at;
      if (at !== undefined) personAnchor = undefined;
      updatePersonNavigation();
    },
    /** @param {readonly import('./archive-neighbours.js').KnownDay[]} known */
    setNeighbours(known) {
      if (lifetime.signal.aborted) return;
      neighbours = known;
      combine();
      schedulePaint();
    },
    /** @param {{date?: string | null, days?: readonly string[], clips: readonly Clip[], catalogStatus?: string}} catalog @param {number | undefined} [at] */
    setDay({ date, days, clips: dayClips, catalogStatus }, at, { preservePosition = false } = {}) {
      if (lifetime.signal.aborted) return;
      if (!date) return hide();
      const bounds = dayBounds(date);
      if (!bounds.every(Number.isFinite)) return hide();
      const sameDay = day === date && !container.hidden;
      const previousWidth = container.hidden ? NaN : width();
      const dates = timelineDates(date, days);
      // A catalog refresh during a gesture must not replace its viewport or preview.
      if (!sameDay) cancelGesture();
      day = date;
      container.dataset.catalogStatus = catalogStatus ?? 'complete';
      [start, end] = bounds;
      const first = dates[0]?.value ?? date;
      const last = dates.at(-1)?.value ?? date;
      navigationStart = dayBounds(first)[0];
      navigationEnd = dayBounds(last)[1];
      const chosen = sameDay && preservePosition ? position : (at ?? dayClips[0]?.start ?? start);
      position = clamp(Math.floor(Number.isFinite(chosen) ? chosen : start), start, end - 1);
      earlierPersonDay = (days ?? []).some(value => value < date);
      laterPersonDay = (days ?? []).some(value => value > date);
      if (!sameDay) {
        if (personAnchor !== undefined && localParts(personAnchor).date !== day) personAnchor = undefined;
        setPersonEvents([]);
      } else updatePersonNavigation();
      clips = dayClips;
      otherDays = dates
        .filter(item => item.value !== date)
        .map(({ value }) => {
          const [first, last] = boundsFor(value);
          return { day: value, start: first, end: last };
        });
      combine();
      view.update({ day, dates });
      if (container.hidden) resize.observe(track);
      container.hidden = false;
      if (!sameDay) {
        // Keep the zoom across midnight.
        const duration = Number.isFinite(previousWidth) ? Math.min(previousWidth, end - start) : end - start;
        ({ from, to } = timelineViewport(start, end, position, duration));
      } else if (preview === undefined && !pointers.size && (position < from || position >= to)) viewport(position);
      if (frame !== undefined) cancelAnimationFrame(frame);
      paint();
    },
    /** @param {number} at */
    position(at) {
      if (lifetime.signal.aborted || container.hidden || !Number.isFinite(at) || at < start || at >= end) return;
      const old = position;
      position = valid(at);
      if (old === position) return;
      updatePersonNavigation();
      view.update({ clock: localParts(position).time });
      if (preview !== undefined || pointers.size) return;
      if (old >= from && old < to && (position < from || position >= to)) viewport(position);
      else place(position);
    },
  };
}
