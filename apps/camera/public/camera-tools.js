import { cameraErrors as errors, catalogNotice, checked } from './camera-http.js';
import { archiveHours, localParts, localSeconds } from './archive-timeline.js';
import { archiveController } from './archive-controller.js';
import * as runtime from './runtime.js';
import { bindNativeArchive } from './archive-native.js';

const { mount, nativeArchive } = runtime;

/**
 * @typedef {import('./archive-contracts.js').Clip} Clip
 * @typedef {ReturnType<typeof archiveHours<Clip>>[number]} Hour
 */

/**
 * @param {{id: string, owner: string}} camera
 * @param {() => unknown} allowed
 * @param {(state: {busy: boolean, status: string}) => void} update
 */
export function cameraMovement(camera, allowed, update) {
  /** @type {AbortController | undefined} */
  let moving;

  /** @param {string} direction */
  async function move(direction) {
    if (moving || !allowed() || !['up', 'down', 'left', 'right'].includes(direction)) return;
    const request = new AbortController();
    moving = request;
    update({ busy: true, status: 'שולח פקודת תנועה…' });
    let status = '';
    try {
      const query = '?view=' + camera.owner;
      await checked(
        fetch(mount + '/api/devices/' + camera.id + '/step' + query, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'step' },
          body: JSON.stringify({ direction }),
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(13000)]),
        }),
      );
    } catch (error) {
      const { name, message } = /** @type {Error} */ (error);
      if (!request.signal.aborted) status = (name === 'TimeoutError' && errors.timedOut) || message;
    } finally {
      moving = undefined;
      update({ busy: false, status });
    }
  }
  return { move, cancel: () => moving?.abort() };
}

/**
 * @template {import('./archive-controller.js').Target & {
 *   name: string, layoutId: string, owner: string, archivePaused?: boolean, timeline: HTMLElement
 * }} T
 * @param {HTMLDialogElement} dialog
 * @param {(camera: T | undefined) => void} setArchiveCamera
 * @param {(camera: T) => void} releaseArchiveLive
 */
export function createArchive(dialog, setArchiveCamera, releaseArchiveLive) {
  /** @param {string} selector */
  const element = selector => /** @type {HTMLElement} */ (dialog.querySelector(selector));
  /** @param {string} selector */
  const button = selector => /** @type {HTMLButtonElement} */ (dialog.querySelector(selector));
  const cameraName = element('#archive-camera');
  const status = element('.archive-status');
  const date = button('.archive-date');
  const older = button('.archive-older');
  const newer = button('.archive-newer');
  const calendar = element('.archive-calendar');
  const monthGrid = element('.calendar-days');
  const monthOlder = button('.calendar-older');
  const monthNewer = button('.calendar-newer');
  const eventsOnly = element('.archive-events');
  const eventNav = element('.archive-event-nav');
  const eventOlder = button('.archive-event-older');
  const eventNewer = button('.archive-event-newer');
  const timeline = element('.archive-timeline');
  const timePanel = element('.archive-time');
  const hourLabel = element('.archive-hour');
  const listHeading = element('.archive-list-heading');
  const list = element('.archive-list');
  const refresh = button('.archive-refresh');
  const dateLabel = new Intl.DateTimeFormat('he-IL', { dateStyle: 'long', timeZone: 'UTC' });
  const monthLabel = new Intl.DateTimeFormat('he-IL', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const secondsLabel = new Intl.NumberFormat('he-IL', { style: 'unit', unit: 'second', unitDisplay: 'short' });
  /** @type {T | undefined} */
  let camera;
  /** @type {number | undefined} */
  let selected;
  /** @type {Clip[]} */
  let dayClips = [];
  /** @type {string[]} */
  let days = [];
  /** @type {Set<string>} */
  let eventDays = new Set();
  /** @type {string | null | undefined} */
  let currentDay;
  /** @type {Date | undefined} */
  let month;
  /** @type {number | undefined} */
  let activeHour;
  /** @type {Intl.DateTimeFormat | undefined} */
  let time;
  const archive = archiveController(element('.archive-playback'), {
    active: false,
    blocked: () => native.active(),
    claim: group => setArchiveCamera(group ? camera : undefined),
    liveOwner: target => (target.archivePaused ? target.owner : undefined),
    releaseLive: releaseArchiveLive,
    onCatalog(data, at) {
      time = new Intl.DateTimeFormat('en-GB', {
        timeZone: data.timeZone,
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      days = data.days;
      currentDay = data.date;
      eventDays = new Set(data.eventDays ?? []);
      dayClips = data.clips;
      if (!dayClips.some(clip => clip.event)) eventsOnly.setAttribute('aria-pressed', 'false');
      if (at !== undefined) selected = archive.selectedExportClip?.start ?? data.match?.start;
      status.textContent = catalogNotice(data);
      showTimeline(at ?? activeHour);
      setDayControls(false);
    },
  });
  let browseGeneration = 0;
  const native = bindNativeArchive(dialog, {
    endpoint: nativeArchive,
    selection: () => ({ camera: camera?.layoutId, at: Math.floor(archive.instant ?? selected ?? NaN) }),
    beforeOpen(at) {
      browseGeneration++;
      const restore = archive.suspendForNative(at);
      setArchiveCamera(camera);
      if (camera) releaseArchiveLive(camera);
      return restore;
    },
  });

  function closeCalendar() {
    calendar.hidden = true;
    date.setAttribute('aria-expanded', 'false');
  }

  function renderCalendar() {
    if (!month) return;
    const year = month.getUTCFullYear();
    const number = month.getUTCMonth();
    const monthStart = new Date(Date.UTC(year, number, 1));
    const last = new Date(Date.UTC(year, number + 1, 0)).getUTCDate();
    const key = monthStart.toISOString().slice(0, 7);
    element('.calendar-month').textContent = monthLabel.format(monthStart);
    const oldest = days.at(-1);
    const newest = days[0];
    monthOlder.disabled = !oldest || key <= oldest.slice(0, 7);
    monthNewer.disabled = !newest || key >= newest.slice(0, 7);
    const available = new Set(days);
    monthGrid.replaceChildren(
      ...Array.from({ length: last }, (_, i) => {
        const day = key + '-' + String(i + 1).padStart(2, '0');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = String(i + 1);
        button.dataset.date = day;
        button.disabled = !available.has(day);
        button.setAttribute('aria-label', dateLabel.format(new Date(day + 'T12:00:00Z')));
        button.setAttribute('aria-pressed', String(day === currentDay));
        if (eventDays.has(day)) button.dataset.event = '';
        button.addEventListener('click', () => {
          closeCalendar();
          date.focus();
          if (day !== currentDay) void loadDay(day);
        });
        return button;
      }),
    );
    const first = /** @type {HTMLElement} */ (monthGrid.firstElementChild);
    first.dataset.weekday = String(monthStart.getUTCDay());
  }

  /** @param {boolean} busy */
  function setDayControls(busy) {
    const index = days.indexOf(currentDay ?? '');
    const label = /** @type {HTMLElement} */ (date.querySelector('span'));
    label.textContent = currentDay ? dateLabel.format(new Date(currentDay + 'T12:00:00Z')) : 'תאריך';
    date.disabled = busy || index < 0;
    older.disabled = busy || index < 0 || index >= days.length - 1;
    newer.disabled = busy || index < 1;
    refresh.disabled = busy;
  }

  /** @param {number} direction @returns {{clip?: Clip, day?: string} | null} */
  function adjacentEvent(direction) {
    const ordered = direction > 0 ? dayClips : [...dayClips].reverse();
    const sameDay = ordered.find(
      clip => clip.event && (selected === undefined || direction * (clip.start - selected) > 0),
    );
    if (sameDay) return { clip: sameDay };
    const daysNearby = direction > 0 ? [...days].reverse() : days;
    const from = currentDay;
    if (!from) return null;
    const day = daysNearby.find(day => eventDays.has(day) && (direction > 0 ? day > from : day < from));
    return day ? { day } : null;
  }

  function syncEventNavigation() {
    eventOlder.disabled = !adjacentEvent(-1);
    eventNewer.disabled = !adjacentEvent(1);
    eventNav.hidden = eventOlder.disabled && eventNewer.disabled && !dayClips.some(clip => clip.event);
  }

  /** @param {number} direction */
  function selectEvent(direction) {
    const target = adjacentEvent(direction);
    if (!target) return;
    if (target.day) {
      void loadDay(target.day, false, direction);
      return;
    }
    if (!target.clip || !currentDay) return;
    void archive.seek(Math.max(target.clip.start, localSeconds(currentDay, '00:00:00') ?? 0), { clip: target.clip });
  }

  /** @param {Hour} hour @param {Hour['clips']} entries */
  function chooseHour(hour, entries) {
    activeHour = hour.start;
    for (const marker of /** @type {Iterable<HTMLElement>} */ (timeline.children)) {
      marker.setAttribute('aria-pressed', String(Number(marker.dataset.hour) === hour.start));
    }
    hourLabel.textContent = hour.label + '–' + localParts(hour.end).time.slice(0, 5);
    listHeading.hidden = false;
    const buttons = [...entries].reverse().map(({ clip, at: coveredAt }) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.start = String(clip.start);
      button.setAttribute('aria-pressed', String(clip.start === selected));
      const at = document.createElement('time');
      at.dir = 'ltr';
      at.dateTime = new Date(clip.start * 1000).toISOString();
      at.textContent = time?.format(new Date(clip.start * 1000)) ?? '';
      const detail = document.createElement('span');
      detail.textContent = secondsLabel.format(clip.duration) + (clip.event ? ' · אירוע' : '');
      if (clip.event) item.dataset.event = '';
      button.append(at, detail);
      button.addEventListener('click', () => {
        selected = clip.start;
        archive.selectClip(clip, coveredAt);
        syncEventNavigation();
        for (const entry of list.querySelectorAll('button'))
          entry.setAttribute('aria-pressed', String(entry === button));
      });
      item.append(button);
      return item;
    });
    list.replaceChildren(...buttons);
    list.scrollTop = 0;
  }

  /** @param {number | undefined} preferredAt */
  function showTimeline(preferredAt) {
    const hours = currentDay ? archiveHours(currentDay, dayClips) : [];
    const filtered = eventsOnly.getAttribute('aria-pressed') === 'true';
    const available = hours.map(hour => ({
      hour,
      entries: filtered ? hour.clips.filter(entry => entry.clip.event) : hour.clips,
    }));
    timePanel.hidden = !dayClips.length;
    eventsOnly.hidden = !dayClips.some(clip => clip.event);
    timeline.replaceChildren(
      ...available.map(({ hour, entries }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.hour = String(hour.start);
        button.textContent = hour.label;
        button.setAttribute('aria-label', 'הקלטות משעה ' + hour.label);
        button.disabled = !entries.length;
        if (hour.clips.some(entry => entry.clip.event)) button.dataset.event = '';
        button.addEventListener('click', () => chooseHour(hour, entries));
        return button;
      }),
    );
    const selected =
      available.find(
        ({ hour, entries }) =>
          entries.length && preferredAt !== undefined && preferredAt >= hour.start && preferredAt < hour.end,
      ) ?? available.findLast(({ entries }) => entries.length);
    listHeading.hidden = !selected;
    if (selected) chooseHour(selected.hour, selected.entries);
    else list.replaceChildren();
    syncEventNavigation();
  }

  /** @param {string | undefined} [day] */
  async function loadDay(day, refresh = false, eventDirection = 0) {
    if (native.active()) return;
    const generation = ++browseGeneration;
    closeCalendar();
    setDayControls(true);
    const data = await archive.load({ date: day, refresh });
    if (!camera || generation !== browseGeneration) return;
    setDayControls(false);
    if (data && eventDirection) selectEvent(eventDirection);
  }

  function close() {
    if (!camera) return;
    const previous = camera;
    void native.close();
    camera = undefined;
    browseGeneration++;
    archive.setCamera(undefined);
    archive.presentation.close();
    if (dialog.open) dialog.close();
    setArchiveCamera(undefined);
    if (!previous.timeline.hidden) previous.timeline.focus({ preventScroll: true });
  }

  date.addEventListener('click', () => {
    if (!calendar.hidden) return closeCalendar();
    month = new Date(currentDay + 'T12:00:00Z');
    renderCalendar();
    calendar.hidden = false;
    date.setAttribute('aria-expanded', 'true');
    /** @type {HTMLElement | null} */
    const chosen = monthGrid.querySelector('[aria-pressed="true"]');
    chosen?.focus();
  });
  /** @param {number} delta */
  function moveMonth(delta) {
    if (!month) return;
    month.setUTCDate(1);
    month.setUTCMonth(month.getUTCMonth() + delta);
    renderCalendar();
  }
  monthOlder.addEventListener('click', () => moveMonth(-1));
  monthNewer.addEventListener('click', () => moveMonth(1));
  older.addEventListener('click', () => void loadDay(days[days.indexOf(currentDay ?? '') + 1]));
  newer.addEventListener('click', () => void loadDay(days[days.indexOf(currentDay ?? '') - 1]));
  refresh.addEventListener('click', () => void loadDay(currentDay ?? undefined, true));
  eventsOnly.addEventListener('click', () => {
    eventsOnly.setAttribute('aria-pressed', String(eventsOnly.getAttribute('aria-pressed') !== 'true'));
    showTimeline(activeHour);
  });
  eventOlder.addEventListener('click', () => selectEvent(-1));
  eventNewer.addEventListener('click', () => selectEvent(1));
  element('.archive-close').addEventListener('click', close);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (archive.presentation.fullscreen) archive.presentation.exitFullscreen();
    else if (calendar.hidden) close();
    else {
      closeCalendar();
      date.focus();
    }
  });
  window.addEventListener('pagehide', close);

  return {
    get active() {
      return dialog.open;
    },
    /** @param {T} target */
    closeCamera(target) {
      if (camera === target) close();
    },
    /** @param {T} next @param {() => boolean} allowed */
    async open(next, allowed) {
      if (camera || !allowed()) return;
      if (document.fullscreenElement) await document.exitFullscreen();
      if (camera || !allowed()) return;
      camera = next;
      native.enable(next.features?.archiveLocalPilot === true);
      cameraName.textContent = next.name;
      days = [];
      dayClips = [];
      currentDay = undefined;
      eventsOnly.setAttribute('aria-pressed', 'false');
      archive.setCamera(next);
      dialog.showModal();
      // Focus only when opening the dialog, never on initial iframe navigation.
      element('.archive-close').focus({ preventScroll: true });
      archive.presentation.open();
      void loadDay();
    },
  };
}
