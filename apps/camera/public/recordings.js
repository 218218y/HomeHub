// Only the sidebar starts a shared clock. Each tile can leave it without moving its neighbours.
import { archiveController } from './archive-controller.js';
import { bindNativeArchive } from './archive-native.js';
import { claimArchives } from './archive-presence.js';
import { archiveHours, localInstants, localParts } from './archive-timeline.js';
import { emptyWorkspace } from './archive-view.js';
import { catalogNotice } from './camera-http.js';
import { createInventoryReader, initialRecordingSelection, recordingSelectionBlock } from './camera-inventory.js';
import { mayControl } from './camera-role.js';
import { mountRecordingsPage, mountReviewTile } from './camera-shell.js';
import * as runtime from './runtime.js';

/**
 * @typedef {import('./camera-inventory.js').CameraRow} CameraRow
 * @typedef {{
 *   camera: CameraRow, view: ReturnType<typeof mountReviewTile>, catalog?: import('./archive-contracts.js').Catalog,
 *   archive: ReturnType<typeof archiveController<CameraRow>>, native: ReturnType<typeof bindNativeArchive>
 * }} Tile
 * @typedef {{
 *   at: number, pending: Set<Tile>, ready: Set<Tile>, independent: Set<Tile>, paused: boolean, started?: number | undefined, expired?: boolean,
 *   deadline?: ReturnType<typeof setTimeout>, clock?: ReturnType<typeof setInterval> | undefined
 * }} Batch Recordings of several cameras that play together, and the time they share.
 */

const { mount, nativeArchive } = runtime;
const invalidTime = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.';
/** @type {Map<string, Tile>} */
const tiles = new Map();
/** @type {Map<string, CameraRow>} */
const choices = new Map();
/** @type {Map<Tile, string>} */
const claims = new Map();
const firstFrameWaitMs = 8000;
/** @type {number | undefined} */
let instant;
/** @type {number | undefined} */
let lastRequested;
/** @type {string | undefined} */
let lastPresentDay;
/** @type {{at: number, paused: boolean, separate: Map<Tile, {at: number, playing: boolean}>} | undefined} */
let restore;
/** @type {Batch | undefined} */
let batch;
/** The speeds of a camera that joins. Its continuous speed is the one that all the cameras share. */
let rates = { continuous: 1, clip: 1 };
/** Cameras that were given a speed of their own. @type {Set<Tile>} */
const ownSpeed = new Set();
let inventoryReady = false;
let sidebar = true;
/** The person changed the fields of the time, and did not send them yet. */
let editedTime = false;
let writtenTimes = 0;
let requestRevision = 0;
/** @type {Promise<unknown> | undefined} */
let nativeRelease;
let refreshing = false;
let inventoryLoading = false;
let pageActive = true;
const inventoryReader = createInventoryReader(mount);

const multi = () => tiles.size > 1;
/** @param {CameraRow} camera */
const cameraName = camera => camera.alias || camera.name.replaceAll('_', ' ');
/** @param {number | undefined} at @returns {at is number} */
const validInstant = at => at !== undefined && Number.isSafeInteger(at) && at > 0 && at <= 0xffffffff;
const page = mountRecordingsPage(/** @type {HTMLElement} */ (document.getElementById('recordings-page')), {
  camera(id, checked) {
    const camera = choices.get(id);
    if (camera) changeSelection(camera, checked);
  },
  edit() {
    editedTime = true;
    page.update({ twice: fieldInstants().length > 1 });
  },
  show() {
    const requested = requestedInstant();
    const valid = validInstant(requested);
    say(valid ? '' : invalidTime);
    if (valid) void seekAll(requested);
  },
  seek: at => void seekAll(at),
  togglePlayback,
  chooseSpeed,
  refresh: () => void refreshCatalogues(),
  toggleSidebar() {
    sidebar = !sidebar;
    page.update({ sidebar });
  },
});

/** @param {string} message */
const say = message => page.update({ message });

/** The times that the fields can mean. An hour that comes twice has two. */
function fieldInstants() {
  const { date, time } = page.fields();
  return localInstants(date, time);
}

function requestedInstant() {
  const instants = fieldInstants();
  return instants[instants.length > 1 ? page.fields().occurrence : 0];
}

/** @param {number} at */
function moment(at, withDate = true) {
  const second = Math.floor(at);
  const { date, time } = localParts(second);
  return { iso: new Date(second * 1000).toISOString(), text: withDate ? date + ' ' + time : time };
}

/** @param {number} value */
function setInstant(value) {
  instant = value;
  editedTime = false;
  const { date, time } = localParts(value);
  const instants = localInstants(date, time);
  page.update({
    chosen: { revision: ++writtenTimes, date, time, occurrence: Math.max(0, instants.indexOf(value)) },
    twice: instants.length > 1,
    position: moment(value, false),
  });
}

/** @param {number | undefined} at */
function writeLocation(at) {
  const params = new URLSearchParams();
  for (const id of tiles.keys()) params.append('camera', id);
  if (validInstant(at)) params.set('at', String(at));
  history.replaceState(null, '', '?' + params);
}

function showHours() {
  const at = instant;
  const day = at ? localParts(at).date : undefined;
  const clips = [...tiles.values()].flatMap(tile => (tile.catalog?.date === day && tile.catalog?.clips) || []);
  page.update({
    hours:
      at && day && clips.length
        ? archiveHours(day, clips).map(hour => ({
            start: hour.start,
            label: hour.label,
            availableAt: hour.clips.length ? Math.min(...hour.clips.map(entry => entry.at)) : undefined,
            event: hour.clips.some(entry => entry.clip.event),
            selected: at >= hour.start && at < hour.end,
          }))
        : [],
  });
}

/** @param {Tile} tile @param {string | undefined} group */
function claim(tile, group) {
  if (group) claims.set(tile, group);
  else claims.delete(tile);
  claimArchives([...claims.values()]);
}

/** @param {CameraRow} camera */
function addTile(camera) {
  const view = mountReviewTile(page.grid, { id: camera.id, name: cameraName(camera) }, emptyWorkspace);
  // The reader and the native player are bound below; both report back to this tile.
  const tile = /** @type {Tile} */ ({ camera, view });
  /** @type {Tile['archive']} */
  const archive = archiveController(view, {
    mount,
    recordAudio: mayControl(mount) ? () => true : undefined,
    claim: group => claim(tile, group),
    blocked: () => native.active(),
    emptyMessage: 'אין הקלטה במצלמה הזו ברגע שנבחר.',
    onCatalog(data, at) {
      tile.catalog = data;
      if (tiles.get(camera.id) !== tile) return;
      if (!multi() && !validInstant(lastRequested) && data.date && !editedTime && !refreshing && at === undefined) {
        const midnight = localInstants(data.date, '00:00:00')[0];
        const initial = data.clips[0]?.start ?? midnight;
        if (validInstant(initial)) setInstant(initial);
      }
      updateCatalogueSummary();
    },
    onNavigate() {
      detach(tile);
      return false;
    },
    onRequest(at) {
      if (multi()) {
        paintToolbar();
        return;
      }
      requestRevision++;
      lastPresentDay = undefined;
      lastRequested = Math.floor(at);
      setInstant(lastRequested);
      writeLocation(lastRequested);
      showHours();
    },
    onPosition(at) {
      view.showClock(moment(at, false));
      if (multi()) return;
      const second = Math.floor(at);
      const local = localParts(second);
      if (!editedTime && lastPresentDay && lastPresentDay !== local.date) {
        setInstant(second);
        writeLocation(second);
      }
      lastPresentDay = local.date;
      page.update({ position: moment(second) });
    },
    onReady() {
      settleTile(tile, true);
      paintToolbar();
    },
    onUnavailable() {
      settleTile(tile, false);
      paintToolbar();
    },
    onTogglePlayback: () => {
      detach(tile);
      queueMicrotask(paintToolbar);
    },
    onChooseSpeed() {
      if (!multi()) {
        rates = archive.rates;
        return;
      }
      if (archive.rates.continuous === rates.continuous) ownSpeed.delete(tile);
      else ownSpeed.add(tile);
      detach(tile);
    },
    sharedInstant: () => (batch && !batch.independent.has(tile) ? batchTime() : undefined),
  });
  tile.archive = archive;
  const native = bindNativeArchive({
    show: patch => view.updatePart('native', patch),
    endpoint: nativeArchive,
    selection: () => ({ camera: camera.layoutId, at: Math.floor(archive.instant ?? instant ?? NaN) }),
    beforeOpen: at => archive.suspendForNative(at),
  });
  tile.native = native;
  view.update({ nativeActions: native.actions });
  archive.setCamera(camera);
  archive.rates = rates;
  tiles.set(camera.id, tile);
}

// Release the start barrier and drift correction together. The player then handles
// the original gesture, including its own date, person marker and playback intent.
/** @param {Tile} tile */
function detach(tile) {
  const current = batch;
  if (!current || current.independent.has(tile)) return;
  current.pending.delete(tile);
  current.ready.delete(tile);
  current.independent.add(tile);
  tile.archive.sharedPlaying = undefined;
  tile.archive.setPlaying(!current.paused);
  tile.archive.hold(false);
  if (!current.pending.size) startBatch(current);
  if (!current.pending.size && !current.ready.size) {
    clearInterval(current.clock);
    current.clock = undefined;
  }
  paintToolbar();
}

function batchTime(current = batch) {
  if (!current) return undefined;
  return (
    current.at + (current.started === undefined ? 0 : ((performance.now() - current.started) / 1000) * rates.continuous)
  );
}

/**
 * The time that the pictures reached. A card can be slower than the fast speed that was asked for, and then the clock
 * is ahead of every camera.
 */
function seenTime(current = batch) {
  const at = batchTime(current);
  if (at === undefined || rates.continuous <= 1) return at;
  const seen = [...(current?.ready ?? [])].map(tile => tile.archive.instant ?? NaN).filter(Number.isFinite);
  return seen.length ? Math.min(at, Math.max(...seen)) : at;
}

function paintTransport() {
  paintToolbar();
  for (const tile of tiles.values()) {
    tile.archive.sharedPlaying = batch && !batch.independent.has(tile) ? !batch.paused : undefined;
  }
}

function cancelBatch() {
  clearTimeout(batch?.deadline);
  clearInterval(batch?.clock);
  batch = undefined;
  paintTransport();
}

/** @param {Batch} current */
function updateClock(current) {
  const at = batchTime(current) ?? current.at;
  page.update({ position: moment(seenTime(current) ?? at) });
  if (current.started === undefined || document.hidden) return;
  for (const tile of current.ready) tile.archive.catchUp(at);
}

/** @param {Batch} current */
function startBatch(current) {
  if (batch !== current || current.paused || !current.ready.size || current.started !== undefined) return;
  clearTimeout(current.deadline);
  current.started = performance.now();
  for (const tile of current.ready) tile.archive.hold(false);
  current.clock = setInterval(() => updateClock(current), 500);
}

function independentPositions() {
  /** @type {Map<Tile, {at: number, playing: boolean}>} */
  const result = new Map();
  for (const tile of tiles.values()) {
    if (batch?.pending.has(tile) || batch?.ready.has(tile)) continue;
    const at = Math.floor(tile.archive.instant ?? NaN);
    if (validInstant(at)) result.set(tile, { at, playing: tile.archive.playing });
  }
  return result;
}

/** @param {Tile} tile @param {boolean} ready */
function settleTile(tile, ready) {
  const current = batch;
  if (!current || current.independent.has(tile) || tiles.get(tile.camera.id) !== tile) return;
  const pending = current.pending.delete(tile);
  if (ready && pending) {
    current.ready.add(tile);
    if (current.started !== undefined && !current.paused) {
      tile.archive.hold(false);
      current.clock ??= setInterval(() => updateClock(current), 500);
    }
  } else if (!ready) current.ready.delete(tile);
  if (!current.pending.size || current.expired) startBatch(current);
  else if (current.ready.size && current.deadline === undefined) {
    current.deadline = setTimeout(() => {
      current.expired = true;
      startBatch(current);
    }, firstFrameWaitMs);
  }
  if (!current.pending.size && !current.ready.size && !current.independent.size) cancelBatch();
  paintTransport();
}

/**
 * @param {number | undefined} at
 * @param {{
 *   force?: boolean, refreshCatalog?: boolean, paused?: boolean,
 *   separate?: Map<Tile, {at: number, playing: boolean}> | undefined
 * }} [options]
 */
async function seekAll(at, { force = false, refreshCatalog = false, paused = false, separate } = {}) {
  if (!pageActive || !validInstant(at) || !tiles.size) return;
  const revision = ++requestRevision;
  if (nativeRelease) await nativeRelease;
  if (revision !== requestRevision) return;
  cancelBatch();
  lastRequested = at;
  setInstant(at);
  writeLocation(at);
  showHours();
  const shared = multi();
  if (shared) {
    batch = {
      at,
      pending: new Set([...tiles.values()].filter(tile => !separate?.has(tile) && !ownSpeed.has(tile))),
      ready: new Set(),
      independent: new Set([...(separate?.keys() ?? []), ...ownSpeed]),
      paused,
    };
  }
  paintTransport();
  await Promise.all(
    [...tiles.values()].map(tile => {
      tile.view.showClock(undefined);
      const local = separate?.get(tile);
      if (local) tile.archive.setPlaying(local.playing);
      tile.archive.hold(batch?.pending.has(tile) === true);
      return tile.archive.seek(local?.at ?? at, {
        force,
        refresh: refreshCatalog,
        resume: shared && !local,
      });
    }),
  );
}

function togglePlayback() {
  if (!pageActive || !multi()) return;
  const paused = groupTransport() === 'playing';
  const current = batch;
  for (const tile of tiles.values()) {
    if (!current?.ready.has(tile) && !current?.pending.has(tile) && tile.archive.instant !== undefined) {
      tile.archive.setPlaying(!paused);
    }
  }
  if (!current) {
    paintToolbar();
    return;
  }
  current.paused = paused;
  if (current.paused) {
    current.at = seenTime(current) ?? current.at;
    current.started = undefined;
    clearInterval(current.clock);
    current.clock = undefined;
    for (const tile of current.ready) tile.archive.hold(true);
    updateClock(current);
  } else if (!current.pending.size || current.expired) startBatch(current);
  paintTransport();
}

/**
 * The speed of all the cameras, except those that have a speed of their own. They stay on one clock, and go on together
 * once each of them shows a picture at the new speed.
 * @param {number} rate
 */
function chooseSpeed(rate) {
  if (!pageActive || !multi() || rate === rates.continuous) return;
  const current = batch;
  const at = seenTime(current);
  rates = { ...rates, continuous: rate };
  for (const tile of ownSpeed) if (tile.archive.rates.continuous === rate) ownSpeed.delete(tile);
  if (current && at !== undefined) {
    clearTimeout(current.deadline);
    clearInterval(current.clock);
    Object.assign(current, { at, started: undefined, deadline: undefined, clock: undefined, expired: false });
    for (const tile of current.ready) tile.archive.hold(true);
  }
  for (const tile of tiles.values())
    if (!ownSpeed.has(tile) && tile.archive.follow(rate) && current?.ready.delete(tile)) current.pending.add(tile);
  if (current && !current.pending.size) startBatch(current);
  paintTransport();
}

function updateCatalogueSummary() {
  const first = tiles.values().next().value;
  page.update({ notice: !multi() && first?.catalog ? catalogNotice(first.catalog) : '' });
  showHours();
}

function groupTransport() {
  if (!multi()) return undefined;
  if (batch && (batch.pending.size || batch.ready.size) && !batch.paused) return 'playing';
  const players = [...tiles.values()].filter(tile => !batch?.ready.has(tile) && !batch?.pending.has(tile));
  if (players.some(tile => tile.archive.instant !== undefined && tile.archive.playing)) return 'playing';
  return batch || players.some(tile => tile.archive.instant !== undefined) ? 'paused' : undefined;
}

function paintToolbar() {
  const busy = refreshing || inventoryLoading;
  page.update({
    busy,
    refreshDisabled: busy || (inventoryReady && !tiles.size),
    transport: groupTransport(),
    speed: rates.continuous,
  });
}

async function refreshCatalogues() {
  if (!pageActive || refreshing || inventoryLoading) return;
  if (!inventoryReady) {
    await load();
    return;
  }
  if (!tiles.size) return;
  if ([...tiles.values()].some(tile => tile.native.active())) {
    say('חזרו לנגן הדפדפן לפני רענון ההקלטות.');
    return;
  }
  refreshing = true;
  paintToolbar();
  try {
    const first = tiles.values().next().value;
    // A forced lookup uses the same reader lifecycle as a regular seek. Never
    // run a second SD reader alongside playback, or reuse a buffered seek.
    const atBeforeRefresh = Math.floor(seenTime() ?? first?.archive.instant ?? lastRequested ?? NaN);
    if (validInstant(atBeforeRefresh)) {
      const at = editedTime ? requestedInstant() : atBeforeRefresh;
      if (!validInstant(at)) {
        say(invalidTime);
        return;
      }
      say('');
      await seekAll(at, {
        force: true,
        refreshCatalog: true,
        paused: batch?.paused ?? false,
        separate: editedTime ? undefined : independentPositions(),
      });
    } else {
      const day = page.fields().date;
      const selected = requestedInstant();
      if (validInstant(selected)) setInstant(selected);
      await Promise.all([...tiles.values()].map(tile => tile.archive.load({ date: day, refresh: true })));
    }
  } finally {
    refreshing = false;
    paintToolbar();
  }
}

function updatePicker() {
  const selected = [...tiles.values()].map(tile => tile.camera);
  /** @type {Map<string, {id: string, name: string, checked: boolean, unavailable: string | undefined}[]>} */
  const rooms = new Map();
  for (const [id, camera] of choices) {
    const room = camera.room || '';
    const members = rooms.get(room) ?? [];
    rooms.set(room, members);
    const unavailable =
      recordingSelectionBlock(selected, camera) === 'physical' ? 'אפשר לצפות בעדשה אחת מכל מצלמה פיזית' : undefined;
    members.push({ id, name: cameraName(camera), checked: tiles.has(id), unavailable });
  }
  page.update({
    rooms: [...rooms].map(([name, cameras]) => ({ name, cameras })),
    count: tiles.size,
    ...(!tiles.size && { position: undefined }),
  });
  paintToolbar();
}

/** @param {CameraRow} camera @param {boolean} checked */
function changeSelection(camera, checked) {
  const selected = [...tiles.values()].map(tile => tile.camera);
  if (!pageActive || (checked ? recordingSelectionBlock(selected, camera) !== undefined : !tiles.has(camera.id))) {
    updatePicker();
    return;
  }
  requestRevision++;
  const before = tiles.values().next().value;
  const at = Math.floor(seenTime() ?? before?.archive.instant ?? lastRequested ?? instant ?? NaN);
  /** @type {(Promise<unknown> | undefined)[]} */
  const releases = [nativeRelease];
  if (checked) addTile(camera);
  else {
    const tile = /** @type {Tile} */ (tiles.get(camera.id));
    releases.push(tile.native.close());
    tile.archive.destroy();
    tile.view.dispose();
    tiles.delete(camera.id);
    ownSpeed.delete(tile);
    batch?.pending.delete(tile);
    batch?.ready.delete(tile);
    batch?.independent.delete(tile);
  }
  if (!multi()) {
    const paused = batch?.paused;
    const independent = batch?.independent;
    cancelBatch();
    for (const tile of tiles.values()) {
      if (paused && !independent?.has(tile)) tile.archive.setPlaying(false);
      tile.archive.hold(false);
      rates = tile.archive.rates;
    }
    ownSpeed.clear();
  } else if (!checked && batch) {
    if (!batch.pending.size) startBatch(batch);
    if (!batch.pending.size && !batch.ready.size && !batch.independent.size) cancelBatch();
  }
  for (const tile of tiles.values()) {
    tile.archive.sharedClock = multi();
    if (multi() && tile.native.active()) releases.push(tile.native.close());
    tile.native.enable(!multi() && tile.camera.features?.archiveLocalPilot === true);
  }
  if (releases.some(Boolean)) {
    const pending = Promise.all(releases);
    nativeRelease = pending;
    void pending.finally(() => {
      if (nativeRelease === pending) nativeRelease = undefined;
    });
  }
  updatePicker();
  updateCatalogueSummary();
  writeLocation(lastRequested);
  paintTransport();
  if (!checked) return;
  const added = tiles.get(camera.id);
  const revision = requestRevision;
  if (nativeRelease) {
    void nativeRelease.then(() => {
      if (pageActive && requestRevision === revision && tiles.get(camera.id) === added) loadAdded();
    });
  } else loadAdded();

  function loadAdded() {
    if (!added) return;
    if (!validInstant(at) || editedTime || (!validInstant(lastRequested) && !before?.archive.instant && !batch)) {
      void added.archive.load({ ...(editedTime && { date: page.fields().date }), refresh: true });
    } else if (batch) {
      batch.pending.add(added);
      added.archive.sharedPlaying = !batch.paused;
      added.archive.hold(true);
      paintTransport();
      void added.archive.seek(at, { resume: true, refresh: true });
    } else {
      added.archive.setPlaying(before?.archive.playing ?? true);
      void added.archive.seek(at, { refresh: true });
    }
  }
}

window.addEventListener('pagehide', () => {
  pageActive = false;
  inventoryReader.cancel();
  requestRevision++;
  const first = tiles.values().next().value;
  restore = {
    at: Math.floor(seenTime() ?? first?.archive.instant ?? NaN),
    paused: batch?.paused ?? false,
    separate: independentPositions(),
  };
  cancelBatch();
  for (const tile of tiles.values()) {
    void tile.native.close();
    tile.archive.presentation.close();
    tile.archive.stop();
  }
});
window.addEventListener('pageshow', event => {
  pageActive = true;
  if (!event.persisted) return;
  if (!inventoryReady) {
    void load();
    return;
  }
  if (!tiles.size) return;
  for (const tile of tiles.values()) tile.archive.presentation.open();
  if (restore && validInstant(restore.at))
    void seekAll(restore.at, { paused: restore.paused, separate: restore.separate });
  else for (const tile of tiles.values()) void tile.archive.load({ date: page.fields().date, refresh: true });
});

async function load() {
  if (inventoryLoading || inventoryReady || !pageActive) return;
  inventoryLoading = true;
  paintToolbar();
  let cancelled = false;
  try {
    say('טוען מצלמות…');
    cancelled =
      (await inventoryReader.read(8000, catalog => {
        if (!catalog.inventoryAvailable) {
          say('מנוע ההקלטות לא הצליח לקרוא את קטלוג המצלמות. אפשר לבדוק את מצב השירותים במסך המצלמות.');
          return;
        }
        const items = catalog.cameras.filter(item => item.features?.recordings);
        if (!items.length) {
          say('אין מצלמות זמינות עם גישה לכרטיס זיכרון.');
          return;
        }
        for (const camera of items) choices.set(camera.id, camera);
        const query = new URLSearchParams(location.search);
        for (const camera of initialRecordingSelection(items, query.getAll('camera'))) addTile(camera);
        for (const tile of tiles.values()) {
          tile.archive.sharedClock = multi();
          tile.native.enable(!multi() && tile.camera.features?.archiveLocalPilot === true);
        }
        const requested = Number(query.get('at'));
        if (validInstant(requested)) lastRequested = requested;
        setInstant(lastRequested ?? Math.floor(Date.now() / 1000));
        inventoryReady = true;
        updatePicker();
        if (!tiles.size) page.update({ pickerOpen: true });
        say('');
        if (validInstant(requested)) void seekAll(requested);
        else for (const tile of tiles.values()) void tile.archive.load();
      })) === 'cancelled';
  } catch (error) {
    say(/** @type {Error} */ (error).message);
  } finally {
    inventoryLoading = false;
    paintToolbar();
    if (cancelled && pageActive) void load();
  }
}
void load();
