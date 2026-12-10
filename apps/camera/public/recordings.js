import { catalogNotice } from './camera-http.js';
import { createInventoryReader, initialRecordingSelection, recordingSelectionBlock } from './camera-inventory.js';
import { archiveController } from './archive-controller.js';
import { archiveHours, localInstants, localParts } from './archive-timeline.js';
import { claimArchives } from './archive-presence.js';
import * as runtime from './runtime.js';
import { bindNativeArchive } from './archive-native.js';

const { mount, nativeArchive } = runtime;
const element = selector => document.querySelector(selector);
const picker = element('#review-camera');
const date = element('#review-date');
const time = element('#review-time');
const occurrence = element('#review-occurrence');
const message = element('#review-selection-message');
const position = element('#review-position');
const available = element('#review-available');
const hours = available.querySelector('.archive-timeline');
const grid = element('.review-grid');
const template = element('#review-tile-template');
const transport = element('#review-transport');
const sidebar = element('#review-navigation');
const sidebarToggle = element('#review-sidebar-toggle');
const show = element('#review-show');
const refresh = element('#review-refresh');
const tiles = new Map();
const choices = new Map();
const claims = new Map();
const firstFrameWaitMs = 8000;
let instant, lastRequested, lastPresentDay, restoreAt, batch, singlePreferences, inventoryReady = false, editedTime = false;
let requestRevision = 0, nativeRelease, refreshing = false, inventoryLoading = false;
let pageActive = true;
const inventoryReader = createInventoryReader(mount);

const multi = () => tiles.size > 1;
const cameraName = camera => camera.alias || camera.name.replaceAll('_', ' ');
const validInstant = at => Number.isSafeInteger(at) && at > 0 && at <= 0xffffffff;
const requestedInstant = () => localInstants(date.value, time.value)[Number(occurrence.value)];

function positionText(at, withDate) {
  const local = localParts(Math.floor(at));
  return withDate ? local.date + ' ' + local.time : local.time;
}

function showPosition(target, at, withDate = true) {
  target.dateTime = new Date(Math.floor(at) * 1000).toISOString();
  target.textContent = positionText(at, withDate);
  target.hidden = false;
}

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

function writeLocation(at) {
  const params = new URLSearchParams();
  for (const id of tiles.keys()) params.append('camera', id);
  if (validInstant(at)) params.set('at', String(at));
  history.replaceState(null, '', '?' + params);
}

function showHours() {
  const day = instant && localParts(instant).date;
  const clips = [...tiles.values()].flatMap(tile => tile.catalog?.date === day ? tile.catalog.clips : []);
  available.hidden = !clips.length;
  if (!clips.length) { hours.replaceChildren(); return; }
  hours.replaceChildren(...archiveHours(day, clips).map(hour => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = hour.label;
    button.disabled = !hour.clips.length;
    if (hour.clips.some(entry => entry.clip.event)) button.dataset.event = '';
    button.setAttribute('aria-pressed', String(instant >= hour.start && instant < hour.end));
    if (!button.disabled) {
      const first = Math.min(...hour.clips.map(entry => entry.at));
      button.addEventListener('click', () => seekAll(first));
    }
    return button;
  }));
}

function claim(tile, group) {
  if (group) claims.set(tile, group);
  else claims.delete(tile);
  claimArchives(claims.values());
}

function addTile(camera) {
  const root = template.content.firstElementChild.cloneNode(true);
  const clock = root.querySelector('.review-tile-time');
  const heading = root.querySelector('h2');
  heading.id = 'review-' + camera.id;
  heading.textContent = cameraName(camera);
  heading.dir = 'auto';
  root.setAttribute('aria-labelledby', heading.id);
  const tile = { camera, root, clock };
  const archive = tile.archive = archiveController(root, {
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
      seekAll(at, { person, source: tile });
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
  });
  const native = tile.native = bindNativeArchive(root, {
    endpoint: nativeArchive,
    selection: () => ({ camera: camera.layoutId, at: Math.floor(archive.instant ?? instant) }),
    beforeOpen: at => archive.suspendForNative(at),
  });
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
  transport.hidden = !batch || !multi() || (!batch.pending.size && !batch.ready.size);
  const paused = batch?.paused;
  transport.querySelector('span').textContent = paused ? 'נגן הכול' : 'השהה הכול';
  transport.querySelector('use').setAttribute('href', mount + '/assets/icons.svg#' + (paused ? 'play' : 'pause'));
  for (const tile of tiles.values()) tile.archive.sharedPlaying = batch ? !paused : undefined;
}

function cancelBatch() {
  clearTimeout(batch?.deadline);
  clearInterval(batch?.clock);
  batch = undefined;
  paintTransport();
}

function updateClock(current) {
  const at = batchTime(current);
  showPosition(position, at);
  if (current.started === undefined || document.hidden) return;
  for (const tile of current.ready) tile.archive.catchUp(at);
}

function startBatch(current) {
  if (batch !== current || current.paused || !current.ready.size || current.started !== undefined) return;
  clearTimeout(current.deadline);
  current.started = performance.now();
  for (const tile of current.ready) tile.archive.hold(false);
  current.clock = setInterval(() => updateClock(current), 500);
}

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
    current.deadline = setTimeout(() => { current.expired = true; startBatch(current); }, firstFrameWaitMs);
  }
  if (!current.pending.size && !current.ready.size) cancelBatch();
  paintTransport();
}

async function seekAll(at, { force = false, refreshCatalog = false, paused = false, person, source } = {}) {
  if (!validInstant(at) || !tiles.size) return;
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
  await Promise.all([...tiles.values()].map(tile => {
    tile.clock.hidden = true;
    tile.archive.hold(shared);
    return tile.archive.seek(at, { force, refresh: refreshCatalog, resume: shared, person: tile === source ? person : undefined });
  }));
}

function togglePlayback() {
  if (!batch) return;
  const current = batch;
  current.paused = !current.paused;
  if (current.paused) {
    current.at = batchTime(current);
    current.started = undefined;
    clearInterval(current.clock);
    for (const tile of current.ready) tile.archive.hold(true);
    updateClock(current);
  } else if (!current.pending.size || current.expired) startBatch(current);
  paintTransport();
}
transport.addEventListener('click', togglePlayback);

function updateCatalogueSummary() {
  const first = tiles.values().next().value;
  element('#review-catalog-notice').textContent = !multi() && first?.catalog ? catalogNotice(first.catalog) : '';
  showHours();
}

function paintRefresh() {
  const busy = refreshing || inventoryLoading;
  refresh.disabled = busy || (inventoryReady && !tiles.size);
  if (busy) refresh.setAttribute('aria-busy', 'true');
  else refresh.removeAttribute('aria-busy');
  refresh.querySelector('span').textContent = busy ? 'מרענן הקלטות…' : 'רענן הקלטות';
}

async function refreshCatalogues() {
  if (refreshing || inventoryLoading) return;
  if (!inventoryReady) { await load(); return; }
  if (!tiles.size) return;
  if ([...tiles.values()].some(tile => tile.native.active())) {
    message.textContent = 'חזרו לנגן הדפדפן לפני רענון ההקלטות.';
    return;
  }
  refreshing = true;
  paintRefresh();
  try {
    const first = tiles.values().next().value;
    // A forced lookup uses the same reader lifecycle as a regular seek. Never
    // run a second SD reader alongside playback, or reuse a buffered seek.
    if (validInstant(lastRequested)) {
      const at = editedTime ? requestedInstant() : Math.floor(batchTime() ?? first.archive.instant ?? lastRequested);
      if (!validInstant(at)) { message.textContent = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.'; return; }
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
    paintRefresh();
  }
}
refresh.addEventListener('click', () => void refreshCatalogues());

function updatePicker() {
  const selected = [...tiles.values()].map(tile => tile.camera);
  element('#review-camera-count').textContent = tiles.size ? String(tiles.size) + ' נבחרו' : 'בחרו מצלמות';
  for (const [id, { camera, input, label }] of choices) {
    input.checked = tiles.has(id);
    const blocked = recordingSelectionBlock(selected, camera);
    input.disabled = !input.checked && blocked !== undefined;
    label.title = blocked === 'physical' ? 'אפשר לצפות בעדשה אחת מכל מצלמה פיזית' : blocked === 'limit' ? 'אפשר לבחור עד ארבע מצלמות' : '';
  }
  date.disabled = time.disabled = show.disabled = !tiles.size;
  grid.dataset.multiple = String(multi());
  paintRefresh();
}

function changeSelection(camera, checked) {
  const selected = [...tiles.values()].map(tile => tile.camera);
  if (!pageActive || (checked ? recordingSelectionBlock(selected, camera) !== undefined : !tiles.has(camera.id))) {
    updatePicker();
    return;
  }
  requestRevision++;
  const before = tiles.values().next().value;
  const wasMulti = multi();
  const at = editedTime ? requestedInstant() : Math.floor(batchTime() ?? before?.archive.instant ?? lastRequested ?? instant);
  const releases = [nativeRelease];
  if (checked) addTile(camera);
  else {
    const tile = tiles.get(camera.id);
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
    tile.native.enable(!multi() && tile.camera.features.archiveLocalPilot === true);
  }
  if (releases.some(Boolean)) {
    const pending = nativeRelease = Promise.all(releases);
    void pending.finally(() => { if (nativeRelease === pending) nativeRelease = undefined; });
  }
  updatePicker();
  updateCatalogueSummary();
  writeLocation(lastRequested);
  paintTransport();
  if (checked && validInstant(lastRequested)) {
    void seekAll(at, { force: !wasMulti && multi() });
  }
}

sidebarToggle.addEventListener('click', () => {
  sidebar.hidden = !sidebar.hidden;
  const label = sidebar.hidden ? 'פתח סרגל בחירה' : 'קפל סרגל בחירה';
  sidebarToggle.setAttribute('aria-expanded', String(!sidebar.hidden));
  sidebarToggle.title = label;
  sidebarToggle.querySelector('span').textContent = label;
});

element('#review-time-form').addEventListener('submit', event => {
  event.preventDefault();
  const requested = requestedInstant();
  if (!validInstant(requested)) { message.textContent = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.'; return; }
  message.textContent = '';
  seekAll(requested);
});
for (const input of [date, time]) input.addEventListener('input', () => {
  editedTime = true;
  const ambiguous = localInstants(date.value, time.value).length > 1;
  element('#review-occurrence-field').hidden = !ambiguous;
  if (!ambiguous) occurrence.value = '0';
});
occurrence.addEventListener('change', () => { editedTime = true; });

window.addEventListener('pagehide', () => {
  pageActive = false;
  inventoryReader.cancel();
  requestRevision++;
  const first = tiles.values().next().value;
  restoreAt = Math.floor(batchTime() ?? first?.archive.instant);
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
  if (!inventoryReady) { void load(); return; }
  if (!tiles.size) return;
  for (const tile of tiles.values()) tile.archive.presentation.open();
  if (validInstant(restoreAt)) seekAll(restoreAt);
  else if (!multi()) void tiles.values().next().value.archive.load();
});

async function load() {
  if (inventoryLoading || inventoryReady || !pageActive) return;
  inventoryLoading = true;
  paintRefresh();
  let cancelled = false;
  try {
    message.textContent = 'טוען מצלמות…';
    cancelled = await inventoryReader.read(8000, catalog => {
      if (!catalog.inventoryAvailable) {
        message.textContent = 'מנוע ההקלטות לא הצליח לקרוא את קטלוג המצלמות. אפשר לבדוק את מצב השירותים במסך המצלמות.';
        return;
      }
      const items = catalog.cameras.filter(item => item.features?.recordings);
      if (!items.length) { message.textContent = 'אין מצלמות זמינות עם גישה לכרטיס זיכרון.'; return; }
      const rooms = new Map();
      for (const camera of items) {
        const room = camera.room || '';
        if (!rooms.has(room)) rooms.set(room, []);
        rooms.get(room).push(camera);
      }
      for (const [room, cameras] of rooms) {
        const fieldset = document.createElement('fieldset');
        const legend = document.createElement('legend');
        legend.textContent = room || (rooms.size > 1 ? 'ללא חדר' : 'מצלמות זמינות');
        fieldset.append(legend);
        for (const camera of cameras) {
          const label = document.createElement('label');
          const input = document.createElement('input');
          input.type = 'checkbox';
          input.value = camera.id;
          const name = document.createElement('span');
          name.textContent = cameraName(camera);
          name.dir = 'auto';
          label.append(input, name);
          fieldset.append(label);
          choices.set(camera.id, { camera, input, label });
          input.addEventListener('change', () => changeSelection(camera, input.checked));
        }
        picker.append(fieldset);
      }
      const query = new URLSearchParams(location.search);
      for (const camera of initialRecordingSelection(items, query.getAll('camera'))) addTile(camera);
      for (const tile of tiles.values()) {
        tile.archive.sharedRate = multi();
        tile.native.enable(!multi() && tile.camera.features.archiveLocalPilot === true);
      }
      const requested = Number(query.get('at'));
      setInstant(validInstant(requested) ? requested : Math.floor(Date.now() / 1000));
      updatePicker();
      inventoryReady = true;
      message.textContent = '';
      if (validInstant(requested)) seekAll(requested);
      else if (!multi()) void tiles.values().next().value.archive.load();
    }) === 'cancelled';
  } catch (error) {
    message.textContent = error.message;
  } finally {
    inventoryLoading = false;
    paintRefresh();
    if (cancelled && pageActive) void load();
  }
}
void load();
