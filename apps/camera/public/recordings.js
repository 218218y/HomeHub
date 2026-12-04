import { catalogNotice, checked } from './recording-player.js';
import { archiveController } from './archive-controller.js';
import { archiveHours, localInstants, localParts, localSeconds } from './archive-timeline.js';
import { claimArchive } from './archive-presence.js';
import * as runtime from './runtime.js';
import { bindNativeArchive } from './archive-native.js';

const { mount, nativeArchive } = runtime;
const element = selector => document.querySelector(selector);
const camera = element('#review-camera');
const date = element('#review-date');
const time = element('#review-time');
const occurrence = element('#review-occurrence');
const message = element('#review-message');
const position = element('#review-position');
const available = element('#review-available');
const hours = available.querySelector('.archive-timeline');
let instant;
let editedTime = false;
let restoreAt, lastPresentDay;
let cameras = new Map();
const catalogStatus = element('#review-catalog-notice');

const archive = archiveController(element('.review-video'), {
  claim: claimArchive,
  blocked: () => native.active(),
  emptyMessage: 'אין הקלטה במצלמה הזו ברגע שנבחר.',
  onCatalog(data, at) {
    catalogStatus.textContent = catalogNotice(data);
    if (!data.date) { available.hidden = true; return; }
    const midnight = localSeconds(data.date, '00:00:00');
    const selected = at ?? Math.max(midnight, data.clips[0]?.start ?? midnight);
    if (!editedTime && at === undefined) setInstant(selected);
    showHours(data.date, data.clips, selected);
  },
  onRequest(at) {
    lastPresentDay = undefined;
    setInstant(at);
    history.replaceState(null, '', '?' + new URLSearchParams({ camera: camera.value, at: String(Math.floor(at)) }));
  },
  onPosition(at) {
    const second = Math.floor(at);
    const local = localParts(second);
    if (!editedTime && lastPresentDay && lastPresentDay !== local.date) {
      setInstant(second);
      history.replaceState(null, '', '?' + new URLSearchParams({ camera: camera.value, at: String(second) }));
    }
    lastPresentDay = local.date;
    position.dateTime = new Date(second * 1000).toISOString();
    position.textContent = local.date + ' ' + local.time;
  },
});

const native = bindNativeArchive(document, {
  endpoint: nativeArchive,
  selection: () => ({ camera: cameras.get(camera.value)?.layoutId, at: Math.floor(archive.instant ?? instant) }),
  beforeOpen: at => archive.suspendForNative(at),
});

function showHours(day, clips, selected) {
  const entries = archiveHours(day, clips);
  available.hidden = !entries.some(hour => hour.clips.length);
  hours.replaceChildren(...entries.map(hour => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = hour.label;
    button.disabled = !hour.clips.length;
    if (hour.clips.some(entry => entry.clip.event)) button.dataset.event = '';
    button.setAttribute('aria-pressed', String(selected >= hour.start && selected < hour.end));
    if (!button.disabled) {
      const first = Math.min(...hour.clips.map(entry => entry.at));
      button.addEventListener('click', () => void archive.seek(first));
    }
    return button;
  }));
}

function setInstant(value) {
  instant = value;
  editedTime = false;
  const local = localParts(value);
  date.value = local.date;
  time.value = local.time;
  const choices = localInstants(local.date, local.time);
  element('#review-occurrence-field').hidden = choices.length < 2;
  occurrence.value = String(Math.max(0, choices.indexOf(value)));
  position.textContent = local.time;
}

function requestedInstant() {
  return localInstants(date.value, time.value)[Number(occurrence.value)];
}

element('#review-time-form').addEventListener('submit', event => {
  event.preventDefault();
  const requested = requestedInstant();
  if (requested > 0 && requested <= 0xffffffff) void archive.seek(requested);
  else message.textContent = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.';
});
for (const input of [date, time]) input.addEventListener('input', () => {
  editedTime = true;
  const ambiguous = localInstants(date.value, time.value).length > 1;
  element('#review-occurrence-field').hidden = !ambiguous;
  if (!ambiguous) occurrence.value = '0';
});
occurrence.addEventListener('change', () => { editedTime = true; });
camera.addEventListener('change', async () => {
  const target = cameras.get(camera.value);
  const requested = editedTime ? requestedInstant() : undefined;
  const at = requested > 0 && requested <= 0xffffffff ? requested : archive.instant ?? instant;
  archive.setCamera(target);
  await native.close();
  if (camera.value !== target?.id) return;
  native.enable(target.features.archiveLocalPilot === true);
  available.hidden = true;
  void archive.seek(at);
});
window.addEventListener('pagehide', () => {
  restoreAt = archive.instant;
  native.close();
  archive.presentation.close();
  archive.stop();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted || !camera.value) return;
  archive.presentation.open();
  if (restoreAt !== undefined) void archive.seek(restoreAt);
  else void archive.load();
});

async function load() {
  try {
    message.textContent = 'טוען מצלמות…';
    const catalog = await (await checked(fetch(mount + '/api/cameras', { signal: AbortSignal.timeout(8000) }))).json();
    if (!catalog.inventoryAvailable) {
      message.textContent = 'מנוע ההקלטות לא הצליח לקרוא את קטלוג המצלמות. אפשר לבדוק את מצב השירותים במסך המצלמות.';
      return;
    }
    const items = catalog.cameras.filter(item => item.features?.recordings);
    cameras = new Map(items.map(item => [item.id, item]));
    const groups = new Map();
    for (const item of items) {
      const option = new Option(item.alias || item.name.replaceAll('_', ' '), item.id);
      const room = item.room || '';
      if (!groups.has(room)) groups.set(room, []);
      groups.get(room).push(option);
    }
    camera.replaceChildren(...Array.from(groups).flatMap(([room, options]) => {
      if (groups.size === 1 && !room) return options;
      const group = document.createElement('optgroup');
      group.label = room || 'ללא חדר';
      group.append(...options);
      return group;
    }));
    if (!camera.options.length) { message.textContent = 'אין מצלמות זמינות עם גישה לכרטיס זיכרון.'; return; }
    const query = new URLSearchParams(location.search);
    if (items.some(item => item.id === query.get('camera'))) camera.value = query.get('camera');
    const target = cameras.get(camera.value);
    archive.setCamera(target);
    native.enable(target.features.archiveLocalPilot === true);
    const stored = Number(query.get('at'));
    const requested = Number.isSafeInteger(stored) && stored > 0 && stored <= 0xffffffff ? stored : undefined;
    setInstant(requested ?? Math.floor(Date.now() / 1000));
    camera.disabled = date.disabled = time.disabled = element('#review-show').disabled = false;
    message.textContent = '';
    if (requested !== undefined) void archive.seek(requested);
    else void archive.load();
  } catch (error) {
    message.textContent = error.message;
  }
}
void load();
