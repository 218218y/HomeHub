// The window of the recordings on the live page: the day, the hour and the recording that are chosen in it, beside the
// player that shows them.
import { archiveController } from './archive-controller.js';
import { bindNativeArchive } from './archive-native.js';
import { archiveHours, localSeconds } from './archive-timeline.js';
import { emptyWorkspace as initialWorkspace } from './archive-view.js';
import { catalogNotice } from './camera-http.js';
import { mountArchiveDialog, mountArchivePlayer } from './camera-shell.js';
import * as runtime from './runtime.js';

const { nativeArchive } = runtime;

const emptyWorkspace = { ...initialWorkspace, remote: Boolean(runtime.mount) };

/**
 * @typedef {import('./archive-contracts.js').Clip} Clip
 *
 * An hour of the shown day. A recording that began before the hour is watched from the beginning of the hour.
 * @typedef {{start: number, end: number, label: string, event: boolean, clips: {clip: Clip, at: number}[]}} Hour
 *
 * What is chosen beside the player.
 * @typedef {{
 *   camera: string, status: string, busy: boolean, day: string | undefined, days: readonly string[],
 *   eventDays: readonly string[], month: string | undefined, hours: readonly Hour[], hour: number | undefined,
 *   selected: number | undefined, eventsOnly: boolean, events: {any: boolean, earlier: boolean, later: boolean}
 * }} PickerView
 * `days` are the days with recordings, the newest first. `month` is the month that the open calendar shows. `hour` and
 * `selected` are the beginning of the chosen hour and of the chosen recording.
 *
 * @typedef {{
 *   close: () => void, cancel: () => void, calendar: () => void, month: (offset: number) => void,
 *   day: (day: string) => void, refresh: () => void, eventsOnly: () => void, hour: (start: number) => void,
 *   clip: (clip: Clip, at: number) => void, event: (direction: number) => void
 * }} PickerActions
 */

/** Before a camera is opened. @type {PickerView} */
const emptyPicker = {
  camera: '',
  status: '',
  busy: false,
  day: undefined,
  days: [],
  eventDays: [],
  month: undefined,
  hours: [],
  hour: undefined,
  selected: undefined,
  eventsOnly: false,
  events: { any: false, earlier: false, later: false },
};

/**
 * @template {import('./archive-controller.js').Target & {
 *   name: string, layoutId: string, owner: string, archivePaused?: boolean, timeline: HTMLElement
 * }} T
 * @param {HTMLElement} container
 * @param {{
 *   setCamera: (camera: T | undefined) => void, releaseLive: (camera: T) => void, recordAudio: () => boolean
 * }} host
 */
export function createArchive(container, { setCamera, releaseLive, recordAudio }) {
  /** @type {T | undefined} */
  let camera;
  /** @type {import('./archive-contracts.js').Catalog | undefined} */
  let catalog;
  let status = '';
  let busy = false;
  let eventsOnly = false;
  /** @type {string | undefined} */
  let month;
  /** @type {number | undefined} */
  let hour;
  /** @type {number | undefined} */
  let selected;
  let browseGeneration = 0;
  const view = mountArchiveDialog(container, emptyPicker, {
    close,
    cancel() {
      if (archive.presentation.fullscreen) archive.presentation.exitFullscreen();
      else if (month) closeCalendar();
      else close();
    },
    calendar() {
      month = month ? undefined : catalog?.date?.slice(0, 7);
      paint();
    },
    month(offset) {
      const [year, number] = (month ?? '').split('-').map(Number);
      if (!year || !number) return;
      month = new Date(Date.UTC(year, number - 1 + offset, 1)).toISOString().slice(0, 7);
      paint();
    },
    day(day) {
      if (month) closeCalendar();
      if (day !== catalog?.date) void loadDay(day);
    },
    refresh: () => void loadDay(catalog?.date ?? undefined, true),
    eventsOnly() {
      eventsOnly = !eventsOnly;
      chooseHour(hour);
      paint();
    },
    hour(start) {
      hour = start;
      paint();
    },
    clip(clip, at) {
      selected = clip.start;
      archive.selectClip(clip, at);
      paint();
    },
    event: selectEvent,
  });
  const workspace = mountArchivePlayer(view.player, emptyWorkspace);
  const archive = archiveController(workspace, {
    mount: runtime.mount,
    active: false,
    recordAudio,
    blocked: () => native.active(),
    claim: group => setCamera(group ? camera : undefined),
    liveOwner: target => (target.archivePaused ? target.owner : undefined),
    releaseLive,
    onCatalog(data, at) {
      catalog = data;
      status = catalogNotice(data);
      busy = false;
      if (!data.clips.some(clip => clip.event)) eventsOnly = false;
      if (at !== undefined) selected = archive.selectedExportClip?.start ?? data.match?.start;
      chooseHour(at ?? hour);
      paint();
    },
  });
  const native = bindNativeArchive({
    show: patch => workspace.updatePart('native', patch),
    endpoint: nativeArchive,
    selection: () => ({ camera: camera?.layoutId, at: Math.floor(archive.instant ?? selected ?? NaN) }),
    beforeOpen(at) {
      browseGeneration++;
      const restore = archive.suspendForNative(at);
      setCamera(camera);
      if (camera) releaseLive(camera);
      return restore;
    },
  });
  workspace.update({ nativeActions: native.actions });

  /** @returns {Hour[]} */
  function dayHours() {
    if (!catalog?.date || !catalog.clips.length) return [];
    return archiveHours(catalog.date, catalog.clips).map(({ clips, ...rest }) => ({
      ...rest,
      event: clips.some(({ clip }) => clip.event),
      clips: eventsOnly ? clips.filter(({ clip }) => clip.event) : clips,
    }));
  }

  /** The hour of this moment, or the last one that has recordings. @param {number | undefined} at */
  function chooseHour(at) {
    const available = dayHours().filter(({ clips }) => clips.length);
    const wanted = available.find(({ start, end }) => at !== undefined && at >= start && at < end);
    hour = (wanted ?? available.at(-1))?.start ?? hour;
  }

  function paint() {
    view.update({
      camera: camera?.name ?? '',
      status,
      busy,
      day: catalog?.date ?? undefined,
      days: catalog?.days ?? [],
      eventDays: catalog?.eventDays ?? [],
      month,
      hours: dayHours(),
      hour,
      selected,
      eventsOnly,
      events: {
        any: Boolean(catalog?.clips.some(clip => clip.event)),
        earlier: Boolean(adjacentEvent(-1)),
        later: Boolean(adjacentEvent(1)),
      },
    });
  }

  function closeCalendar() {
    month = undefined;
    paint();
    view.button('date').focus();
  }

  /** @param {number} direction @returns {{clip?: Clip, day?: string} | undefined} */
  function adjacentEvent(direction) {
    if (!catalog?.date) return;
    const { date, clips, days, eventDays } = catalog;
    const clip = (direction > 0 ? clips : clips.toReversed()).find(
      ({ event, start }) => event && (selected === undefined || direction * (start - selected) > 0),
    );
    if (clip) return { clip };
    const day = (direction > 0 ? days.toReversed() : days).find(
      day => eventDays.includes(day) && (direction > 0 ? day > date : day < date),
    );
    return day === undefined ? undefined : { day };
  }

  /** @param {number} direction */
  function selectEvent(direction) {
    const target = adjacentEvent(direction);
    if (target?.day) void loadDay(target.day, false, direction);
    else if (target?.clip && catalog?.date) {
      const { clip } = target;
      void archive.seek(Math.max(clip.start, localSeconds(catalog.date, '00:00:00') ?? 0), { clip });
    }
  }

  /** @param {string | undefined} [day] */
  async function loadDay(day, refresh = false, eventDirection = 0) {
    if (native.active()) return;
    const generation = ++browseGeneration;
    month = undefined;
    busy = true;
    paint();
    const data = await archive.load({ date: day, refresh });
    if (!camera || generation !== browseGeneration) return;
    busy = false;
    paint();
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
    if (view.dialog.open) view.dialog.close();
    setCamera(undefined);
    if (!previous.timeline.hidden) previous.timeline.focus({ preventScroll: true });
  }
  window.addEventListener('pagehide', close);

  return {
    get active() {
      return view.dialog.open;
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
      catalog = selected = undefined;
      status = '';
      eventsOnly = false;
      archive.setCamera(next);
      view.dialog.showModal();
      // Focus only when opening the dialog, never on initial iframe navigation.
      view.button('close').focus({ preventScroll: true });
      archive.presentation.open();
      void loadDay();
    },
  };
}
