import { mount } from './runtime.js';
import { archiveRequests } from './archive-requests.js';
import { archiveEvents } from './archive-events.js';
import { neighbourDays } from './archive-neighbours.js';
import { archiveTimeline, localParts, localInstants } from './archive-timeline.js';
import { archivePresentation } from './archive-presentation.js';
import { mountArchiveTimeline } from './camera-shell.js';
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
 * @param {HTMLElement} workspace
 * @param {{
 *   active?: boolean, externalFullscreen?: boolean, zoomMode?: () => 'page' | 'focus' | 'fullscreen' | undefined,
 *   claim?: (group: string | undefined) => void, blocked?: () => boolean,
 *   liveOwner?: (target: T) => string | undefined, releaseLive?: (target: T) => void,
 *   beforeRead?: (signal: AbortSignal, purpose?: 'catalog' | 'continue') => unknown,
 *   onCatalog?: (catalog: Catalog, at?: number) => void, onRequest?: (at: number) => void,
 *   onPosition?: (at: number) => void, onFrame?: () => void, onReady?: () => void, onUnavailable?: () => void,
 *   onReadOutcome?: (outcome: 'catalog' | 'catalog-error' | 'gap' | 'ended' | 'error') => void,
 *   onNavigate?: (at: number, options: {person?: number | undefined}) => boolean,
 *   onTogglePlayback?: () => void, sharedInstant?: () => number | undefined, emptyMessage?: string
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
    sharedInstant = () => undefined,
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
  const state = /** @type {import('./archive-parts.js').ArchiveState<T>} */ (archiveState());
  // The parts call each other, so they share one object and each adds what it offers.
  const archive = /** @type {import('./archive-parts.js').Archive<T>} */ ({
    state,
    status,
    gap,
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
  archive.events = archiveEvents(workspace, {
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
      Boolean(
        archive.events.supported &&
        state.camera?.features?.eventMetadata &&
        timelineVisible &&
        !document.hidden &&
        !archive.events.busy,
      ),
    show: days => archive.rail.setNeighbours(days),
  });

  archive.presentation = archivePresentation(workspace, {
    onFullscreenChange: full => createdPlayer?.setZoomMode(zoomMode?.() ?? (full ? 'fullscreen' : 'page')),
    initiallyActive: active,
    externalFullscreen,
    onTimelineVisibility: visible => {
      timelineVisible = visible;
      if (visible) {
        archive.events.schedule();
        archive.neighbours.want(nearbyDays);
      } else archive.events.pause();
    },
  });
  archive.rail = archiveTimeline(element('.archive-day-rail'), {
    createView: mountArchiveTimeline,
    controlsRoot: externalFullscreen ? element('.camera-archive-actions') : element('.archive-day-rail'),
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
      const loaded = await (beforeRead && screen.hidden
        ? archive.readCached({ date: day })
        : archive.load({ date: day }));
      if (!lifetime.signal.aborted && loaded?.date === day)
        archive.setNotice('השעה שנבחרה אינה קיימת בתאריך הזה. בחרו שעה בציר.', true);
    },
  });

  archive.player = recordingPlayer({
    screen,
    controls: element('.recording-controls'),
    status: element('.archive-player-status'),
    iconBase: mount,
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
    signal: lifetime.signal,
    ...playbackReports(archive, onPosition),
  });

  createdPlayer = archive.player;
  archive.player.setZoomMode(zoomMode?.() ?? (archive.presentation.fullscreen ? 'fullscreen' : 'page'));

  archive.exportStrip = optional('.archive-export') && archiveExport(workspace, exportHost(archive));
  gap.addEventListener(
    'click',
    () => {
      if (state.nextAt !== undefined) void archive.navigateTo(state.nextAt);
    },
    { signal: lifetime.signal },
  );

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
    set sharedRate(value) {
      archive.player.sharedRate = value;
    },
    /** @param {boolean | undefined} value */
    set sharedPlaying(value) {
      archive.player.sharedPlaying = value;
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
      archive.events.dispose();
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
