import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveTimeline, localSeconds } from '../public/archive-timeline.js';
import { dayBounds, mergeCoverage, timelineDates, timelineProjection } from '../public/archive-timeline-model.js';
import { archiveEventImages } from '../public/archive-event-images.js';
import { archivePresentation } from '../public/archive-presentation.js';
import { archiveExport } from '../public/archive-export.js';

const day = '2026-11-24';
const start = localSeconds(day, '00:00');

test('timeline coverage is chronological, preserves gaps and never mutates input', () => {
  const clips = Object.freeze([
    { start: start + 100, duration: 20 },
    { start, duration: 20 },
    { start: start + 10, duration: 25 },
    { start: start + 120, duration: 10 },
  ]);
  assert.deepEqual(mergeCoverage(clips), [
    { start, end: start + 35 },
    { start: start + 100, end: start + 130 },
  ]);
  assert.equal(clips[0].start, start + 100);
});

test('timeline projection clips coverage and distinguishes events from person markers', () => {
  const result = timelineProjection({
    start,
    from: start + 60,
    to: start + 120,
    trackWidth: 300,
    coverage: [
      { start, end: start + 90 },
      { start: start + 110, end: start + 140 },
    ],
    events: [{ start: start + 75, end: start + 80 }],
    people: [start + 59, start + 90, start + 120],
  });
  assert.deepEqual(
    result.segments.map(({ kind, left, right }) => [
      kind,
      Math.round(left),
      right === undefined ? undefined : Math.round(right),
    ]),
    [
      ['coverage', 0, 50],
      ['coverage', 83, 0],
      ['event', 25, 67],
      ['person', 50, undefined],
    ],
  );
  assert.ok(result.ticks.length > 0);
  for (const { left, caption } of result.ticks) {
    assert.ok(left >= 0 && left < 100);
    if (caption) assert.ok(caption.leftPx >= 0 && caption.leftPx <= 300);
  }
});

test('timeline model preserves both repeated hours and rejects invalid calendar dates', () => {
  const [from, to] = dayBounds('2026-10-25');
  const { ticks } = timelineProjection({
    start: from,
    from,
    to,
    trackWidth: 2500,
    coverage: [],
    events: [],
    people: [],
  });
  assert.equal(ticks.filter(tick => tick.kind === 'hour').length, 25);
  assert.equal(ticks.filter(tick => tick.caption?.text === '01:00').length, 2);
  assert.ok(dayBounds('2026-02-30').every(Number.isNaN));
  assert.ok(dayBounds('invalid').every(Number.isNaN));
  assert.deepEqual(
    timelineDates(day, ['2026-11-23', day, 'invalid', '2026-02-30']).map(item => item.value),
    ['2026-11-23', day],
  );
});

test('crossing midnight distinguishes the adjacent unloaded day from an empty recording interval', () => {
  const [, end] = dayBounds(day);
  const result = timelineProjection({
    start,
    end,
    from: start - 1800,
    to: start + 1800,
    trackWidth: 500,
    coverage: [{ start, end: start + 1200 }],
    events: [],
    people: [],
  });
  assert.deepEqual(result.segments[0], { kind: 'unloaded', left: 0, right: 50 });
  assert.ok(result.ticks.some(tick => tick.caption?.text === '24/11'));
});

// Small EventTarget-backed test port: exercises actual controller listeners and
// cancellation without claiming browser layout, native popover or pointer parity.
class Element extends EventTarget {
  constructor(tagName = 'DIV') {
    super();
    this.tagName = tagName;
  }
  fields = new Map();
  attrs = new Map();
  children = [];
  dataset = {};
  style = { setProperty() {}, removeProperty() {} };
  captures = new Set();
  classList = {
    toggle() {},
    add() {},
    remove() {},
    contains() {
      return false;
    },
  };
  hidden = false;
  clientWidth = 500;
  scrollLeft = 0;
  isConnected = true;
  querySelector(selector) {
    return this.fields.get(selector) ?? null;
  }
  querySelectorAll(selector) {
    return this.fields.get(selector) ?? [];
  }
  setAttribute(key, value) {
    this.attrs.set(key, value);
  }
  getAttribute(key) {
    return this.attrs.get(key) ?? null;
  }
  hasAttribute(key) {
    return this.attrs.has(key);
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 500, height: 100 };
  }
  contains(node) {
    return node === this || this.children.includes(node);
  }
  matches() {
    return false;
  }
  focus() {}
  append(node) {
    node.parentElement = this;
    this.children.push(node);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setPointerCapture(id) {
    this.captures.add(id);
  }
  hasPointerCapture(id) {
    return this.captures.has(id);
  }
  releasePointerCapture(id) {
    this.captures.delete(id);
  }
}
function event(target, type, props = {}) {
  target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), props));
}
function environment(t) {
  const frames = new Map(),
    observers = [],
    mutations = [],
    intersections = [];
  let next = 0;
  class Observer {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {
      this.observing = true;
    }
    disconnect() {
      this.observing = false;
    }
  }
  class Mutation extends Observer {
    constructor(callback) {
      super(callback);
      mutations.push(this);
    }
  }
  class Intersection extends Observer {
    constructor(callback) {
      super(callback);
      intersections.push(this);
    }
  }
  const document = new Element();
  document.createElement = tag => new Element(tag.toUpperCase());
  const window = new Element();
  for (const [key, value] of Object.entries({
    document,
    window,
    Node: Element,
    ResizeObserver: Observer,
    MutationObserver: Mutation,
    IntersectionObserver: Intersection,
    requestAnimationFrame: callback => {
      frames.set(++next, callback);
      return next;
    },
    cancelAnimationFrame: id => frames.delete(id),
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() =>
      previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key),
    );
  }
  return { frames, observers, mutations, intersections, window };
}
function railFixture() {
  const root = new Element();
  root.hidden = true;
  const track = new Element(),
    range = new Element('INPUT');
  const seeks = [],
    previews = [],
    dates = [],
    wanted = [];
  let chooseDate,
    disposed = false;
  const state = {};
  const rail = archiveTimeline(root, {
    createView(_container, _controlsRoot, actions) {
      chooseDate = actions.chooseDate;
      return {
        track,
        range,
        update(change) {
          assert.equal(disposed, false);
          Object.assign(state, change);
        },
        dispose() {
          disposed = true;
        },
      };
    },
    onSeek: at => seeks.push(at),
    onDate: date => dates.push(date),
    onPerson() {},
    onPreview: at => previews.push(at),
    onDays: days => wanted.push(days),
  });
  const show = () => rail.setDay({ date: day, days: [day, '2026-11-23'], clips: [{ start, duration: 100 }] }, start);
  return {
    root,
    track,
    range,
    seeks,
    previews,
    dates,
    wanted,
    rail,
    show,
    state,
    chooseDate,
    disposed: () => disposed,
  };
}

test('hidden timeline cancels pending paint and pointer gesture without seeking; reopen stays usable', t => {
  const { frames, observers } = environment(t);
  const { root, track, range, seeks, rail, show } = railFixture();
  show();
  event(track, 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: 100, clientY: 0 });
  assert.equal(track.hasPointerCapture(1), true);
  rail.setPersonEvents([start + 20]);
  assert.equal(frames.size, 1);
  rail.hide();
  assert.equal(frames.size, 0);
  assert.equal(observers[0].observing, false);
  assert.equal(track.hasPointerCapture(1), false);
  event(track, 'pointerup', { pointerId: 1 });
  assert.deepEqual(seeks, []);
  show();
  range.value = String(start + 12);
  event(range, 'change');
  assert.deepEqual(seeks, [start + 12]);
  assert.equal(root.hidden, false);
  rail.dispose();
});

test('dragging the entire day rail crosses midnight in both directions and seeks only on release', t => {
  environment(t);
  const { track, rail, seeks, previews, show, state } = railFixture();
  const previous = '2026-11-23';
  const [previousStart, previousEnd] = dayBounds(previous);
  const [currentStart, currentEnd] = dayBounds(day);
  show();
  const drag = (from, to) => {
    event(track, 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: from, clientY: 0 });
    event(track, 'pointermove', { pointerId: 1, clientX: to, clientY: 0 });
    const target = previews.at(-1);
    event(track, 'pointerup', { pointerId: 1 });
    return target;
  };
  const earlier = drag(50, 450);
  assert.ok(earlier >= previousStart && earlier < previousEnd);
  assert.match(state.cursor.text, /23\/11/);
  assert.deepEqual(seeks, [earlier]);
  rail.setDay({ date: previous, days: [previous, day], clips: [] }, earlier);
  const later = drag(450, 50);
  assert.ok(later >= currentStart && later < currentEnd);
  assert.deepEqual(seeks, [earlier, later]);
  rail.dispose();
});

test('a mouse over the rail previews the exact time a click would choose, without choosing it', t => {
  environment(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { track, rail, seeks, previews, show, state } = railFixture();
  show();
  const move = (x, extra) =>
    event(track, 'pointermove', { pointerType: 'mouse', buttons: 0, pointerId: 1, clientX: x, clientY: 0, ...extra });
  const chosen = { ...state.cursor };
  move(123);
  const hovered = previews.at(-1);
  assert.equal(hovered, start + Math.floor((123 / 500) * 86400));
  assert.ok(Math.abs(state.hover - 24.6) < 0.01);
  assert.deepEqual(state.cursor, chosen);
  assert.deepEqual(seeks, []);

  event(track, 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: 123, clientY: 0 });
  assert.equal(state.hover, null);
  event(track, 'pointerup', { pointerId: 1 });
  assert.deepEqual(seeks, [hovered]);
  assert.equal(previews.at(-1), null);

  move(200);
  assert.notEqual(previews.at(-1), null);
  event(track, 'pointerleave', { pointerType: 'mouse', pointerId: 1 });
  assert.deepEqual([previews.at(-1), state.hover], [null, null]);

  // A pointer that rests gives the picture back and keeps its line.
  move(200);
  t.mock.timers.tick(3000);
  assert.equal(previews.at(-1), null);
  assert.ok(Math.abs(state.hover - 40) < 0.01);

  const before = previews.length;
  move(210, { pointerType: 'touch' });
  move(210, { buttons: 2 });
  assert.equal(previews.length, before);
  rail.dispose();
  assert.equal(seeks.length, 1);
});

test('dragging a whole-day rail reaches every hour of the first and last recorded days', t => {
  environment(t);
  const { track, range, rail, seeks, previews, state } = railFixture();
  const first = '2026-11-23';
  const hour = 3600,
    pixels = hours => (hours * 500) / 24;
  const select = (date, at) => rail.setDay({ date, days: [first, day], clips: [] }, at);
  const press = x =>
    event(track, 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: x, clientY: 0 });
  const move = x => {
    event(track, 'pointermove', { pointerId: 1, clientX: x, clientY: 0 });
    return previews.at(-1);
  };
  const release = () => event(track, 'pointerup', { pointerId: 1 });
  const near = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) <= 1, `${(actual - start) / hour} instead of ${(expected - start) / hour}`);

  // On the last day the rail cannot move further, and the marker continues.
  select(day, start + 9 * hour);
  press(400);
  near(move(400 - pixels(2)), start + 11 * hour);
  near(move(400 - pixels(5)), start + 14 * hour);
  assert.ok(Math.abs(state.cursor.markerLeft - (14 * 100) / 24) < 0.1, 'the marker shows the chosen hour');
  near(move(400 - pixels(9)), start + 18 * hour);
  release();
  near(seeks.at(-1), start + 18 * hour);
  // The next drag continues from there, up to the last second of the day.
  press(450);
  near(move(450 - pixels(3)), start + 21 * hour);
  near(move(0), start + 24 * hour - 1);
  // Turning back crosses noon again without a jump.
  near(move(450 + pixels(1)), start + 17 * hour);
  event(track, 'pointercancel', { pointerId: 1 });

  event(track, 'wheel', { deltaX: pixels(2), deltaY: 0, deltaMode: 0, ctrlKey: false, shiftKey: false });
  event(track, 'wheel', { deltaX: pixels(2), deltaY: 0, deltaMode: 0, ctrlKey: false, shiftKey: false });
  near(previews.at(-1), start + 22 * hour);
  event(range, 'blur');

  const [firstStart] = dayBounds(first);
  select(first, firstStart + 15 * hour);
  press(100);
  near(move(100 + pixels(6)), firstStart + 9 * hour);
  near(move(100 + pixels(14)), firstStart + hour);
  release();
  near(seeks.at(-1), firstStart + hour);
  rail.dispose();
});

test('dragging into another day shows its coverage and markers before the pointer is released', t => {
  const { frames } = environment(t);
  const { track, rail, seeks, show, state, wanted } = railFixture();
  const previous = '2026-11-23';
  const [previousStart, previousEnd] = dayBounds(previous);
  const paint = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const run of pending) run();
  };
  show();
  assert.deepEqual(wanted.at(-1), [previous], 'the closest recorded day is requested before any drag');
  event(track, 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: 50, clientY: 0 });
  event(track, 'pointermove', { pointerId: 1, clientX: 450, clientY: 0 });
  paint();
  assert.ok(state.projection.segments.some(segment => segment.kind === 'unloaded'));
  rail.setNeighbours([
    {
      day: previous,
      people: [previousEnd - 1800],
      clips: [{ start: previousEnd - 3600, duration: 3600, event: true }],
    },
  ]);
  paint();
  const kinds = state.projection.segments.map(segment => segment.kind);
  assert.equal(kinds.includes('unloaded'), false, 'a day that was read is no longer drawn as unknown');
  assert.ok(kinds.includes('coverage') && kinds.includes('event') && kinds.includes('person'));
  assert.deepEqual(seeks, [], 'showing the neighbouring day must not start a recording');
  assert.equal(state.day, day);
  event(track, 'pointerup', { pointerId: 1 });
  assert.ok(seeks[0] >= previousStart && seeks[0] < previousEnd);
  rail.dispose();
});

test('disposed timeline cannot reopen or react to detached controls or queued resize', t => {
  const { frames, observers } = environment(t);
  const { root, range, seeks, dates, rail, show, state, chooseDate, disposed } = railFixture();
  show();
  rail.dispose();
  show();
  observers[0].callback();
  event(range, 'change');
  chooseDate('2026-11-23');
  assert.equal(state.day, '');
  assert.equal(disposed(), true);
  assert.equal(root.hidden, true);
  assert.equal(frames.size, 0);
  assert.deepEqual(seeks, []);
  assert.deepEqual(dates, []);
});

test('invalid day hides an already displayed timeline instead of throwing during cleanup', t => {
  environment(t);
  const { root, rail, show } = railFixture();
  show();
  rail.setDay({ date: 'invalid', clips: [] });
  assert.equal(root.hidden, true);
  rail.dispose();
});

test('event image observer is disconnected permanently on disposal', t => {
  const { intersections } = environment(t);
  const panel = new Element();
  panel.open = true;
  panel.fields.set('ul', new Element());
  panel.fields.set('.archive-event-content', new Element());
  const images = archiveEventImages(panel);
  event(panel, 'toggle');
  assert.equal(intersections.length, 1);
  images.dispose();
  event(panel, 'toggle');
  images.watch();
  assert.equal(intersections.length, 1);
  assert.equal(intersections[0].observing, false);
});

test('presentation disposal disconnects information observer and cannot reopen', t => {
  const { mutations, observers } = environment(t);
  const workspace = new Element(),
    screen = new Element(),
    overlay = new Element(),
    trigger = new Element(),
    transport = new Element();
  for (const [name, node] of [
    ['archive-screen', screen],
    ['archive-overlay', overlay],
    ['archive-timeline-trigger', trigger],
    ['archive-time-preview', new Element()],
  ])
    workspace.fields.set('.' + name, node);
  overlay.fields.set('.recording-controls', transport);
  overlay.append(transport);
  const info = new Element();
  info.fields.set('summary', new Element());
  overlay.fields.set('.camera-archive-information', info);
  for (const name of [
    'archive-navigation-status',
    'archive-player-status',
    'camera-archive-alert',
    'camera-archive-announcement',
  ])
    overlay.fields.set('.' + name, new Element());
  const presentation = archivePresentation(workspace, { initiallyActive: false, externalFullscreen: true });
  presentation.open();
  presentation.revealTimeline();
  assert.equal(presentation.timelineVisible, true);
  presentation.dispose();
  assert.equal(mutations[0].observing, false);
  presentation.open();
  presentation.revealTimeline();
  assert.equal(presentation.timelineVisible, false);
  assert.ok(observers.every(observer => !observer.observing));
});

test('export disposal cancels scheduled gesture cleanup and disables removed controls', t => {
  const { frames } = environment(t);
  const workspace = new Element();
  for (const name of [
    'archive-export',
    'archive-download',
    'archive-download-status',
    'archive-export-confirm',
    'archive-clip-continue',
    'recording-progress input',
    'archive-export-stamp',
    'archive-export-prepare',
    'archive-export-cancel',
    'archive-clip-play',
    'recording-elapsed',
    'recording-total',
  ])
    workspace.fields.set('.' + name, new Element());
  const download = workspace.querySelector('.archive-download');
  download.fields.set('span', new Element());
  const progress = workspace.querySelector('.recording-progress input');
  const played = [];
  const strip = archiveExport(workspace, {
    play: (clip, at) => played.push(at),
    continuePlayback: () => played.push('continue'),
  });
  const clip = { start, duration: 60 };
  strip.select(clip, start, { explicit: true });
  event(progress, 'pointerdown');
  event(progress, 'pointerup');
  assert.equal(frames.size, 1);
  strip.dispose();
  assert.equal(frames.size, 0);
  assert.equal(workspace.querySelector('.archive-export').hidden, true);
  event(workspace.querySelector('.archive-clip-continue'), 'click');
  event(workspace.querySelector('.archive-clip-play'), 'click');
  event(progress, 'change');
  assert.deepEqual(played, []);
});

test('export UI never downloads on a contradictory receipt and downloads once on clean success', async t => {
  environment(t);
  const workspace = new Element();
  for (const name of [
    'archive-export',
    'archive-download',
    'archive-download-status',
    'archive-export-confirm',
    'archive-clip-continue',
    'recording-progress input',
    'archive-export-stamp',
    'archive-export-prepare',
    'archive-export-cancel',
    'archive-clip-play',
    'recording-elapsed',
    'recording-total',
  ])
    workspace.fields.set('.' + name, new Element());
  const download = workspace.querySelector('.archive-download');
  download.fields.set('span', new Element());
  const status = workspace.querySelector('.archive-download-status');
  const oldFetch = globalThis.fetch,
    oldLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  t.after(() => {
    globalThis.fetch = oldFetch;
    if (oldLocation) Object.defineProperty(globalThis, 'location', oldLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'http://localhost/cameras/' } });
  let clicks = 0;
  document.createElement = tag => {
    const node = new Element(tag);
    node.click = () => {
      clicks++;
    };
    return node;
  };
  let body = '{"ready":true}\n{"error":"archiveUnverified"}\n';
  globalThis.fetch = async () => new Response(body);
  const strip = archiveExport(workspace, { reading: () => true });
  t.after(() => strip.dispose());
  strip.select({ start, duration: 60 }, start, { explicit: true, path: '/api/devices/test/archive/' + start });
  const settle = async () => {
    for (let i = 0; i < 100 && download.getAttribute('aria-label') !== 'הורדת קטע'; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(download.getAttribute('aria-label'), 'הורדת קטע');
  };
  event(download, 'click');
  await settle();
  assert.equal(clicks, 0);
  assert.match(status.textContent, /חלק/);
  body = '{"ready":true}\n';
  event(download, 'click');
  await settle();
  assert.equal(clicks, 1);
  assert.match(status.textContent, /אומת/);
});
