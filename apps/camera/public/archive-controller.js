import { mountArchiveTimeline } from './camera-shell.js';
import { catalogNotice, checked } from './camera-http.js';
import { decodeArchiveCatalog, decodeArchiveEvents, readArchiveJson } from './archive-contracts.js';
import { recordingConnection } from './archive-media-lifecycle.js';
import { recordingPlayer } from './recording-player.js';
import {
  archiveTimeline,
  coveringClip,
  dayBounds,
  localInstants,
  localParts,
  personPlaybackStart,
  coveredPersonTimes,
  findPersonAcrossDays,
} from './archive-timeline.js';
import { neighbourDays } from './archive-neighbours.js';
import { archivePresentation } from './archive-presentation.js';
import { archiveEventImages } from './archive-event-images.js';
import { archiveExport } from './archive-export.js';
import { mount } from './runtime.js';
import { savedCameraAudio } from './layout-preference.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
 * @typedef {{
 *   events: import('./archive-contracts.js').CameraEvent[], partial: boolean,
 *   scope?: 'device' | 'lens', checkedAt?: number
 * }} DayEvents
 * @typedef {{id: string, features?: import('./camera-inventory.js').Features | undefined}} Target
 * @typedef {{
 *   clip?: Clip | undefined, person?: number | undefined, continuing?: boolean, force?: boolean, refresh?: boolean,
 *   restoring?: boolean, resume?: boolean, preservePrecision?: boolean, retryingRead?: boolean
 * }} SeekOptions
 */

/** @param {number | undefined} at @returns {at is number} */
const validTime = at => at !== undefined && Number.isFinite(at) && at >= 1 && at <= 0xffffffff;
/** @param {Clip | undefined} left @param {Clip | undefined} right */
const sameClip = (left, right) => left?.start === right?.start && left?.duration === right?.duration;

/**
 * @template {Target} T
 * @param {HTMLElement} workspace
 * @param {{
 *   active?: boolean, externalFullscreen?: boolean, zoomMode?: () => 'page' | 'focus' | 'fullscreen' | undefined,
 *   claim?: (group: string | undefined) => void, blocked?: () => boolean,
 *   liveOwner?: (target: T) => string | undefined, releaseLive?: (target: T) => void,
 *   beforeRead?: (signal: AbortSignal, purpose?: 'catalog') => unknown,
 *   onCatalog?: (catalog: Catalog, at?: number) => void, onRequest?: (at: number) => void,
 *   onPosition?: (at: number) => void, onFrame?: () => void, onReady?: () => void, onUnavailable?: () => void,
 *   onReadOutcome?: (outcome: 'catalog' | 'catalog-error' | 'gap' | 'ended' | 'error') => void,
 *   onNavigate?: (at: number, options: {person?: number | undefined}) => boolean,
 *   onTogglePlayback?: () => void, emptyMessage?: string
 * }} [options]
 */
export function archiveController(
  workspace,
  {
    active = true,
    externalFullscreen,
    zoomMode,
    claim,
    liveOwner,
    releaseLive,
    beforeRead,
    blocked = () => false,
    onCatalog = () => {},
    onRequest = () => {},
    onPosition = () => {},
    onFrame = () => {},
    onReady,
    onUnavailable = () => {},
    onReadOutcome,
    onNavigate,
    onTogglePlayback,
    emptyMessage = 'אין הקלטה בשעה שנבחרה.',
  } = {},
) {
  /** @param {string} selector */
  const element = selector => /** @type {HTMLElement} */ (workspace.querySelector(selector));
  /** @param {string} selector @returns {HTMLElement | null} */
  const optional = selector => workspace.querySelector(selector);
  const status = element('.archive-navigation-status');
  const captureNote = optional('.archive-capture-local-only');
  if (captureNote && mount) captureNote.hidden = false;
  const gap = element('.archive-gap-next');
  const eventPanel = /** @type {HTMLDetailsElement | null} */ (optional('.archive-person-events'));
  const eventSummary = eventPanel?.querySelector('summary');
  const eventList = eventPanel?.querySelector('ul');
  /** @type {HTMLElement | null | undefined} */
  const eventNotice = eventPanel?.querySelector('.archive-events-notice');
  const screen = element('.archive-screen');
  /** @type {(AbortController & {day: string, result?: Promise<DayEvents>}) | undefined} */
  let eventRequest;
  /** @type {DayEvents | undefined} */
  let eventResult;
  /** @type {string | null | undefined} */
  let eventDay;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let eventTimer;
  let eventRetryAt = 0;
  /** @type {string | undefined} */
  let eventError;
  /** @type {Map<string, {result: DayEvents, expires: number, until: number, dayEnd: number}>} */
  const eventCache = new Map();
  /** @type {AbortController | undefined} */
  let personSearch;
  /** @type {string | undefined} */
  let eventScope;
  /** @type {string[]} */
  let nearbyDays = [];
  const lifetime = new AbortController();
  const eventImages = archiveEventImages(eventPanel);
  let timelineVisible = active && !externalFullscreen;
  // The presentation may report full screen before the player exists.
  /** @type {ReturnType<typeof recordingPlayer> | undefined} */
  let createdPlayer;
  const neighbours = neighbourDays({
    async readClips(date, signal) {
      if (!camera || blocked()) return;
      const result = await lookupCache(camera, new URLSearchParams({ date }), signal);
      if (
        result.catalogStatus !== 'miss' &&
        result.date === date &&
        (!eventScope || !result.catalogScope || result.catalogScope === eventScope)
      )
        return result.clips;
    },
    async readPeople(date, clips, signal) {
      if (!camera) return [];
      return coveredPersonTimes(date, clips, (await fetchDayEvents(camera, date, signal)).events);
    },
    // The selected day and an explicit search come first.
    mayReadPeople: () =>
      Boolean(
        eventPanel &&
        camera?.features?.eventMetadata &&
        timelineVisible &&
        !document.hidden &&
        !eventRequest &&
        !personSearch,
      ),
    show: days => rail.setNeighbours(days),
  });

  const presentation = archivePresentation(workspace, {
    onFullscreenChange: full => createdPlayer?.setZoomMode(zoomMode?.() ?? (full ? 'fullscreen' : 'page')),
    initiallyActive: active,
    externalFullscreen,
    onTimelineVisibility: visible => {
      timelineVisible = visible;
      if (visible) {
        scheduleEvents();
        neighbours.want(nearbyDays);
      } else clearTimeout(eventTimer);
    },
  });
  const connection = recordingConnection(mount);
  /** @type {T | undefined} */
  let camera;
  /** @type {AbortController | undefined} */
  let operation;
  /** @type {AbortController | undefined} */
  let catalogRequest;
  /** @type {AbortController | undefined} */
  let mediaLease;
  /** @type {(AbortController & {date: string, retryAt?: number}) | undefined} */
  let rollover;
  /** @type {Catalog | undefined} */
  let data;
  /** @type {number | undefined} */
  let requestedAt;
  /** @type {number | undefined} */
  let presentedAt;
  let mode = 'continuous';
  /** @type {Clip | undefined} */
  let boundedClip;
  /** @type {number | undefined} */
  let nextAt;
  /** @type {number | undefined} */
  let lastBoundary;
  /** @type {string | undefined} */
  let lastCacheNotice;
  let playbackRevision = 0,
    selectionRevision = 0;
  let retriedRead = false;

  /** @param {number} at @param {{resume?: boolean, person?: number | undefined}} [options] */
  function navigateTo(at, { resume = false, person } = {}) {
    rail.anchorPerson(person);
    return onNavigate?.(at, { person }) === true ? undefined : seek(at, { resume, person });
  }

  /** @param {number} at */
  function navigateToPerson(at) {
    const start = personPlaybackStart(data?.clips ?? [], at);
    if (start !== undefined)
      return navigateTo(Math.max(dayBounds(localParts(at).date)[0], start), { resume: true, person: at });
  }
  const rail = archiveTimeline(element('.archive-day-rail'), {
    createView: mountArchiveTimeline,
    controlsRoot: externalFullscreen ? element('.camera-archive-actions') : element('.archive-day-rail'),
    onSeek: at => void navigateTo(at),
    onPerson: navigateToPerson,
    onPersonSearch: searchPerson,
    onDays(days) {
      nearbyDays = days;
      if (timelineVisible && !document.hidden) neighbours.want(days);
    },
    onPreview: at =>
      presentation.preview(at, value => {
        const parts = localParts(value);
        return parts.date === data?.date
          ? parts.time
          : parts.date.slice(8) + '/' + parts.date.slice(5, 7) + ' · ' + parts.time;
      }),
    async onDate(day, position) {
      const { date, time } = localParts(position);
      const occurrence = localInstants(date, time).indexOf(position);
      const choices = localInstants(day, time);
      const chosen = choices[occurrence] ?? choices[0];
      if (chosen !== undefined) {
        void navigateTo(chosen);
        return;
      }
      const loaded = await (beforeRead && screen.hidden ? readCached({ date: day }) : load({ date: day }));
      if (!lifetime.signal.aborted && loaded?.date === day)
        setNotice('השעה שנבחרה אינה קיימת בתאריך הזה. בחרו שעה בציר.', true);
    },
  });

  /** @type {ReturnType<typeof recordingPlayer>} */
  const player = recordingPlayer({
    screen,
    controls: element('.recording-controls'),
    status: element('.archive-player-status'),
    iconBase: mount,
    onSeek: at => void seek(at, { clip: boundedClip, force: true, preservePrecision: true }),
    onFrame,
    onReady,
    onTogglePlayback,
    signal: lifetime.signal,
    onReadStalled(at) {
      if (retriedRead || !validTime(at) || blocked()) return false;
      retriedRead = true;
      // Reopen the physical reader once, at the exact requested or last
      // presented time. A cancelled seek cannot restart another selection.
      releaseReader();
      void seek(at, { clip: boundedClip, force: true, restoring: true, retryingRead: true });
      return true;
    },
    onFailure(message) {
      onUnavailable();
      if (onReadOutcome) setNotice(message, true);
      finishPlayback('error');
    },
    onStopped() {
      onUnavailable();
      finishPlayback('ended');
    },
    onPosition(at) {
      presentedAt = at;
      updateRail(at);
      if (exportStrip) {
        const current = boundedClip ?? coveringClip(data?.clips ?? [], at);
        if (current && !sameClip(current, exportStrip.clip)) selectClip(current, at);
        exportStrip.position(at, boundedClip);
      }
      onPosition(at);
    },
    onEnded({ verifiedEnd, gapStart, nextCandidate, unverified, verifiedTail }) {
      if (mode !== 'continuous') return false;
      if (gapStart !== undefined || unverified) {
        offer(nextCandidate, Math.max(requestedAt ?? 0, gapStart ?? 0));
        setNotice(
          verifiedTail
            ? 'המצלמה סיפקה וידאו עד סוף הקטע, עם התחלה מאוחרת. אפשר להמשיך להקלטה הבאה.'
            : unverified
              ? 'כיסוי ההקלטה לא אומת. אפשר לנסות שוב או לבחור נקודת זמן אחרת.'
              : 'התקבל קטע חלקי. אפשר להמשיך להקלטה הבאה.',
          true,
        );
        return false;
      }
      if (!validTime(verifiedEnd) || verifiedEnd <= (requestedAt ?? 0) || verifiedEnd <= (lastBoundary ?? 0))
        return false;
      lastBoundary = verifiedEnd;
      void seek(verifiedEnd, { continuing: true, force: true });
      return true;
    },
  });

  createdPlayer = player;
  player.setZoomMode(zoomMode?.() ?? (presentation.fullscreen ? 'fullscreen' : 'page'));

  /** @type {ReturnType<typeof archiveExport> | null} */
  const exportStrip =
    optional('.archive-export') &&
    archiveExport(workspace, {
      play: (clip, at) => void seek(at, { clip }),
      continuePlayback() {
        const at = player.instant ?? requestedAt;
        if (at !== undefined) void seek(at);
      },
      reading: () => player.reading,
      onSettled() {
        if (!player.reading) releaseOwnership();
      },
      suspend() {
        const at = player.presentedInstant ?? presentedAt ?? requestedAt;
        const snapshot = { playbackRevision, at, clip: boundedClip, intent: player.intent };
        player.prepareSeek();
        return () => {
          if (playbackRevision !== snapshot.playbackRevision || !validTime(snapshot.at)) return;
          player.intent = snapshot.intent;
          void seek(snapshot.at, { clip: snapshot.clip, force: true, restoring: true });
        };
      },
    });

  /** @param {T} target */
  function pathFor(target) {
    return mount + '/api/devices/' + target.id + '/archive';
  }

  /** @param {T} target @returns {string | undefined | Promise<string | undefined>} */
  function ownerFor(target, replace = false) {
    if (replace) releaseLive?.(target);
    return (
      (!replace && liveOwner?.(target)) || (target.features?.direct ? connection.open(target.id, replace) : undefined)
    );
  }

  /** @param {T} target @param {URLSearchParams} params @param {AbortSignal} signal */
  async function lookupCache(target, params, signal) {
    params.set('cacheOnly', '1');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const response = await checked(fetch(pathFor(target) + '?' + params, { signal: deadline }));
    const date = params.get('date');
    return readArchiveJson(response, deadline, value => decodeArchiveCatalog(value, date === null ? {} : { date }));
  }

  /** @param {T} target @param {URLSearchParams} params @param {AbortSignal} signal */
  async function lookup(target, params, signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const date = params.get('date');
    const at = params.get('at');
    const query = { ...(date !== null && { date }), ...(at !== null && { at: Number(at) }) };
    /** @param {boolean} replace */
    const run = async replace => {
      deadline.throwIfAborted();
      claim?.(target.features?.group);
      const owner = await ownerFor(target, replace);
      deadline.throwIfAborted();
      if (owner) params.set('view', owner);
      const response = await checked(fetch(pathFor(target) + '?' + params, { signal: deadline }));
      const result = await readArchiveJson(response, deadline, value => decodeArchiveCatalog(value, query));
      deadline.throwIfAborted();
      return { result, owner };
    };
    try {
      return await run(false);
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'sessionExpired' || !target.features?.direct) throw error;
      return run(true);
    }
  }

  /** @param {Catalog} result @param {number | undefined} at */
  function showCatalog(result, at, preservePosition = false) {
    if (result.catalogScope && eventScope && result.catalogScope !== eventScope) {
      cancelPersonSearch();
      eventRequest?.abort();
      eventCache.clear();
      neighbours.clear();
      eventDay = eventRequest = eventResult = eventError = undefined;
      eventRetryAt = 0;
    } else if (data?.date && data.date !== result.date && data.catalogStatus !== 'miss') {
      neighbours.keep(
        data.date,
        data.clips,
        eventResult && eventDay === data.date
          ? coveredPersonTimes(data.date, data.clips, eventResult.events)
          : undefined,
      );
    }
    if (result.catalogScope) eventScope = result.catalogScope;
    data = result;
    if (externalFullscreen && result.catalogStatus === 'miss') rail.hide();
    else rail.setDay(result, at, { preservePosition });
    if (eventPanel && !eventPanel.hidden) {
      if (externalFullscreen && result.catalogStatus === 'miss') {
        cancelPersonSearch();
        eventRequest?.abort();
        clearTimeout(eventTimer);
        eventDay = eventRequest = eventResult = eventError = undefined;
        eventRetryAt = 0;
        eventPanel.open = false;
        renderCameraEvents();
      } else if (eventDay !== result.date) {
        cancelPersonSearch();
        eventRequest?.abort();
        eventDay = result.date;
        eventRequest = eventError = undefined;
        const cached = eventDay ? cachedEvents(eventDay) : undefined;
        eventResult = cached?.result;
        eventRetryAt = cached?.expires ?? 0;
        renderCameraEvents();
      } else if (eventResult) renderCameraEvents();
      scheduleEvents();
    }
    onCatalog(result, at);
  }

  function renderCameraEvents() {
    const content = eventPanel?.querySelector('.archive-event-content');
    if (!eventList || !eventNotice || !eventSummary || !content) return;
    eventImages.stop();
    const scroll = content.scrollTop;
    eventList.replaceChildren();
    if (!eventResult || !eventDay) {
      rail.setPersonEvents([]);
      eventNotice.textContent = eventError ?? 'סימוני Xiaomi נטענים כשהציר פתוח.';
      eventSummary.title = eventNotice.textContent;
      return;
    }
    const entries = eventResult.events.map(event => {
      const at = Math.floor(event.atMs / 1000);
      return { at, kind: event.kind, imageRef: event.imageRef, available: !!coveringClip(data?.clips ?? [], at) };
    });
    rail.setPersonEvents(coveredPersonTimes(eventDay, data?.clips ?? [], eventResult.events), {
      ready: !eventResult.partial,
    });
    const source = entries.length ? 'סיווג מענן Xiaomi' : 'ענן Xiaomi לא החזיר סימוני אירועים.';
    eventNotice.textContent = [
      source,
      eventResult.scope === 'device' && 'לכל המצלמה',
      eventResult.partial && 'מידע חלקי',
      eventError && 'העדכון נכשל · מוצגים סימונים מהבדיקה הקודמת',
    ]
      .filter(Boolean)
      .join(' · ');
    eventSummary.title = eventNotice.textContent;
    for (const { at, kind, imageRef, available } of entries.toReversed()) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button';
      button.dataset.kind = kind;
      button.disabled = !available;
      const time = document.createElement('time');
      time.dir = 'ltr';
      time.textContent = localParts(at).time;
      const label = document.createElement('span');
      label.className = 'archive-event-label';
      label.append(time, { person: 'אדם', motion: 'תנועה', unknown: 'סוג לא ידוע' }[kind]);
      if (!available) label.append(' · אין כיסוי בכרטיס');
      button.append(label);
      if (camera && /^[a-f0-9]{64}$/.test(imageRef ?? '')) {
        const thumbnail = document.createElement('span');
        thumbnail.className = 'archive-event-thumbnail';
        const image = document.createElement('img');
        image.alt = '';
        image.decoding = 'async';
        image.dataset.url = mount + '/api/devices/' + camera.id + '/event-image?ref=' + imageRef;
        const fallback = document.createElement('span');
        fallback.textContent = 'תמונה לא זמינה';
        fallback.className = 'archive-event-image-fallback';
        thumbnail.append(image, fallback);
        button.append(thumbnail);
      }
      button.addEventListener(
        'click',
        () => void (kind === 'person' ? navigateToPerson(at) : navigateTo(at, { resume: true })),
      );
      row.append(button);
      eventList.append(row);
    }
    content.scrollTop = scroll;
    eventImages.watch();
  }

  function scheduleEvents() {
    clearTimeout(eventTimer);
    if (!lifetime.signal.aborted && timelineVisible && !document.hidden) neighbours.resume();
    if (
      lifetime.signal.aborted ||
      !eventDay ||
      !camera?.features?.eventMetadata ||
      eventRequest ||
      personSearch ||
      !timelineVisible ||
      document.hidden
    )
      return;
    eventTimer = setTimeout(loadCameraEvents, Math.max(0, eventRetryAt - Date.now()));
  }

  /** @param {string} day */
  function cachedEvents(day) {
    const entry = eventCache.get(day);
    const now = Date.now();
    // A cached "today" result must not stand in for the completed day after midnight.
    return entry && entry.expires > now && (now < entry.dayEnd || entry.until === entry.dayEnd) ? entry : undefined;
  }

  /** @param {T} target @param {string} day @param {AbortSignal} signal @returns {Promise<DayEvents>} */
  async function fetchDayEvents(target, day, signal) {
    const cached = cachedEvents(day);
    if (cached) return cached.result;
    const [first, last] = dayBounds(day);
    const begin = first * 1000;
    const end = last * 1000;
    const until = Math.min(end, Math.floor(Date.now() / 30000) * 30000);
    if (until <= begin) return { events: [], partial: false };
    const query = new URLSearchParams({ begin: String(begin), end: String(until) });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15500)]);
    const response = await checked(
      fetch(mount + '/api/devices/' + target.id + '/events?' + query, { signal: deadline }),
    );
    const result = await readArchiveJson(response, deadline, value => decodeArchiveEvents(value, begin, until));
    deadline.throwIfAborted();
    const expires = Date.now() + (result.partial ? 45000 : end > Date.now() ? 120000 : 600000);
    eventCache.delete(day);
    eventCache.set(day, { result, expires, until, dayEnd: end });
    const [oldest] = eventCache.keys();
    if (eventCache.size > 64 && oldest !== undefined) eventCache.delete(oldest);
    return result;
  }

  async function loadCameraEvents() {
    const day = eventDay;
    const target = camera;
    if (!day || !target) return;
    /** @type {NonNullable<typeof eventRequest>} */
    const request = Object.assign(new AbortController(), { day });
    eventRequest = request;
    if (!eventResult && eventNotice) eventNotice.textContent = 'בודק סימוני אירועים…';
    try {
      const result = await (request.result = fetchDayEvents(target, day, request.signal));
      if (eventRequest !== request) return;
      eventResult = result;
      eventError = undefined;
      eventRetryAt = cachedEvents(day)?.expires ?? Date.now() + 120000;
      renderCameraEvents();
    } catch (error) {
      if (eventRequest !== request) return;
      const { code, message } = /** @type {Error & {code?: string}} */ (error);
      eventError = code ? message : 'טעינת הסימונים מ־Xiaomi לא הצליחה.';
      eventRetryAt = Date.now() + 45000;
      renderCameraEvents();
    } finally {
      if (eventRequest === request) {
        eventRequest = undefined;
        scheduleEvents();
      }
    }
  }

  function cancelPersonSearch() {
    if (!personSearch) return;
    personSearch.abort();
    personSearch = undefined;
    rail.setPersonNavigation({ busy: false });
    scheduleEvents();
  }

  /**
   * @param {number} direction
   * @param {number} reference
   * @param {number | undefined} anchor
   * @param {string | undefined} day
   */
  async function searchPerson(direction, reference, anchor, day) {
    if (personSearch || !camera?.features?.eventMetadata || !data?.date || !day || blocked()) return;
    const target = camera,
      initial = data;
    const request = (personSearch = new AbortController());
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45000)]);
    // Share the day cache with timeline refreshes. Only one lookup at a time
    // per controller, and no direct camera/SD session until a target is found.
    clearTimeout(eventTimer);
    if (eventRequest && eventRequest.day !== day) {
      eventRequest.abort();
      eventRequest = undefined;
    }
    rail.setPersonNavigation({ busy: true });
    setNotice('מחפש זיהויי אדם בימים הסמוכים…');
    let found;
    try {
      found = await findPersonAcrossDays({
        day,
        days: initial.days,
        direction,
        reference,
        anchor,
        signal,
        async readDay(date) {
          const catalog =
            date === initial.date ? initial : await lookupCache(target, new URLSearchParams({ date }), signal);
          if (catalog.date !== date || catalog.catalogStatus === 'miss')
            throw new Error('קטלוג ההקלטות אינו זמין ליום ' + date + '. רעננו את הקטלוג ונסו שוב.');
          if (eventScope && catalog.catalogScope && catalog.catalogScope !== eventScope)
            throw new Error('קטלוג ההקלטות השתנה. רעננו את הקטלוג ונסו שוב.');
          if (!catalog.clips.length) return { clips: [], events: [], partial: false };
          const pending = eventRequest?.day === date ? eventRequest.result : undefined;
          const result = await (pending ?? fetchDayEvents(target, date, signal));
          signal.throwIfAborted();
          if (eventDay === date) {
            eventResult = result;
            eventError = undefined;
            eventRetryAt = cachedEvents(date)?.expires ?? Date.now() + 120000;
            renderCameraEvents();
          }
          return { clips: catalog.clips, events: result.events, partial: result.partial };
        },
      });
      if (personSearch !== request || blocked()) return;
      if (found.incomplete)
        setNotice(
          'מידע זיהויי האדם חלקי ביום ' + found.incomplete + '. לא ניתן לוודא את האירוע הבא בסדר. נסו שוב.',
          true,
        );
      else if (found.at === undefined) setNotice('לא נמצא זיהוי אדם נוסף בכיוון המבוקש בימי ההקלטות הידועים.', true);
    } catch (error) {
      if (personSearch !== request) return;
      const { name, message } = /** @type {Error} */ (error);
      setNotice(
        name === 'TimeoutError' ? 'החיפוש ארך זמן רב. לחצו שוב להמשך החיפוש באמצעות המידע שכבר נטען.' : message,
        true,
      );
    } finally {
      if (personSearch === request) {
        personSearch = undefined;
        rail.setPersonNavigation({ busy: false });
        scheduleEvents();
      }
    }
    if (!request.signal.aborted && !signal.aborted && camera === target && !blocked() && found?.at !== undefined) {
      void navigateTo(found.start, { resume: true, person: found.at });
    }
  }

  document.addEventListener('visibilitychange', scheduleEvents, { signal: lifetime.signal });

  /** @param {number} at */
  function updateRail(at) {
    rail.position(at);
    const date = localParts(at).date;
    if (!data || data.date === date || (rollover?.date === date && Date.now() < (rollover.retryAt ?? Infinity))) return;
    rollover?.abort();
    /** @type {NonNullable<typeof rollover>} */
    const request = Object.assign(new AbortController(), { date });
    rollover = request;
    // While the refreshed day is pending, draw only coverage already known across midnight.
    rail.setDay({ ...data, date, catalogStatus: 'partial' }, at);
    const target = camera;
    if (!target) return;
    void lookupCache(target, new URLSearchParams({ date }), request.signal)
      .then(result => {
        if (rollover !== request || result.catalogStatus === 'miss' || localParts(presentedAt ?? at).date !== date)
          return;
        showCatalog(result, presentedAt ?? at);
      })
      .catch(() => {})
      .finally(() => {
        if (rollover === request) request.retryAt = Date.now() + 15000;
      });
  }

  /** @param {number | undefined} at @param {number} after */
  function offer(at, after) {
    nextAt = validTime(at) && at > after ? at : undefined;
    gap.hidden = nextAt === undefined;
  }
  gap.addEventListener(
    'click',
    () => {
      if (nextAt !== undefined) void navigateTo(nextAt);
    },
    { signal: lifetime.signal },
  );

  /** @param {string | null} text */
  function setNotice(text, important = false) {
    status.toggleAttribute('data-important', important);
    status.textContent = text;
  }

  function begin() {
    operation?.abort();
    catalogRequest?.abort();
    rollover?.abort();
    rollover = undefined;
    gap.hidden = true;
    nextAt = undefined;
    setNotice('');
    return (operation = new AbortController());
  }

  function navigate() {
    cancelPersonSearch();
    playbackRevision++;
    selectionRevision++;
    lastBoundary = undefined;
    exportStrip?.navigate();
    return begin();
  }

  function releaseReader() {
    operation?.abort();
    mediaLease?.abort();
    mediaLease = undefined;
    rollover?.abort();
    rollover = undefined;
    player.releaseRead();
    releaseOwnership();
  }

  function releaseOwnership() {
    connection.close();
    claim?.(undefined);
  }

  /** @param {'gap' | 'ended' | 'error'} outcome */
  function finishPlayback(outcome) {
    releaseReader();
    onReadOutcome?.(outcome);
  }

  function release() {
    releaseReader();
    player.reset();
  }

  /** @param {Clip | undefined} clip @param {number} [offset] */
  function selectClip(clip, offset, explicit = false, userChoice = false) {
    if (!exportStrip) return;
    const target = camera;
    const path = clip && target && pathFor(target) + '/' + clip.start;
    exportStrip[userChoice ? 'choose' : 'select'](clip, offset, {
      explicit,
      path,
      owner: replace => {
        if (!target || camera !== target) throw new DOMException('Camera changed', 'AbortError');
        claim?.(target.features?.group);
        return ownerFor(target, replace);
      },
    });
  }

  /** @param {number} value @param {SeekOptions} [options] */
  async function seek(
    value,
    {
      clip,
      continuing = false,
      force = false,
      refresh = false,
      restoring = false,
      resume = false,
      person,
      preservePrecision = false,
      retryingRead = false,
    } = {},
  ) {
    const precise = Math.round(value * 1000) / 1000;
    const at = clip
      ? Math.min(precise, clip.start + clip.duration - 0.15)
      : restoring || preservePrecision
        ? precise
        : Math.floor(value);
    if (lifetime.signal.aborted || !camera || blocked() || !validTime(at)) return;
    if (!retryingRead) retriedRead = false;
    rail.setLiveReference(undefined);
    if (!continuing && !restoring) rail.anchorPerson(person);
    const { signal } = continuing || restoring ? begin() : navigate();
    const exportRevision = selectionRevision;
    const target = camera;
    const previousMode = mode;
    const previousClip = boundedClip;
    mode = clip ? 'clip' : 'continuous';
    boundedClip = clip;
    requestedAt = at;
    if (resume) player.intent = true;
    if (!continuing && !restoring) onRequest(at);
    rail.position(at);
    if (
      !force &&
      !refresh &&
      previousMode === mode &&
      (!clip || sameClip(clip, previousClip)) &&
      player.seekBuffered(at)
    ) {
      selectClip(clip ?? coveringClip(data?.clips ?? [], at), at, Boolean(clip));
      return;
    }
    if (!restoring && !continuing) selectClip(undefined);
    mediaLease?.abort();
    const lease = (mediaLease = new AbortController());
    presentedAt = undefined;
    player.prepareSeek();
    status.textContent = retryingRead ? 'מחדש חיבור לאותה נקודת זמן…' : 'בודק הקלטות בשעה שנבחרה…';
    try {
      await beforeRead?.(signal);
      signal.throwIfAborted();
      const lookupParams = new URLSearchParams({ at: String(Math.floor(at)) });
      if (refresh) lookupParams.set('refresh', '1');
      const { result, owner } = await lookup(target, lookupParams, signal);
      signal.throwIfAborted();
      // Do not substitute another overlapping entry for a specifically selected clip.
      const match = clip ? result.clips.find(item => sameClip(item, clip)) : result.match;
      showCatalog({ ...result, match: match ?? null }, at);
      if (!match || at < match.start || at >= match.start + match.duration) {
        player.reset();
        selectClip(undefined);
        offer(result.next?.start, at);
        status.dataset.important = '';
        if (result.catalogStatus === 'partial' || result.catalogStatus === 'stale') {
          status.textContent = 'אין כיסוי מאומת בשעה שנבחרה.';
        } else if (continuing) {
          status.textContent = nextAt === undefined ? 'הגעתם לסוף ההקלטות הזמינות.' : 'יש פער עד ההקלטה הבאה.';
        } else status.textContent = emptyMessage;
        onUnavailable();
        finishPlayback('gap');
        return;
      }
      selectClip(match, at, Boolean(clip) && !restoring && selectionRevision === exportRevision);
      status.textContent = '';
      const params = new URLSearchParams();
      if (!clip) params.set('continuous', '1');
      if (owner) params.set('view', owner);
      const reopen =
        target.features?.direct &&
        (async () => {
          lease.signal.throwIfAborted();
          const value = await ownerFor(target, true);
          lease.signal.throwIfAborted();
          return value;
        });
      void player.play(
        match,
        pathFor(target) + '/' + match.start + '?' + params,
        at - match.start,
        reopen,
        !mount && target.features?.archiveRecording ? target.id : undefined,
        { nearestFrame: !clip && !continuing && !restoring && !preservePrecision },
      );
    } catch (error) {
      const { name, message } = /** @type {Error} */ (error);
      if (!signal.aborted) {
        if (person !== undefined && data?.date !== localParts(person).date) rail.anchorPerson(undefined);
        status.dataset.important = '';
        status.textContent = name === 'TimeoutError' ? 'תם הזמן שהוקצב לחיבור להקלטות. נסו שוב.' : message;
        onUnavailable();
        finishPlayback('error');
      }
    }
  }

  /** @param {Catalog} result @param {string | undefined} date @param {boolean} preservePosition */
  function showLoadedCatalog(result, date, preservePosition) {
    const known = data;
    const age = Date.now() - Date.parse(known?.checkedAt ?? '');
    const retained =
      result.catalogStatus === 'miss' &&
      known !== undefined &&
      result.catalogScope &&
      known.catalogScope === result.catalogScope &&
      (!date || known.date === date) &&
      known.catalogStatus !== 'miss' &&
      age >= 0 &&
      age < 60 * 60 * 1000;
    const selected = result.date ?? date ?? (retained ? known.date : localParts(Date.now() / 1000).date);
    /** @type {Catalog} */
    const displayed = retained
      ? {
          ...result,
          ...known,
          date: selected,
          catalogStatus: 'stale',
          refreshing: result.refreshing,
          lastRefresh: result.lastRefresh,
        }
      : { ...result, date: selected };
    showCatalog(displayed, localParts(requestedAt ?? 1).date === selected ? requestedAt : undefined, preservePosition);
    return displayed;
  }

  /** @param {Catalog} displayed */
  function catalogMessage(displayed) {
    if (displayed.refreshing) return 'רשימת ההקלטות מתעדכנת…';
    if (displayed.catalogStatus === 'miss') return 'רשימת ההקלטות עדיין אינה זמינה.';
    return catalogNotice(displayed) || (!displayed.clips.length ? 'אין הקלטות זמינות ביום שנבחר.' : '');
  }

  /**
   * @param {{date?: string | undefined, quiet?: boolean}} [options]
   * @returns {Promise<Partial<Catalog> | undefined>}
   */
  async function readCached({ date, quiet = false } = {}) {
    if (lifetime.signal.aborted || !camera || blocked()) return;
    if (date && data?.date !== date) cancelPersonSearch();
    const target = camera;
    catalogRequest?.abort();
    const { signal } = (catalogRequest = new AbortController());
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    const updateNotice = !quiet || status.textContent === lastCacheNotice;
    if (!quiet) setNotice('בודק זמינות הקלטות…');
    try {
      const result = await lookupCache(target, params, signal);
      signal.throwIfAborted();
      const displayed = showLoadedCatalog(result, date, true);
      if (updateNotice) setNotice(catalogMessage(displayed));
      lastCacheNotice = catalogMessage(displayed);
      return displayed;
    } catch (error) {
      if (signal.aborted) return;
      const { code, message } = /** @type {Error & {code?: string}} */ (error);
      if (code === 'unsupported' || code === 'sessionExpired' || code === 'unverifiedBuild') {
        /** @type {Catalog} */
        const missing = {
          date: null,
          clips: [],
          days: [],
          eventDays: [],
          timeZone: 'Asia/Jerusalem',
          catalogStatus: 'miss',
        };
        showLoadedCatalog(missing, date, false);
      } else if (data && (!date || data.date === date) && data.catalogStatus !== 'miss') {
        showCatalog({ ...data, catalogStatus: 'stale' }, undefined, true);
      }
      if (!quiet) setNotice(message, true);
      return data ?? { catalogStatus: 'miss' };
    }
  }

  /** @param {{date?: string | undefined, refresh?: boolean}} [options] */
  async function load({ date, refresh = false } = {}) {
    if (lifetime.signal.aborted || !camera || blocked()) return;
    const target = camera;
    const { signal } = navigate();
    mediaLease?.abort();
    player.reset();
    selectClip(undefined);
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (refresh) params.set('refresh', '1');
    setNotice('טוען הקלטות מכרטיס הזיכרון…');
    try {
      await beforeRead?.(signal, 'catalog');
      signal.throwIfAborted();
      const { result } = await lookup(target, params, signal);
      signal.throwIfAborted();
      const displayed = showLoadedCatalog(result, date, false);
      setNotice(catalogMessage(displayed));
      if (onReadOutcome) onReadOutcome('catalog');
      else release();
      return displayed;
    } catch (error) {
      if (signal.aborted) return;
      if (data && (!date || data.date === date) && data.catalogStatus !== 'miss') {
        showCatalog({ ...data, catalogStatus: 'stale' }, undefined, true);
      }
      setNotice(/** @type {Error} */ (error).message, true);
      if (onReadOutcome) onReadOutcome('catalog-error');
      else releaseReader();
    }
  }

  function stop({ keepCatalog = false } = {}) {
    navigate().abort();
    release();
    exportStrip?.reset();
    requestedAt = presentedAt = lastBoundary = boundedClip = undefined;
    mode = 'continuous';
    if (!keepCatalog) {
      rail.hide();
      neighbours.clear();
      eventRequest?.abort();
      clearTimeout(eventTimer);
      eventRequest = eventDay = eventResult = eventError = undefined;
      eventRetryAt = 0;
      if (eventPanel) {
        eventPanel.open = false;
        renderCameraEvents();
      }
      data = lastCacheNotice = undefined;
    }
  }

  /** @param {number} at */
  function suspendForNative(at) {
    const target = camera;
    const resumeAt = player.presentedInstant ?? at;
    const clip = boundedClip;
    const intent = player.intent;
    stop({ keepCatalog: true });
    const revision = playbackRevision;
    return (recoveryAt = resumeAt) => {
      if (camera !== target || playbackRevision !== revision) return;
      player.intent = intent;
      void seek(recoveryAt, {
        clip: clip && recoveryAt >= clip.start && recoveryAt < clip.start + clip.duration ? clip : undefined,
        force: true,
        restoring: true,
      });
    };
  }

  return {
    presentation,
    seek,
    load,
    readCached,
    stop,
    release,
    suspendForNative,
    setZoomMode: player.setZoomMode,
    setLiveEventTime: rail.setLiveReference,
    hold: player.hold,
    catchUp: player.catchUp,
    /** @param {boolean} value */
    set sharedRate(value) {
      player.sharedRate = value;
    },
    /** @param {boolean | undefined} value */
    set sharedPlaying(value) {
      player.sharedPlaying = value;
    },
    get rates() {
      return player.rates;
    },
    set rates(value) {
      player.rates = value;
    },
    destroy() {
      if (lifetime.signal.aborted) return;
      stop();
      rail.dispose();
      eventImages.dispose();
      exportStrip?.dispose();
      presentation.dispose();
      lifetime.abort();
    },
    /** @param {T | undefined} target */
    setCamera(target) {
      if (lifetime.signal.aborted) return;
      if (camera?.id !== target?.id) {
        stop();
        eventCache.clear();
        eventScope = undefined;
        camera = target;
        if (target) player.sound = { ...player.sound, enabled: savedCameraAudio() };
      }
      if (!target?.features?.eventMetadata) {
        if (eventPanel) eventPanel.open = false;
        eventImages.stop();
        cancelPersonSearch();
        eventRequest?.abort();
        clearTimeout(eventTimer);
        eventRequest = undefined;
      }
      if (eventPanel) eventPanel.hidden = !target?.features?.eventMetadata;
      rail.setPersonNavigation({ supported: Boolean(eventPanel && target?.features?.eventMetadata) });
    },
    /** @param {Clip} clip */
    selectClip(clip, at = clip.start) {
      selectionRevision++;
      selectClip(clip, at, true, true);
    },
    get instant() {
      return player.presentedInstant ?? presentedAt ?? player.instant ?? requestedAt;
    },
    get data() {
      return data;
    },
    get selectedExportClip() {
      return exportStrip?.clip;
    },
    set sound(value) {
      player.sound = value;
    },
    get sound() {
      return player.sound;
    },
  };
}
