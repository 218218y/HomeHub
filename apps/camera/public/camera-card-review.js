// Recordings review inside a live camera card: its timeline, its cached catalogue
// and the hand-over from live playback to the recording and back. The page decides
// which card is under review and owns the archive claim; `host` is that boundary.
import { archiveController } from './archive-controller.js';
import { localParts } from './archive-timeline.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {'live' | 'catalog' | 'opening' | 'archive'} Phase
 * @typedef {import('./archive-controller.js').Target & {
 *   card: HTMLElement, layer: HTMLElement, live: boolean, wanted: boolean, soundEnabled: boolean,
 *   audioBlocked?: boolean, archiveVolume?: number | undefined, tile: {closeQuality: () => void},
 *   talk: {stopAndConfirm: () => Promise<boolean>}, cancelMove: () => void,
 *   controlOpening?: AbortController | undefined
 * }} ReviewCamera
 */

/** @type {Partial<Record<string, string>>} */
const catalogLabels = { stale: 'רשימה שמורה', partial: 'רשימה חלקית' };

/**
 * @template {ReviewCamera} T
 * @param {T} camera
 * @param {{
 *   readonly template: HTMLTemplateElement, zoomMode: (camera: T) => 'page' | 'focus' | 'fullscreen',
 *   siblings: (camera: T) => T[], cancelFocusRequest: () => void, releaseControl: (camera: T) => Promise<void>,
 *   defaultVolume: () => number, warmingUp: (camera: T) => boolean, phaseChanged: () => void,
 *   scheduleCatalogueRefresh: (delay: number) => void, claim: (group: string) => void,
 *   holds: (group: string) => boolean, release: () => void, browse: (camera: T) => void
 * }} host
 */
export function bindCardReview(camera, host) {
  const fragment = /** @type {DocumentFragment} */ (host.template.content.cloneNode(true));
  const surface = /** @type {HTMLElement} */ (fragment.querySelector('.archive-screen'));
  const dock = /** @type {HTMLElement} */ (fragment.querySelector('.archive-overlay'));
  /** @param {string} selector */
  const part = selector => /** @type {HTMLElement} */ (dock.querySelector(selector));
  const current = part('.camera-archive-mode');
  const browse = part('.camera-archive-browse');
  const load = /** @type {HTMLButtonElement} */ (part('.camera-archive-load'));
  const live = part('.camera-archive-return');
  const catalogInfo = part('.camera-archive-catalog-info');
  const calendar = /** @type {HTMLDetailsElement} */ (part('.camera-archive-calendar'));
  const day = /** @type {HTMLInputElement} */ (calendar.querySelector('input'));
  const liveClock = part('.camera-archive-live-clock');
  const information = /** @type {HTMLDetailsElement} */ (part('.camera-archive-information'));
  const screen = /** @type {HTMLElement} */ (camera.layer.parentElement);
  screen.append(surface, /** @type {HTMLElement} */ (fragment.querySelector('.archive-time-preview')));
  camera.card.append(dock);
  dock.hidden = true;
  const checkedAt = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem',
    dateStyle: 'short',
    timeStyle: 'short',
  });
  /** @type {string | undefined} */
  let ownerGroup;
  let opened = false;
  /** @type {Phase} */
  let phase = 'live';
  /** @type {Catalog | undefined} */
  let catalog;
  /** @type {string | undefined} */
  let selectedDay;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let clockTimer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let cacheTimer;
  /** @type {Promise<Partial<Catalog> | undefined> | undefined} */
  let cacheOperation;
  /** @type {string | undefined} */
  let today;
  const controller = archiveController(camera.card, {
    active: false,
    externalFullscreen: true,
    zoomMode: () => host.zoomMode(camera),
    async beforeRead(signal, purpose) {
      // The next read of the same picture: the camera is already held for it.
      if (purpose === 'continue' && ownerGroup !== undefined) return;
      setPhase(purpose === 'catalog' ? 'catalog' : 'opening');
      if (ownerGroup !== undefined) return;
      const group = camera.features?.group;
      if (!group) throw new Error('פרטי החיבור למצלמה אינם זמינים.');
      camera.tile.closeQuality();
      camera.card.classList.add('archive-handoff');
      const siblings = host.siblings(camera);
      const stopped = await Promise.all(siblings.map(item => item.talk.stopAndConfirm()));
      signal.throwIfAborted();
      if (!stopped.every(Boolean)) throw new Error('לא התקבל אישור לסיום הדיבור. נסו שוב.');
      host.cancelFocusRequest();
      await Promise.all(
        siblings.map(item => {
          item.cancelMove();
          item.controlOpening?.abort();
          return host.releaseControl(item);
        }),
      );
      signal.throwIfAborted();
      if (camera.features?.group !== group) throw new Error('החיבור למצלמה השתנה. נסו שוב.');
      controller.sound = { enabled: camera.soundEnabled, volume: camera.archiveVolume ?? host.defaultVolume() };
      ownerGroup = group;
      camera.card.classList.add('archive-selected');
      host.claim(group);
    },
    onCatalog(data) {
      catalog = data;
      day.value = data.date ?? '';
      updateControls();
    },
    onFrame() {
      surface.hidden = false;
      setPhase('archive');
    },
    onReadOutcome(outcome) {
      if (outcome === 'catalog' || outcome === 'catalog-error' || ownerGroup === undefined) {
        controller.release();
        restoreLive();
        return;
      }
      surface.hidden = false;
      setPhase('archive');
      controller.presentation.revealTimeline();
    },
  });

  function updateControls() {
    const working = host.warmingUp(camera) || catalog?.refreshing;
    const ready = Boolean(catalog && catalog.catalogStatus !== 'miss');
    dock.toggleAttribute('data-catalog-ready', ready);
    dock.toggleAttribute('data-catalog-working', Boolean(working || phase === 'catalog'));
    live.hidden = phase === 'live';
    calendar.hidden = phase !== 'live';
    if (calendar.hidden) calendar.open = false;
    load.hidden = phase !== 'catalog' && phase !== 'live';
    load.disabled = phase === 'catalog' || Boolean(working);
    const loadLabel = load.disabled ? 'טוען הקלטות…' : ready ? 'רענן הקלטות' : 'טען הקלטות';
    /** @type {HTMLElement} */ (load.querySelector('span')).textContent = loadLabel;
    load.title = loadLabel;
    load.setAttribute('aria-label', loadLabel);
    browse.hidden = phase !== 'live' || controller.presentation.fullscreen;
    const stamp = catalog?.checkedAt && new Date(catalog.checkedAt);
    const age = stamp && Number.isFinite(stamp.getTime()) ? 'נבדק ' + checkedAt.format(stamp) : '';
    const label = catalogLabels[catalog?.catalogStatus ?? ''];
    const activity = working
      ? 'טוען רשימת הקלטות ברקע…'
      : catalog?.lastRefresh === 'partial' && label !== 'רשימה חלקית'
        ? 'העדכון האחרון היה חלקי'
        : '';
    catalogInfo.textContent = [activity, label, age].filter(Boolean).join(' · ');
  }

  /** @param {Phase} value */
  function setPhase(value) {
    phase = value;
    updateControls();
    updateLive();
    host.phaseChanged();
  }

  /** @param {string | undefined} [date] */
  async function cache(date, quiet = false) {
    clearTimeout(cacheTimer);
    if (!opened || phase !== 'live' || (quiet && document.hidden)) return;
    const request = controller.readCached({ date, quiet });
    cacheOperation = request;
    const result = await request;
    if (cacheOperation !== request) return;
    cacheOperation = undefined;
    if (opened && phase === 'live') {
      scheduleCache(result?.refreshing ? 3000 : result?.catalogStatus === 'complete' ? 60000 : 120000);
      if (controller.presentation.timelineVisible && result?.catalogStatus === 'miss')
        host.scheduleCatalogueRefresh(350);
    }
  }

  function scheduleCache(delay = 60000) {
    clearTimeout(cacheTimer);
    if (opened && phase === 'live') cacheTimer = setTimeout(() => void cache(selectedDay, true), delay);
  }

  function restoreLive() {
    surface.hidden = true;
    camera.card.classList.remove('archive-selected', 'archive-handoff');
    const releasedGroup = ownerGroup;
    ownerGroup = undefined;
    if (releasedGroup !== undefined && host.holds(releasedGroup)) {
      const sound = controller.sound;
      camera.archiveVolume = sound.volume;
      camera.soundEnabled = sound.enabled;
      camera.audioBlocked = false;
      host.release();
    }
    setPhase('live');
    scheduleCache();
  }

  /** @param {boolean} prefetch */
  function returnLive(prefetch) {
    controller.stop({ keepCatalog: prefetch });
    restoreLive();
    if (prefetch && (!catalog || catalog.catalogStatus !== 'complete')) void cache(selectedDay, true);
  }

  function updateClock() {
    liveClock.hidden = phase !== 'live' || !camera.live;
    if (phase !== 'live' || !opened) return;
    const instant = Math.floor(Date.now() / 1000);
    controller.setLiveEventTime(instant);
    if (liveClock.hidden) return;
    const now = localParts(instant);
    liveClock.textContent = now.time;
    if (today && today !== now.date && !selectedDay && catalog?.date === today) void cache(now.date, true);
    today = now.date;
  }

  function updateLive() {
    updateClock();
    const text =
      phase === 'archive'
        ? 'הקלטות'
        : phase === 'catalog'
          ? 'טוען הקלטות מהכרטיס…'
          : phase === 'opening'
            ? 'פותח הקלטה…'
            : camera.live
              ? 'חי'
              : camera.wanted
                ? 'מתחבר לשידור חי…'
                : 'השידור מושהה';
    if (current.textContent !== text) current.textContent = text;
    current.title = text;
  }

  function loadRecordings() {
    if (!opened || phase !== 'live') return;
    clearTimeout(cacheTimer);
    void controller.load({
      refresh: true,
      date: catalog?.catalogStatus === 'miss' && !selectedDay ? undefined : (catalog?.date ?? selectedDay),
    });
  }
  day.addEventListener('change', () => {
    selectedDay = day.value || undefined;
    const summary = /** @type {HTMLElement} */ (information.querySelector('summary'));
    summary.focus({ preventScroll: true });
    calendar.open = false;
    information.open = false;
    void cache(selectedDay);
  });
  load.addEventListener('click', loadRecordings);
  live.addEventListener('click', () => returnLive(true));
  browse.addEventListener('click', () => host.browse(camera));

  /** @param {boolean} full */
  function setFullscreen(full) {
    controller.presentation.setFullscreen(full);
    updateControls();
  }

  return {
    camera,
    get claimed() {
      return ownerGroup !== undefined;
    },
    get engaged() {
      return phase !== 'live';
    },
    updateLive,
    setFullscreen,
    setZoomMode: controller.setZoomMode,
    /** @param {boolean} enabled */
    setDefaultAudio(enabled) {
      controller.sound = { ...controller.sound, enabled };
    },
    get timelineVisible() {
      return controller.presentation.timelineVisible;
    },
    revealTimeline: controller.presentation.revealTimeline,
    toggleTimeline: controller.presentation.toggleTimeline,
    backgroundChanged(readCache = false) {
      if (!opened || phase !== 'live') return;
      updateControls();
      if (readCache) void cache(selectedDay, true);
    },
    checkCache() {
      if (!cacheOperation && Date.now() - (Date.parse(catalog?.checkedAt ?? '') || 0) >= 60000)
        void cache(selectedDay, true);
    },
    /** @param {boolean} full */
    open(full) {
      opened = true;
      dock.hidden = false;
      controller.setCamera(camera);
      setFullscreen(full);
      controller.presentation.open();
      setPhase('live');
      clockTimer = setInterval(updateClock, 1000);
      void cache();
    },
    dispose() {
      // The reusable close path has already stopped active review before removal.
      controller.destroy();
    },
    close() {
      opened = false;
      cacheOperation = selectedDay = catalog = today = undefined;
      clearTimeout(cacheTimer);
      clearInterval(clockTimer);
      returnLive(false);
      controller.presentation.close();
      calendar.open = false;
      dock.hidden = true;
    },
  };
}
