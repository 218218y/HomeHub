// Recordings review inside a live camera card: its timeline, its cached catalogue
// and the hand-over from live playback to the recording and back. The page decides
// which card is under review and owns the archive claim; `host` is that boundary.
import { archiveController } from './archive-controller.js';
import { localParts } from './archive-timeline.js';

export function bindCardReview(camera, host) {
  const fragment = host.template.content.cloneNode(true);
  const surface = fragment.querySelector('.archive-screen');
  const dock = fragment.querySelector('.archive-overlay');
  const current = dock.querySelector('.camera-archive-mode');
  const browse = dock.querySelector('.camera-archive-browse');
  const load = dock.querySelector('.camera-archive-load');
  const live = dock.querySelector('.camera-archive-return');
  const catalogInfo = dock.querySelector('.camera-archive-catalog-info');
  const calendar = dock.querySelector('.camera-archive-calendar');
  const day = calendar.querySelector('input');
  const liveClock = dock.querySelector('.camera-archive-live-clock');
  const information = dock.querySelector('.camera-archive-information');
  camera.layer.parentElement.append(surface, fragment.querySelector('.archive-time-preview'));
  camera.card.append(dock);
  dock.hidden = true;
  const checkedAt = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem',
    dateStyle: 'short',
    timeStyle: 'short',
  });
  let ownerGroup,
    opened = false,
    phase = 'live',
    catalog,
    selectedDay,
    clockTimer,
    cacheTimer,
    cacheOperation;
  let today;
  const controller = archiveController(camera.card, {
    active: false,
    externalFullscreen: true,
    zoomMode: () => host.zoomMode(camera),
    async beforeRead(signal, purpose) {
      setPhase(purpose === 'catalog' ? 'catalog' : 'opening');
      if (ownerGroup !== undefined) return;
      const group = camera.features?.group;
      if (!group) throw new Error('פרטי החיבור למצלמה אינם זמינים.');
      camera.quality.close();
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
    load.querySelector('span').textContent = loadLabel;
    load.title = loadLabel;
    load.setAttribute('aria-label', loadLabel);
    browse.hidden = phase !== 'live' || controller.presentation.fullscreen;
    const stamp = catalog?.checkedAt && new Date(catalog.checkedAt);
    const age = stamp && Number.isFinite(stamp.getTime()) ? 'נבדק ' + checkedAt.format(stamp) : '';
    const label = { stale: 'רשימה שמורה', partial: 'רשימה חלקית' }[catalog?.catalogStatus];
    const activity = working
      ? 'טוען רשימת הקלטות ברקע…'
      : catalog?.lastRefresh === 'partial' && label !== 'רשימה חלקית'
        ? 'העדכון האחרון היה חלקי'
        : '';
    catalogInfo.textContent = [activity, label, age].filter(Boolean).join(' · ');
  }

  function setPhase(value) {
    phase = value;
    updateControls();
    updateLive();
    host.phaseChanged();
  }

  async function cache(date, quiet = false) {
    clearTimeout(cacheTimer);
    if (!opened || phase !== 'live' || (quiet && document.hidden)) return;
    const request = (cacheOperation = controller.readCached({ date, quiet }));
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
    const summary = information.querySelector('summary');
    summary.focus({ preventScroll: true });
    calendar.open = false;
    information.open = false;
    void cache(selectedDay);
  });
  load.addEventListener('click', loadRecordings);
  live.addEventListener('click', () => returnLive(true));
  browse.addEventListener('click', () => host.browse(camera));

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
      if (!cacheOperation && Date.now() - (Date.parse(catalog?.checkedAt) || 0) >= 60000) void cache(selectedDay, true);
    },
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
