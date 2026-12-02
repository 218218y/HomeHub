import { cameraErrors as errors, catalogNotice, checked, recordingConnection, recordingPlayer } from './recording-player.js';
import { adjacentClip, archiveTimeline, coveringClip, localParts, localSeconds } from './archive-timeline.js';
import { archivePresentation } from './archive-presentation.js';
import { mount } from './runtime.js';
import { bindNativeArchive } from './archive-native.js';

export function bindMove(camera) {
  const pad = camera.pad;
  const status = pad.querySelector('.ptz-status');
  const controls = [...pad.querySelectorAll('button')];
  let moving = false;

  async function move(direction) {
    if (moving || pad.hidden || !camera.native || !camera.live) return;
    moving = true;
    pad.setAttribute('aria-busy', 'true');
    status.textContent = 'שולח פקודת תנועה…';
    try {
      const query = '?view=' + camera.owner;
      await checked(fetch(mount + '/api/devices/' + camera.id + '/step' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'step' },
        body: JSON.stringify({ direction }),
        signal: AbortSignal.timeout(13000),
      }));
      status.textContent = '';
    } catch (error) {
      status.textContent = error.name === 'TimeoutError' ? errors.timedOut : error.message;
    } finally {
      pad.removeAttribute('aria-busy');
      moving = false;
    }
  }

  pad.addEventListener('dblclick', event => event.stopPropagation());
  for (const button of controls) button.addEventListener('click', event => {
    if (event.detail <= 1) void move(button.dataset.direction);
  });
  pad.addEventListener('keydown', event => {
    const direction = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[event.key];
    if (!direction) return;
    event.preventDefault();
    if (!event.repeat) void move(direction);
  });
}

export function createArchive(dialog, setArchiveCamera, releaseArchiveLive) {
  const element = selector => dialog.querySelector(selector);
  const cameraName = element('#archive-camera');
  const status = element('.archive-status');
  const date = element('.archive-date');
  const older = element('.archive-older');
  const newer = element('.archive-newer');
  const calendar = element('.archive-calendar');
  const monthGrid = element('.calendar-days');
  const monthOlder = element('.calendar-older');
  const monthNewer = element('.calendar-newer');
  const eventsOnly = element('.archive-events');
  const eventNav = element('.archive-event-nav');
  const eventOlder = element('.archive-event-older');
  const eventNewer = element('.archive-event-newer');
  const timeline = element('.archive-timeline');
  const timePanel = element('.archive-time');
  const hourLabel = element('.archive-hour');
  const listHeading = element('.archive-list-heading');
  const list = element('.archive-list');
  const refresh = element('.archive-refresh');
  const gapNext = element('.archive-gap-next');
  const dateLabel = new Intl.DateTimeFormat('he-IL', { dateStyle: 'long', timeZone: 'UTC' });
  const monthLabel = new Intl.DateTimeFormat('he-IL', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const secondsLabel = new Intl.NumberFormat('he-IL', { style: 'unit', unit: 'second', unitDisplay: 'short' });
  let camera;
  let loading;
  let selected;
  let selection;
  let clipsByHour;
  let dayClips = [];
  let days = [];
  let eventDays = new Set();
  let currentDay;
  let month;
  let activeHour;
  let time;
  let gapDestination;
  const connection = recordingConnection();
  const presentation = archivePresentation(element('.archive-playback'), { initiallyActive: false });

  const rail = archiveTimeline(element('.archive-day-rail'), {
    onSeek: seekDay,
    onPreview(at) {
      presentation.preview(at, value => localParts(value).time);
    },
    onDate(day, hour) { void loadDay(day, false, 0, localSeconds(day, hour)); },
  });

  const player = recordingPlayer({
    screen: element('.archive-screen'), controls: element('.recording-controls'),
    status: element('.archive-player-status'), download: element('.archive-download'), downloadStatus: element('.archive-download-status'),
    onSeek: seekDay,
    onPosition(instant) { rail.position(instant); },
    onEnded(end, gapStart) {
      if (gapStart !== undefined) {
        gapDestination = end;
        gapNext.hidden = false;
        element('.archive-player-status').textContent = 'חסר סוף הקטע שהתקבל. אפשר להמשיך להקלטה הבאה.';
        return false;
      }
      const next = adjacentClip(dayClips, end);
      if (next) {
        void playClip(next, Math.max(0, end - next.start));
        return true;
      }
      else if (currentDay && localParts(end).date !== currentDay) void loadDay(localParts(end).date, false, 0, end);
      else if (showNext(end)) element('.archive-player-status').textContent = 'הקטע הסתיים. יש פער עד ההקלטה הבאה.';
    },
  });

  const native = bindNativeArchive(dialog, {
    selection: () => ({ camera: camera?.layoutId, at: Math.floor(player.instant ?? selected) }),
    beforeOpen() {
      loading?.abort();
      selection = undefined;
      player.reset();
      connection.close();
      releaseArchiveLive(camera);
    },
    resume: at => seekDay(at),
  });

  function resetPlayer() {
    selection = undefined;
    selected = undefined;
    gapNext.hidden = true;
    player.reset();
  }

  function showNext(instant) {
    gapDestination = dayClips.find(clip => clip.start > instant)?.start;
    if (!gapDestination && days.some(day => day > currentDay)) {
      gapDestination = days.findLast(day => day > currentDay);
    }
    gapNext.hidden = !gapDestination;
    return Boolean(gapDestination);
  }

  function seekDay(instant) {
    if (native.active()) return;
    if (player.seekBuffered(instant)) {
      selection = undefined;
      return;
    }
    rail.position(instant);
    const clip = coveringClip(dayClips, instant);
    if (clip) {
      if (clipsByHour.has(hourOf(clip)) && activeHour !== hourOf(clip)) chooseHour(hourOf(clip));
      playClip(clip, instant - clip.start);
    } else {
      resetPlayer();
      element('.archive-player-status').textContent = 'אין הקלטה בשעה שנבחרה.';
      showNext(instant);
    }
  }

  function reopenArchive(active) {
    releaseArchiveLive(active);
    return connection.open(active.id, active.features.group, true);
  }

  async function playClip(clip, offset = 0) {
    if (native.active()) return;
    const active = camera;
    const operation = selection = {};
    selected = clip.start;
    gapNext.hidden = true;
    rail.position(clip.start + offset);
    syncEventNavigation();
    for (const entry of list.querySelectorAll('button')) {
      entry.setAttribute('aria-pressed', String(Number(entry.dataset.start) === selected));
    }
    try {
      const query = new URLSearchParams({ continuous: '1' });
      if (active.archivePaused) query.set('view', active.owner);
      else if (active.features.direct) query.set('view', await connection.open(active.id, active.features.group));
      if (selection !== operation) return;
      const path = mount + '/api/devices/' + active.id + '/archive/' + clip.start;
      void player.play(clip, path + '?' + query, offset, active.features.direct ? () => reopenArchive(active) : undefined);
    } catch (error) {
      if (selection === operation) element('.archive-player-status').textContent = error.message;
    }
  }

  function labelHour(hour) {
    return String(hour).padStart(2, '0') + ':00';
  }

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
    monthOlder.disabled = !days.length || key <= days.at(-1).slice(0, 7);
    monthNewer.disabled = !days.length || key >= days[0].slice(0, 7);
    const available = new Set(days);
    monthGrid.replaceChildren(...Array.from({ length: last }, (_, i) => {
      const day = key + '-' + String(i + 1).padStart(2, '0');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = i + 1;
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
    }));
    monthGrid.firstElementChild.dataset.weekday = monthStart.getUTCDay();
  }

  function setDayControls(busy) {
    const index = days.indexOf(currentDay);
    date.querySelector('span').textContent = currentDay ? dateLabel.format(new Date(currentDay + 'T12:00:00Z')) : 'תאריך';
    date.disabled = busy || index < 0;
    older.disabled = busy || index < 0 || index >= days.length - 1;
    newer.disabled = busy || index < 1;
    refresh.disabled = busy;
  }

  function adjacentEvent(direction) {
    const ordered = direction > 0 ? dayClips : [...dayClips].reverse();
    const sameDay = ordered.find(clip => clip.event && (selected === undefined || direction * (clip.start - selected) > 0));
    if (sameDay) return { clip: sameDay };
    const daysNearby = direction > 0 ? [...days].reverse() : days;
    const day = daysNearby.find(day => eventDays.has(day) && (direction > 0 ? day > currentDay : day < currentDay));
    return day ? { day } : null;
  }

  function syncEventNavigation() {
    eventOlder.disabled = !adjacentEvent(-1);
    eventNewer.disabled = !adjacentEvent(1);
    eventNav.hidden = eventOlder.disabled && eventNewer.disabled && !dayClips.some(clip => clip.event);
  }

  function hourOf(clip) {
    const inDay = Math.max(clip.start, localSeconds(currentDay, '00:00:00'));
    return Number(time.formatToParts(new Date(inDay * 1000)).find(p => p.type === 'hour').value);
  }

  function selectEvent(direction) {
    const target = adjacentEvent(direction);
    if (!target) return;
    if (target.day) {
      void loadDay(target.day, false, direction);
      return;
    }
    chooseHour(hourOf(target.clip));
    void playClip(target.clip);
  }

  function chooseHour(hour) {
    activeHour = hour;
    for (const marker of timeline.children) {
      marker.setAttribute('aria-pressed', String(Number(marker.dataset.hour) === hour));
    }
    hourLabel.textContent = labelHour(hour) + '–' + labelHour(hour + 1);
    listHeading.hidden = false;
    const entries = [...clipsByHour.get(hour)].reverse().map(clip => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.start = clip.start;
      button.setAttribute('aria-pressed', String(clip.start === selected));
      const at = document.createElement('time');
      at.dir = 'ltr';
      at.dateTime = new Date(clip.start * 1000).toISOString();
      at.textContent = time.format(new Date(clip.start * 1000));
      const detail = document.createElement('span');
      detail.textContent = secondsLabel.format(clip.duration) + (clip.event ? ' · אירוע' : '');
      if (clip.event) item.dataset.event = '';
      button.append(at, detail);
      button.addEventListener('click', () => void playClip(clip));
      item.append(button);
      return item;
    });
    list.replaceChildren(...entries);
    list.scrollTop = 0;
  }

  function showTimeline(preferredHour) {
    clipsByHour = new Map();
    const detected = new Set();
    const filtered = eventsOnly.getAttribute('aria-pressed') === 'true';
    for (const clip of dayClips) {
      const hour = hourOf(clip);
      if (clip.event) detected.add(hour);
      if (filtered && !clip.event) continue;
      if (!clipsByHour.has(hour)) clipsByHour.set(hour, []);
      clipsByHour.get(hour).push(clip);
    }
    timePanel.hidden = !dayClips.length;
    eventsOnly.hidden = !detected.size;
    const markers = Array.from({ length: 24 }, (_, hour) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.hour = hour;
      button.title = labelHour(hour);
      button.textContent = labelHour(hour);
      button.setAttribute('aria-label', 'הקלטות משעה ' + labelHour(hour));
      button.disabled = !clipsByHour.has(hour);
      if (detected.has(hour)) button.dataset.event = '';
      button.addEventListener('click', () => chooseHour(hour));
      return button;
    });
    timeline.replaceChildren(...markers);
    listHeading.hidden = !clipsByHour.size;
    if (!clipsByHour.size) list.replaceChildren();
    else chooseHour(clipsByHour.has(preferredHour) ? preferredHour : Math.max(...clipsByHour.keys()));
    syncEventNavigation();
  }

  async function loadDay(day, recheck = false, eventDirection = 0, destination) {
    if (native.active()) return;
    loading?.abort();
    resetPlayer();
    rail.hide();
    const request = loading = new AbortController();
    closeCalendar();
    setDayControls(true);
    timePanel.hidden = listHeading.hidden = eventNav.hidden = true;
    list.replaceChildren();
    status.textContent = 'טוען הקלטות מכרטיס הזיכרון…';
    try {
      const query = new URLSearchParams();
      if (day) query.set('date', day);
      if (recheck) query.set('refresh', '1');
      const active = camera;
      if (active.archivePaused) query.set('view', active.owner);
      else if (active.features.direct) query.set('view', await connection.open(active.id, active.features.group));
      request.signal.throwIfAborted();
      const lookup = () => checked(fetch(mount + '/api/devices/' + active.id + '/archive?' + query, { signal: request.signal }));
      let response;
      try {
        response = await lookup();
      } catch (error) {
        if (error.code !== 'sessionExpired' || !active.features.direct || request.signal.aborted) throw error;
        query.set('view', await reopenArchive(active));
        response = await lookup();
      }
      const data = await response.json();
      if (request !== loading || !camera) return;
      time = new Intl.DateTimeFormat('en-GB', { timeZone: data.timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      days = data.days;
      currentDay = days.includes(data.date) ? data.date : days[0];
      if (currentDay && currentDay !== data.date) return void loadDay(currentDay);
      eventDays = new Set(data.eventDays ?? []);
      dayClips = data.clips;
      if (!dayClips.some(clip => clip.event)) eventsOnly.setAttribute('aria-pressed', 'false');
      status.textContent = catalogNotice(data) || (data.clips.length ? '' : 'אין הקלטות זמינות בכרטיס.');
      showTimeline();
      if (destination === 'first') {
        destination = dayClips.length ? Math.max(localSeconds(currentDay, '00:00:00'), dayClips[0].start) : undefined;
      }
      rail.setDay({ ...data, date: currentDay }, destination);
      if (eventDirection) selectEvent(eventDirection);
      else if (destination !== undefined && localParts(destination).date === currentDay) seekDay(destination);
    } catch (error) {
      if (request === loading) status.textContent = error.message;
    } finally {
      if (request === loading) {
        setDayControls(false);
      }
    }
  }

  function close() {
    if (!camera) return;
    const previous = camera;
    native.close();
    camera = undefined;
    loading?.abort();
    loading = undefined;
    rail.hide();
    presentation.close();
    resetPlayer();
    connection.close();
    if (dialog.open) dialog.close();
    setArchiveCamera(undefined);
    previous.buttons.archive.focus({ preventScroll: true });
  }

  date.addEventListener('click', () => {
    if (!calendar.hidden) return closeCalendar();
    month = new Date(currentDay + 'T12:00:00Z');
    renderCalendar();
    calendar.hidden = false;
    date.setAttribute('aria-expanded', 'true');
    monthGrid.querySelector('[aria-pressed="true"]')?.focus();
  });
  function moveMonth(delta) {
    month.setUTCDate(1);
    month.setUTCMonth(month.getUTCMonth() + delta);
    renderCalendar();
  }
  monthOlder.addEventListener('click', () => moveMonth(-1));
  monthNewer.addEventListener('click', () => moveMonth(1));
  older.addEventListener('click', () => void loadDay(days[days.indexOf(currentDay) + 1]));
  newer.addEventListener('click', () => void loadDay(days[days.indexOf(currentDay) - 1]));
  refresh.addEventListener('click', () => void loadDay(currentDay, true));
  eventsOnly.addEventListener('click', () => {
    eventsOnly.setAttribute('aria-pressed', String(eventsOnly.getAttribute('aria-pressed') !== 'true'));
    showTimeline(activeHour);
  });
  eventOlder.addEventListener('click', () => selectEvent(-1));
  eventNewer.addEventListener('click', () => selectEvent(1));
  gapNext.addEventListener('click', () => {
    if (typeof gapDestination === 'number') seekDay(gapDestination);
    else if (gapDestination) void loadDay(gapDestination, false, 0, 'first');
  });
  element('.archive-close').addEventListener('click', close);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (presentation.fullscreen) presentation.exitFullscreen();
    else if (calendar.hidden) close();
    else { closeCalendar(); date.focus(); }
  });
  window.addEventListener('pagehide', close);

  return {
    get active() { return dialog.open; },
    async open(next) {
      if (camera) return;
      if (document.fullscreenElement) await document.exitFullscreen();
      camera = next;
      native.enable(next.features.archiveLocalPilot === true);
      cameraName.textContent = next.name;
      days = [];
      dayClips = [];
      currentDay = undefined;
      eventsOnly.setAttribute('aria-pressed', 'false');
      setArchiveCamera(next);
      dialog.showModal();
      presentation.open();
      void loadDay();
    },
  };
}
