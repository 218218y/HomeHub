// One workspace of recordings: it joins the ruler of the day, the player, the events and the clip that can be saved, and
// reads the card of the camera for them.
import { archiveRequests } from './archive-requests.js';
import { archiveEvents } from './archive-events.js';
import { neighbourDays } from './archive-neighbours.js';
import { archiveTimeline, localParts, localInstants } from './archive-timeline.js';
import { archivePresentation } from './archive-presentation.js';
import { recordingPlayer } from './recording-player.js';
import { archiveExport } from './archive-export.js';
import { savedCameraAudio } from './layout-preference.js';
import { archiveCatalog } from './archive-catalog.js';
import { exportHost, neighbourReads, playbackReports } from './archive-playback.js';
import { archiveReading } from './archive-reading.js';
import { archiveMessages } from './archive-messages.js';
import { archiveState } from './archive-parts.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
 * @typedef {{id: string, features?: import('./camera-inventory.js').Features | undefined}} Target
 * @typedef {{
 *   clip?: Clip | undefined, person?: number | undefined, continuing?: boolean, force?: boolean, refresh?: boolean,
 *   restoring?: boolean, resume?: boolean, preservePrecision?: boolean, retryingRead?: boolean,
 *   sameMoment?: boolean, delay?: number, skipped?: string
 * }} SeekOptions `sameMoment`: the picture on the screen already shows this time, and only the read is replaced.
 *   `skipped`: what to tell the viewer about the time without a recording that this read passes over.
 */

/**
 * @template {Target} T
 * @param {import('./camera-shell.js').ArchiveWorkspace} view
 * @param {{
 *   mount?: string, fetcher?: typeof fetch, active?: boolean, externalFullscreen?: boolean, zoomMode?: () => 'page' | 'focus' | 'fullscreen' | undefined,
 *   claim?: (group: string | undefined) => void, blocked?: () => boolean,
 *   liveOwner?: (target: T) => string | undefined, releaseLive?: (target: T) => void,
 *   beforeRead?: (signal: AbortSignal, purpose?: 'catalog' | 'continue') => unknown,
 *   onCatalog?: (catalog: Catalog, at?: number) => void, onRequest?: (at: number) => void,
 *   onPosition?: (at: number) => void, onFrame?: () => void, onReady?: () => void, onUnavailable?: () => void,
 *   onReadOutcome?: (outcome: 'catalog' | 'catalog-error' | 'gap' | 'ended' | 'error') => void,
 *   onNavigate?: (at: number, options: {person?: number | undefined}) => boolean,
 *   onTogglePlayback?: () => void, onChooseSpeed?: () => void, onTimeline?: (open: boolean) => void, sharedInstant?: () => number | undefined,
 *   recordAudio?: (() => boolean) | undefined, emptyMessage?: string
 * }} [options]
 */
export function archiveController(
  view,
  {
    mount = '',
    fetcher,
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
    onChooseSpeed,
    onTimeline = () => {},
    sharedInstant = () => undefined,
    recordAudio,
    emptyMessage = 'אין הקלטה בשעה שנבחרה.',
  } = {},
) {
  /** @type {string[]} */
  let nearbyDays = [];
  const lifetime = new AbortController();
  let timelineVisible = active && !externalFullscreen;
  const requests = archiveRequests({ claim, liveOwner, releaseLive, mount, fetcher });
  const state = /** @type {import('./archive-parts.js').ArchiveState<T>} */ (archiveState());
  // The parts call each other, so they share one object and each adds what it offers.
  const archive = /** @type {import('./archive-parts.js').Archive<T>} */ ({
    state,
    view,
    lifetime,
    requests,
    externalFullscreen,
    emptyMessage,
    claim,
    beforeRead,
    blocked,
    sharedInstant,
    onCatalog,
    onRequest,
    onUnavailable,
    onReadOutcome,
    onNavigate,
  });
  Object.assign(archive, archiveCatalog(archive), archiveReading(archive), archiveMessages(archive));
  // The presentation reports whether the timeline is visible while it is being created.
  archive.events = archiveEvents({
    mount,
    show: patch => view.updatePart('events', patch),
    closePanel: () => archive.presentation.closeMenu('events'),
    rail: () => archive.rail,
    signal: lifetime.signal,
    camera: () => state.camera,
    catalog: () => state.data,
    visible: () => timelineVisible,
    blocked,
    lookupCache: requests.lookupCache,
    notice: archive.setNotice,
    navigate: archive.navigateTo,
    navigateToPerson: archive.navigateToPerson,
    resumeNeighbours: () => archive.neighbours.resume(),
  });
  // The presentation may report full screen before the player exists.
  /** @type {ReturnType<typeof recordingPlayer> | undefined} */
  let createdPlayer;
  archive.neighbours = neighbourDays({
    ...neighbourReads(archive),
    // The selected day and an explicit search come first.
    mayReadPeople: () =>
      Boolean(state.camera?.features?.eventMetadata && timelineVisible && !document.hidden && !archive.events.busy),
    show: days => archive.rail.setNeighbours(days),
  });

  archive.presentation = archivePresentation(view, {
    onFullscreenChange: full => createdPlayer?.setZoomMode(zoomMode?.() ?? (full ? 'fullscreen' : 'page')),
    initiallyActive: active,
    externalFullscreen,
    onTimelineVisibility: visible => {
      timelineVisible = visible;
      onTimeline(visible);
      if (visible) {
        archive.events.schedule();
        archive.neighbours.want(nearbyDays);
      } else archive.events.pause();
    },
  });
  archive.rail = archiveTimeline({
    createView: actions => view.mountTimeline(view.overlay, actions),
    onShown: rail => view.update({ rail }),
    onSeek: at => void archive.navigateTo(at),
    onPerson: archive.navigateToPerson,
    onPersonSearch: (...search) => archive.events.search(...search),
    onDays(days) {
      nearbyDays = days;
      if (timelineVisible && !document.hidden) archive.neighbours.want(days);
    },
    onPreview: at =>
      archive.presentation.preview(at, value => {
        const parts = localParts(value);
        return parts.date === state.data?.date
          ? parts.time
          : parts.date.slice(8) + '/' + parts.date.slice(5, 7) + ' · ' + parts.time;
      }),
    async onDate(day, position) {
      const { date, time } = localParts(position);
      const occurrence = localInstants(date, time).indexOf(position);
      const choices = localInstants(day, time);
      const chosen = choices[occurrence] ?? choices[0];
      if (chosen !== undefined) {
        void archive.navigateTo(chosen);
        return;
      }
      const loaded = await (beforeRead && view.screen.hidden
        ? archive.readCached({ date: day })
        : archive.load({ date: day }));
      if (!lifetime.signal.aborted && loaded?.date === day)
        archive.setNotice('השעה שנבחרה אינה קיימת בתאריך הזה. בחרו שעה בציר.', true);
    },
  });

  archive.player = recordingPlayer({
    screen: view.screen,
    show: patch => view.updatePart('player', patch),
    recordAudio,
    mount,
    ...(fetcher && { fetcher }),
    onSeek: (at, { sameMoment = false } = {}) =>
      void archive.seek(at, {
        clip: state.boundedClip,
        force: true,
        preservePrecision: true,
        restoring: sameMoment,
        sameMoment,
      }),
    onFrame,
    onReady,
    onTogglePlayback,
    onChooseSpeed,
    signal: lifetime.signal,
    ...playbackReports(archive, onPosition),
  });

  createdPlayer = archive.player;
  archive.player.setZoomMode(zoomMode?.() ?? (archive.presentation.fullscreen ? 'fullscreen' : 'page'));

  const { clipRange } = view;
  archive.exportStrip =
    clipRange &&
    archiveExport({
      range: clipRange,
      show: patch => view.updatePart('clip', patch),
      ...exportHost(archive),
    });
  view.update({
    actions: {
      player: archive.player.controls,
      clip: archive.exportStrip?.actions,
      menu: menu => archive.presentation.chooseMenu(menu),
      timeline: archive.presentation.toggleTimeline,
      fullscreen: archive.presentation.toggleFullscreen,
      later() {
        if (state.nextAt !== undefined) void archive.navigateTo(state.nextAt);
      },
      event: archive.events.choose,
    },
  });

  return {
    presentation: archive.presentation,
    seek: archive.seek,
    load: archive.load,
    readCached: archive.readCached,
    stop: archive.stop,
    release: archive.release,
    suspendForNative: archive.suspendForNative,
    setZoomMode: archive.player.setZoomMode,
    setLiveEventTime: archive.rail.setLiveReference,
    hold: archive.player.hold,
    catchUp: archive.player.catchUp,
    /** @param {boolean} value */
    set sharedClock(value) {
      archive.player.sharedClock = value;
    },
    follow: archive.player.follow,
    /** @param {boolean} value */
    setPlaying(value) {
      archive.player.intent = value;
      if (value) archive.player.resumePlayback();
    },
    /** @param {boolean | undefined} value */
    set sharedPlaying(value) {
      archive.player.sharedPlaying = value;
    },
    get playing() {
      return archive.player.intent;
    },
    get rates() {
      return archive.player.rates;
    },
    set rates(value) {
      archive.player.rates = value;
    },
    destroy() {
      if (lifetime.signal.aborted) return;
      archive.stop();
      archive.rail.dispose();
      archive.exportStrip?.dispose();
      archive.presentation.dispose();
      lifetime.abort();
    },
    /** @param {T | undefined} target */
    setCamera(target) {
      if (lifetime.signal.aborted) return;
      if (state.camera?.id !== target?.id) {
        archive.stop();
        archive.events.forget();
        state.camera = target;
        if (target) archive.player.sound = { ...archive.player.sound, enabled: savedCameraAudio() };
      }
      archive.events.setSupported(Boolean(target?.features?.eventMetadata));
    },
    /** @param {Clip} clip */
    selectClip(clip, at = clip.start) {
      state.selectionRevision++;
      archive.selectClip(clip, at, true, true);
    },
    get instant() {
      return archive.player.presentedInstant ?? state.presentedAt ?? archive.player.instant ?? state.requestedAt;
    },
    get data() {
      return state.data;
    },
    get selectedExportClip() {
      return archive.exportStrip?.clip;
    },
    set sound(value) {
      archive.player.sound = value;
    },
    get sound() {
      return archive.player.sound;
    },
  };
}
