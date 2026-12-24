import { mountArchiveTimeline } from './camera-shell.js';
import { catalogNotice } from './camera-http.js';
import { archiveEvents } from './archive-events.js';
import { archiveRequests } from './archive-requests.js';
import { recordingPlayer } from './recording-player.js';
import {
  archiveTimeline,
  coveringClip,
  dayBounds,
  localInstants,
  localParts,
  personPlaybackStart,
  coveredPersonTimes,
} from './archive-timeline.js';
import { neighbourDays } from './archive-neighbours.js';
import { archivePresentation } from './archive-presentation.js';
import { archiveExport } from './archive-export.js';
import { mount } from './runtime.js';
import { savedCameraAudio } from './layout-preference.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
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
  const screen = element('.archive-screen');
  /** @type {string[]} */
  let nearbyDays = [];
  const lifetime = new AbortController();
  let timelineVisible = active && !externalFullscreen;
  const requests = archiveRequests({ claim, liveOwner, releaseLive });
  // The presentation reports whether the timeline is visible while it is being created.
  /** @type {ReturnType<typeof archiveEvents<T>>} */
  const events = archiveEvents(workspace, {
    rail: () => rail,
    signal: lifetime.signal,
    camera: () => camera,
    catalog: () => data,
    visible: () => timelineVisible,
    blocked,
    lookupCache: requests.lookupCache,
    notice: setNotice,
    navigate: navigateTo,
    navigateToPerson,
    resumeNeighbours: () => neighbours.resume(),
  });
  // The presentation may report full screen before the player exists.
  /** @type {ReturnType<typeof recordingPlayer> | undefined} */
  let createdPlayer;
  const neighbours = neighbourDays({
    async readClips(date, signal) {
      if (!camera || blocked()) return;
      const result = await requests.lookupCache(camera, new URLSearchParams({ date }), signal);
      if (
        result.catalogStatus !== 'miss' &&
        result.date === date &&
        (!events.scope || !result.catalogScope || result.catalogScope === events.scope)
      )
        return result.clips;
    },
    async readPeople(date, clips, signal) {
      if (!camera) return [];
      return coveredPersonTimes(date, clips, (await events.fetchDay(camera, date, signal)).events);
    },
    // The selected day and an explicit search come first.
    mayReadPeople: () =>
      Boolean(
        events.supported && camera?.features?.eventMetadata && timelineVisible && !document.hidden && !events.busy,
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
        events.schedule();
        neighbours.want(nearbyDays);
      } else events.pause();
    },
  });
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
    onPersonSearch: (...search) => events.search(...search),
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
        if (!player.reading) requests.release();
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

  /** @param {Catalog} result @param {number | undefined} at */
  function showCatalog(result, at, preservePosition = false) {
    if (events.changeScope(result.catalogScope)) neighbours.clear();
    else if (data?.date && data.date !== result.date && data.catalogStatus !== 'miss')
      neighbours.keep(data.date, data.clips, events.people(data.date, data.clips));
    data = result;
    const unavailable = Boolean(externalFullscreen) && result.catalogStatus === 'miss';
    if (unavailable) rail.hide();
    else rail.setDay(result, at, { preservePosition });
    events.showDay(result.date, unavailable);
    onCatalog(result, at);
  }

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
    void requests
      .lookupCache(target, new URLSearchParams({ date }), request.signal)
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
    events.cancelSearch();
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
    requests.release();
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
    const path = clip && target && requests.pathFor(target) + '/' + clip.start;
    exportStrip[userChoice ? 'choose' : 'select'](clip, offset, {
      explicit,
      path,
      owner: replace => {
        if (!target || camera !== target) throw new DOMException('Camera changed', 'AbortError');
        claim?.(target.features?.group);
        return requests.ownerFor(target, replace);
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
      const { result, owner } = await requests.lookup(target, lookupParams, signal);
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
          const value = await requests.ownerFor(target, true);
          lease.signal.throwIfAborted();
          return value;
        });
      void player.play(
        match,
        requests.pathFor(target) + '/' + match.start + '?' + params,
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
    if (date && data?.date !== date) events.cancelSearch();
    const target = camera;
    catalogRequest?.abort();
    const { signal } = (catalogRequest = new AbortController());
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    const updateNotice = !quiet || status.textContent === lastCacheNotice;
    if (!quiet) setNotice('בודק זמינות הקלטות…');
    try {
      const result = await requests.lookupCache(target, params, signal);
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
      const { result } = await requests.lookup(target, params, signal);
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
      events.clear();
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
      events.dispose();
      exportStrip?.dispose();
      presentation.dispose();
      lifetime.abort();
    },
    /** @param {T | undefined} target */
    setCamera(target) {
      if (lifetime.signal.aborted) return;
      if (camera?.id !== target?.id) {
        stop();
        events.forget();
        camera = target;
        if (target) player.sound = { ...player.sound, enabled: savedCameraAudio() };
      }
      events.setSupported(Boolean(target?.features?.eventMetadata));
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
