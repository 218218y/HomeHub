import { catalogNotice } from './camera-http.js';
import { createInventoryReader, initialRecordingSelection, recordingSelectionBlock } from './camera-inventory.js';
import { archiveController } from './archive-controller.js';
import { archiveHours, localInstants, localParts } from './archive-timeline.js';
import { claimArchives } from './archive-presence.js';
import * as runtime from './runtime.js';
import { bindNativeArchive } from './archive-native.js';
import { mountReviewControls } from './camera-shell.js';

/**
 * @typedef {import('./camera-inventory.js').CameraRow} CameraRow
 * @typedef {{
 *   camera: CameraRow, root: HTMLElement, clock: HTMLTimeElement, catalog?: import('./archive-contracts.js').Catalog,
 *   archive: ReturnType<typeof archiveController<CameraRow>>, native: ReturnType<typeof bindNativeArchive>
 * }} Tile
 * @typedef {{
 *   at: number, pending: Set<Tile>, ready: Set<Tile>, paused: boolean, started?: number | undefined, expired?: boolean,
 *   deadline?: ReturnType<typeof setTimeout>, clock?: ReturnType<typeof setInterval>
 * }} Batch Recordings of several cameras that play together, and the time they share.
 */

const { mount, nativeArchive } = runtime;
/** @param {string} selector */
const element = selector => /** @type {HTMLElement} */ (document.querySelector(selector));
const date = /** @type {HTMLInputElement} */ (element('#review-date'));
const time = /** @type {HTMLInputElement} */ (element('#review-time'));
const occurrence = /** @type {HTMLSelectElement} */ (element('#review-occurrence'));
const message = element('#review-selection-message');
const position = /** @type {HTMLTimeElement} */ (element('#review-position'));
const available = element('#review-available');
const grid = element('.review-grid');
const template = /** @type {HTMLTemplateElement} */ (element('#review-tile-template'));
const sidebar = element('#review-navigation');
const show = /** @type {HTMLButtonElement} */ (element('#review-show'));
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
/** @type {{at: number, paused: boolean | undefined} | undefined} */
let restore;
/** @type {Batch | undefined} */
let batch;
/** @type {Pick<Tile['archive'], 'rates'> | undefined} */
let singlePreferences;
let inventoryReady = false;
let editedTime = false;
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
const requestedInstant = () => localInstants(date.value, time.value)[Number(occurrence.value)];
const review = mountReviewControls(
  {
    picker: element('#review-camera'),
    count: element('#review-camera-count'),
    hours: /** @type {HTMLElement} */ (available.querySelector('.archive-timeline')),
    toolbar: element('#review-toolbar'),
    icons: mount + '/assets/icons.svg',
  },
  {
    camera(id, checked) {
      const camera = choices.get(id);
      if (camera) changeSelection(camera, checked);
    },
    seek: at => void seekAll(at),
    togglePlayback,
    refresh: () => void refreshCatalogues(),
    toggleSidebar() {
      sidebar.hidden = !sidebar.hidden;
      paintToolbar();
    },
  },
);

/** @param {number} at @param {boolean} withDate */
function positionText(at, withDate) {
  const local = localParts(Math.floor(at));
  return withDate ? local.date + ' ' + local.time : local.time;
}

/** @param {HTMLTimeElement} target @param {number} at */
function showPosition(target, at, withDate = true) {
  target.dateTime = new Date(Math.floor(at) * 1000).toISOString();
  target.textContent = positionText(at, withDate);
  target.hidden = false;
}

/** @param {number} value */
function setInstant(value) {
  instant = value;
  editedTime = false;
  const local = localParts(value);
  date.value = local.date;
  time.value = local.time;
  const instants = localInstants(local.date, local.time);
  element('#review-occurrence-field').hidden = instants.length < 2;
  occurrence.value = String(Math.max(0, instants.indexOf(value)));
  showPosition(position, value, false);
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
  available.hidden = !clips.length;
  review.showHours(
    at && day && clips.length
      ? archiveHours(day, clips).map(hour => ({
          start: hour.start,
          label: hour.label,
          availableAt: hour.clips.length ? Math.min(...hour.clips.map(entry => entry.at)) : undefined,
          event: hour.clips.some(entry => entry.clip.event),
          selected: at >= hour.start && at < hour.end,
        }))
      : [],
  );
}

/** @param {Tile} tile @param {string | undefined} group */
function claim(tile, group) {
  if (group) claims.set(tile, group);
  else claims.delete(tile);
  claimArchives([...claims.values()]);
}

/** @param {CameraRow} camera */
function addTile(camera) {
  const content = /** @type {HTMLElement} */ (template.content.firstElementChild);
  const root = /** @type {HTMLElement} */ (content.cloneNode(true));
  const clock = /** @type {HTMLTimeElement} */ (root.querySelector('.review-tile-time'));
  const heading = /** @type {HTMLElement} */ (root.querySelector('h2'));
  heading.id = 'review-' + camera.id;
  heading.textContent = cameraName(camera);
  heading.dir = 'auto';
  root.setAttribute('aria-labelledby', heading.id);
  // The reader and the native player are bound below; both report back to this tile.
  const tile = /** @type {Tile} */ ({ camera, root, clock });
  /** @type {Tile['archive']} */
  const archive = archiveController(root, {
    claim: group => claim(tile, group),
    blocked: () => native.active(),
    emptyMessage: 'אין הקלטה במצלמה הזו ברגע שנבחר.',
    onCatalog(data, at) {
      tile.catalog = data;
      if (tiles.get(camera.id) !== tile) return;
      if (!multi() && data.date && !editedTime && !refreshing && at === undefined) {
        const midnight = localInstants(data.date, '00:00:00')[0];
        const initial = data.clips[0]?.start ?? midnight;
        if (validInstant(initial)) setInstant(initial);
      }
      updateCatalogueSummary();
    },
    onNavigate(at, { person } = {}) {
      if (!multi()) return false;
      void seekAll(at, { person, source: tile });
      return true;
    },
    onRequest(at) {
      if (multi()) return;
      requestRevision++;
      lastPresentDay = undefined;
      lastRequested = Math.floor(at);
      setInstant(lastRequested);
      writeLocation(lastRequested);
      showHours();
    },
    onPosition(at) {
      showPosition(clock, at, false);
      if (multi()) return;
      const second = Math.floor(at);
      const local = localParts(second);
      if (!editedTime && lastPresentDay && lastPresentDay !== local.date) {
        setInstant(second);
        writeLocation(second);
      }
      lastPresentDay = local.date;
      showPosition(position, second);
    },
    onReady: () => settleTile(tile, true),
    onUnavailable: () => settleTile(tile, false),
    onTogglePlayback: togglePlayback,
    sharedInstant: () => (multi() ? batchTime() : undefined),
  });
  tile.archive = archive;
  const native = bindNativeArchive(root, {
    endpoint: nativeArchive,
    selection: () => ({ camera: camera.layoutId, at: Math.floor(archive.instant ?? instant ?? NaN) }),
    beforeOpen: at => archive.suspendForNative(at),
  });
  tile.native = native;
  archive.setCamera(camera);
  if (!tiles.size && singlePreferences) {
    archive.rates = singlePreferences.rates;
  }
  tiles.set(camera.id, tile);
  grid.append(root);
}

function batchTime(current = batch) {
  if (!current) return undefined;
  return current.at + (current.started === undefined ? 0 : (performance.now() - current.started) / 1000);
}

function paintTransport() {
  paintToolbar();
  for (const tile of tiles.values()) tile.archive.sharedPlaying = batch ? !batch.paused : undefined;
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
  showPosition(position, at);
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

/** @param {Tile} tile @param {boolean} ready */
function settleTile(tile, ready) {
  const current = batch;
  if (!current || tiles.get(tile.camera.id) !== tile) return;
  const pending = current.pending.delete(tile);
  if (ready && pending) {
    current.ready.add(tile);
    if (current.started !== undefined) tile.archive.hold(false);
  } else if (!ready) current.ready.delete(tile);
  if (!current.pending.size || current.expired) startBatch(current);
  else if (current.ready.size && current.deadline === undefined) {
    current.deadline = setTimeout(() => {
      current.expired = true;
      startBatch(current);
    }, firstFrameWaitMs);
  }
  if (!current.pending.size && !current.ready.size) cancelBatch();
  paintTransport();
}

/**
 * @param {number | undefined} at
 * @param {{
 *   force?: boolean, refreshCatalog?: boolean, paused?: boolean | undefined, person?: number | undefined, source?: Tile
 * }} [options]
 */
async function seekAll(at, { force = false, refreshCatalog = false, paused = false, person, source } = {}) {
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
  if (shared) batch = { at, pending: new Set(tiles.values()), ready: new Set(), paused };
  paintTransport();
  await Promise.all(
    [...tiles.values()].map(tile => {
      tile.clock.hidden = true;
      tile.archive.hold(shared);
      return tile.archive.seek(at, {
        force,
        refresh: refreshCatalog,
        resume: shared,
        person: tile === source ? person : undefined,
      });
    }),
  );
}

function togglePlayback() {
  if (!pageActive || !batch) return;
  const current = batch;
  current.paused = !current.paused;
  if (current.paused) {
    current.at = batchTime(current) ?? current.at;
    current.started = undefined;
    clearInterval(current.clock);
    for (const tile of current.ready) tile.archive.hold(true);
    updateClock(current);
  } else if (!current.pending.size || current.expired) startBatch(current);
  paintTransport();
}

function updateCatalogueSummary() {
  const first = tiles.values().next().value;
  element('#review-catalog-notice').textContent = !multi() && first?.catalog ? catalogNotice(first.catalog) : '';
  showHours();
}

function paintToolbar() {
  const busy = refreshing || inventoryLoading;
  const transport =
    batch && multi() && (batch.pending.size || batch.ready.size) ? (batch.paused ? 'paused' : 'playing') : undefined;
  review.showToolbar({
    busy,
    refreshDisabled: busy || (inventoryReady && !tiles.size),
    transport,
    sidebar: !sidebar.hidden,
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
    message.textContent = 'חזרו לנגן הדפדפן לפני רענון ההקלטות.';
    return;
  }
  refreshing = true;
  paintToolbar();
  try {
    const first = tiles.values().next().value;
    // A forced lookup uses the same reader lifecycle as a regular seek. Never
    // run a second SD reader alongside playback, or reuse a buffered seek.
    if (validInstant(lastRequested)) {
      const at = editedTime ? requestedInstant() : Math.floor(batchTime() ?? first?.archive.instant ?? lastRequested);
      if (!validInstant(at)) {
        message.textContent = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.';
        return;
      }
      message.textContent = '';
      await seekAll(at, { force: true, refreshCatalog: true, paused: batch?.paused ?? false });
    } else {
      const day = date.value;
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
  /** @type {Map<string, Parameters<typeof review.showPicker>[0][number]['cameras']>} */
  const rooms = new Map();
  for (const [id, camera] of choices) {
    const room = camera.room || '';
    const members = rooms.get(room) ?? [];
    rooms.set(room, members);
    const blocked = recordingSelectionBlock(selected, camera);
    const unavailable =
      blocked === 'physical'
        ? 'אפשר לצפות בעדשה אחת מכל מצלמה פיזית'
        : blocked === 'limit'
          ? 'אפשר לבחור עד ארבע מצלמות'
          : undefined;
    members.push({ id, name: cameraName(camera), checked: tiles.has(id), unavailable });
  }
  review.showPicker(
    [...rooms].map(([name, cameras]) => ({ name, cameras })),
    tiles.size,
  );
  date.disabled = time.disabled = show.disabled = !tiles.size;
  grid.dataset.multiple = String(multi());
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
  const wasMulti = multi();
  const at = editedTime
    ? requestedInstant()
    : Math.floor(batchTime() ?? before?.archive.instant ?? lastRequested ?? instant ?? NaN);
  /** @type {(Promise<unknown> | undefined)[]} */
  const releases = [nativeRelease];
  if (checked) addTile(camera);
  else {
    const tile = /** @type {Tile} */ (tiles.get(camera.id));
    if (!wasMulti) singlePreferences = { rates: tile.archive.rates };
    releases.push(tile.native.close());
    tile.archive.destroy();
    tile.root.remove();
    tiles.delete(camera.id);
    batch?.pending.delete(tile);
    batch?.ready.delete(tile);
  }
  if (!multi()) {
    cancelBatch();
    for (const tile of tiles.values()) tile.archive.hold(false);
  } else if (!checked && batch) {
    if (!batch.pending.size) startBatch(batch);
    if (!batch.pending.size && !batch.ready.size) cancelBatch();
  }
  for (const tile of tiles.values()) {
    tile.archive.sharedRate = multi();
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
  if (checked && validInstant(lastRequested)) {
    void seekAll(at, { force: !wasMulti && multi() });
  }
}

element('#review-time-form').addEventListener('submit', event => {
  event.preventDefault();
  const requested = requestedInstant();
  if (!validInstant(requested)) {
    message.textContent = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.';
    return;
  }
  message.textContent = '';
  void seekAll(requested);
});
for (const input of [date, time])
  input.addEventListener('input', () => {
    editedTime = true;
    const ambiguous = localInstants(date.value, time.value).length > 1;
    element('#review-occurrence-field').hidden = !ambiguous;
    if (!ambiguous) occurrence.value = '0';
  });
occurrence.addEventListener('change', () => {
  editedTime = true;
});

window.addEventListener('pagehide', () => {
  pageActive = false;
  inventoryReader.cancel();
  requestRevision++;
  const first = tiles.values().next().value;
  restore = { at: Math.floor(batchTime() ?? first?.archive.instant ?? NaN), paused: batch?.paused };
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
  if (restore && validInstant(restore.at)) void seekAll(restore.at, { paused: restore.paused });
  else if (!multi()) void tiles.values().next().value?.archive.load();
});

async function load() {
  if (inventoryLoading || inventoryReady || !pageActive) return;
  inventoryLoading = true;
  paintToolbar();
  let cancelled = false;
  try {
    message.textContent = 'טוען מצלמות…';
    cancelled =
      (await inventoryReader.read(8000, catalog => {
        if (!catalog.inventoryAvailable) {
          message.textContent =
            'מנוע ההקלטות לא הצליח לקרוא את קטלוג המצלמות. אפשר לבדוק את מצב השירותים במסך המצלמות.';
          return;
        }
        const items = catalog.cameras.filter(item => item.features?.recordings);
        if (!items.length) {
          message.textContent = 'אין מצלמות זמינות עם גישה לכרטיס זיכרון.';
          return;
        }
        for (const camera of items) choices.set(camera.id, camera);
        const query = new URLSearchParams(location.search);
        for (const camera of initialRecordingSelection(items, query.getAll('camera'))) addTile(camera);
        for (const tile of tiles.values()) {
          tile.archive.sharedRate = multi();
          tile.native.enable(!multi() && tile.camera.features?.archiveLocalPilot === true);
        }
        const requested = Number(query.get('at'));
        setInstant(validInstant(requested) ? requested : Math.floor(Date.now() / 1000));
        updatePicker();
        inventoryReady = true;
        message.textContent = '';
        if (validInstant(requested)) void seekAll(requested);
        else if (!multi()) void tiles.values().next().value?.archive.load();
      })) === 'cancelled';
  } catch (error) {
    message.textContent = /** @type {Error} */ (error).message;
  } finally {
    inventoryLoading = false;
    paintToolbar();
    if (cancelled && pageActive) void load();
  }
}
void load();
