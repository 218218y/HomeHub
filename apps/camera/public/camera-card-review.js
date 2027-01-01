// Recordings review inside a live camera card: its timeline, its cached catalogue
// and the hand-over from live playback to the recording and back. The page knows which
// cards are under review and announces the cameras they hold; `host` is that boundary. The cards of the home page
// open their recordings here too.
import { archiveController } from './archive-controller.js';
import { localParts } from './archive-timeline.js';
import { emptyWorkspace } from './archive-view.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {'live' | 'opening' | 'archive'} Phase
 * @typedef {import('./archive-controller.js').Target & {
 *   card: HTMLElement, live: boolean, wanted: boolean, soundEnabled: boolean, audioBlocked?: boolean,
 *   archiveVolume?: number | undefined, talk: {stopAndConfirm: () => Promise<boolean>}, cancelMove: () => void,
 *   tile: {screen: HTMLElement, closeQuality: () => void, update: (patch: {timelineOpen: boolean}) => void},
 *   controlOpening?: AbortController | undefined
 * }} ReviewCamera
 *
 * What the card shows of the review itself, beside the workspace of the recordings.
 * @typedef {{
 *   shown: boolean, picture: boolean, phase: Phase, ready: boolean, working: boolean, mode: string, catalog: string,
 *   clock: string, day: string
 * }} DockView
 * `picture` shows the recording over the live picture. The list of recordings is `ready` once it was read, and `catalog`
 * says how old it is. `clock` is the time of the live picture.
 *
 * @typedef {{
 *   load: () => void, returnLive: () => void, browse: () => void, day: (day: string) => void
 * }} DockActions
 */
/** Before the review of the camera is opened. @type {DockView} */
const closedDock = {
  shown: false,
  picture: false,
  phase: 'live',
  ready: false,
  working: false,
  mode: '',
  catalog: '',
  clock: '',
  day: '',
};

/** @type {Partial<Record<string, string>>} */
const catalogLabels = { stale: 'רשימה שמורה', partial: 'רשימה חלקית' };
const checkedAt = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  dateStyle: 'short',
  timeStyle: 'short',
});

/**
 * @template {ReviewCamera} T
 * @param {T} camera
 * @param {{
 *   mount: string, fetcher?: typeof fetch, workspace: typeof import('../web/archive-workspace.tsx').mountCardWorkspace,
 *   zoomMode: (camera: T) => 'page' | 'focus' | 'fullscreen', recordAudio: (() => boolean) | undefined,
 *   siblings: (camera: T) => T[], cancelFocusRequest: () => void, releaseControl: (camera: T) => Promise<void>,
 *   defaultVolume: () => number, warmingUp: (camera: T) => boolean, phaseChanged: () => void,
 *   scheduleCatalogueRefresh: (delay: number) => void, claim: (camera: T) => void,
 *   release: () => void, browse: (camera: T) => void
 * }} host `mount` and `fetcher` reach the service of the camera, and `workspace` draws the recordings on the card.
 */
export function bindCardReview(camera, host) {
  const view = host.workspace(
    { id: camera.id, card: camera.card, screen: camera.tile.screen },
    closedDock,
    {
      load: () => void loadRecordings(shownDay()),
      returnLive: () => returnLive(true),
      browse: () => host.browse(camera),
      day: chooseDay,
    },
    emptyWorkspace,
  );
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
  /** The read of the card that the viewer waits for, beside the live picture. @type {object | undefined} */
  let loading;
  /** @type {string | undefined} */
  let today;
  const controller = archiveController(view, {
    mount: host.mount,
    ...(host.fetcher && { fetcher: host.fetcher }),
    active: false,
    externalFullscreen: true,
    zoomMode: () => host.zoomMode(camera),
    recordAudio: host.recordAudio,
    onTimeline: timelineOpen => camera.tile.update({ timelineOpen }),
    async beforeRead(signal, purpose) {
      // The next read of the same picture: the camera is already held for it.
      if (purpose === 'continue' && ownerGroup !== undefined) return;
      setPhase('opening');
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
      host.claim(camera);
    },
    onCatalog(data) {
      catalog = data;
      view.showDock({ day: data.date ?? '' });
      showCatalog();
    },
    onFrame() {
      view.showDock({ picture: true });
      setPhase('archive');
    },
    onReadOutcome(outcome) {
      if (outcome === 'catalog' || ownerGroup === undefined) {
        controller.release();
        restoreLive();
        return;
      }
      view.showDock({ picture: true });
      setPhase('archive');
      controller.presentation.revealTimeline();
    },
  });

  function showCatalog() {
    const working = loading !== undefined || host.warmingUp(camera) || Boolean(catalog?.refreshing);
    const stamp = catalog?.checkedAt && new Date(catalog.checkedAt);
    const age = stamp && Number.isFinite(stamp.getTime()) ? 'נבדק ' + checkedAt.format(stamp) : '';
    const label = catalogLabels[catalog?.catalogStatus ?? ''];
    const activity = working
      ? 'טוען רשימת הקלטות…'
      : catalog?.lastRefresh === 'partial' && label !== 'רשימה חלקית'
        ? 'העדכון האחרון היה חלקי'
        : '';
    view.showDock({
      ready: catalog !== undefined && catalog.catalogStatus !== 'miss',
      working,
      catalog: [activity, label, age].filter(Boolean).join(' · '),
    });
  }

  /** @param {Phase} value */
  function setPhase(value) {
    phase = value;
    view.showDock({ phase });
    showCatalog();
    updateLive();
    host.phaseChanged();
  }

  /** @param {string | undefined} [date] */
  async function cache(date, quiet = false) {
    clearTimeout(cacheTimer);
    if (!opened || phase !== 'live' || loading || (quiet && document.hidden)) return;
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
    view.showDock({ picture: false });
    camera.card.classList.remove('archive-selected', 'archive-handoff');
    const held = ownerGroup !== undefined;
    ownerGroup = undefined;
    if (held) {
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
    if (phase !== 'live' || !camera.live) view.showDock({ clock: '' });
    if (phase !== 'live' || !opened) return;
    const instant = Math.floor(Date.now() / 1000);
    controller.setLiveEventTime(instant);
    if (!camera.live) return;
    const now = localParts(instant);
    view.showDock({ clock: now.time });
    if (today && today !== now.date && !selectedDay && catalog?.date === today) void cache(now.date, true);
    today = now.date;
  }

  function updateLive() {
    updateClock();
    const live = camera.live ? 'חי' : camera.wanted ? 'מתחבר לשידור חי…' : 'השידור מושהה';
    const modes = { live, opening: 'פותח הקלטה…', archive: 'הקלטות' };
    view.showDock({ mode: modes[phase] });
  }

  const shownDay = () =>
    catalog?.catalogStatus === 'miss' && !selectedDay ? undefined : (catalog?.date ?? selectedDay);

  /** Reads the card while the live picture goes on. @param {string | undefined} date */
  async function loadRecordings(date) {
    if (!opened || phase !== 'live') return;
    clearTimeout(cacheTimer);
    const request = (loading = {});
    showCatalog();
    await controller.load({ refresh: true, date });
    if (loading !== request) return;
    loading = undefined;
    showCatalog();
    scheduleCache();
  }

  /** @param {string} day */
  function chooseDay(day) {
    selectedDay = day || undefined;
    view.showDock({ day });
    controller.presentation.closeMenu('information', true);
    // The days share one list, so a read that is on its way goes on for the new day.
    if (loading) void loadRecordings(selectedDay);
    else void cache(selectedDay);
  }

  return {
    camera,
    /** The camera that is held for its recordings, by its physical group. */
    get group() {
      return ownerGroup;
    },
    get engaged() {
      return phase !== 'live';
    },
    /** The viewer asked for the list, and it is on its way beside the live picture. */
    get loading() {
      return loading !== undefined;
    },
    updateLive,
    hold: controller.hold,
    setFullscreen: controller.presentation.setFullscreen,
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
      showCatalog();
      if (readCache) void cache(selectedDay, true);
    },
    checkCache() {
      if (!cacheOperation && Date.now() - (Date.parse(catalog?.checkedAt ?? '') || 0) >= 60000)
        void cache(selectedDay, true);
    },
    /** @param {boolean} full */
    open(full) {
      opened = true;
      view.showDock({ shown: true });
      controller.setCamera(camera);
      controller.presentation.setFullscreen(full);
      controller.presentation.open();
      setPhase('live');
      clockTimer = setInterval(updateClock, 1000);
      void cache();
    },
    dispose() {
      // The reusable close path has already stopped active review before removal.
      controller.destroy();
      view.dispose();
    },
    close() {
      opened = false;
      cacheOperation = loading = selectedDay = catalog = today = undefined;
      clearTimeout(cacheTimer);
      clearInterval(clockTimer);
      returnLive(false);
      controller.presentation.close();
      view.showDock({ shown: false });
    },
  };
}
