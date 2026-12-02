import { catalogNotice, checked, recordingConnection, recordingPlayer } from './recording-player.js';
import { adjacentClip, archiveTimeline, localInstants, localParts, localSeconds } from './archive-timeline.js';
import { claimArchive } from './archive-presence.js';
import { archivePresentation } from './archive-presentation.js';
import { mount } from './runtime.js';
import { bindNativeArchive } from './archive-native.js';

const element = selector => document.querySelector(selector);
const camera = element('#review-camera');
const date = element('#review-date');
const time = element('#review-time');
const occurrence = element('#review-occurrence');
const message = element('#review-message');
const position = element('#review-position');
const available = element('#review-available');
const hours = available.querySelector('.archive-timeline');
const gapNext = element('.archive-gap-next');
let request;
let instant;
let editedTime = false;
const connection = recordingConnection(claimArchive);
let directCameras = new Map();
let dayData;
let nativeCameras = new Map();
let gapDestination;

const presentation = archivePresentation(element('.review-video'));
const catalogStatus = element('#review-catalog-notice');

const rail = archiveTimeline(element('.archive-day-rail'), {
  onSeek: seek,
  onPreview(at) {
    presentation.preview(at, value => localParts(value).time);
  },
  onDate(day, hour) { void showAt(localSeconds(day, hour) ?? localSeconds(day, '00:00:00')); },
});

const player = recordingPlayer({
  screen: element('.archive-screen'), controls: element('.recording-controls'), status: element('.archive-player-status'),
  download: element('.archive-download'), downloadStatus: element('.archive-download-status'),
  onSeek: seek,
  onPosition(value) { position.textContent = localParts(Math.floor(value)).time; rail.position(value); },
  onEnded(end, gapStart) {
    if (gapStart !== undefined) {
      offerNext(end, gapStart);
      message.textContent = 'חסר סוף הקטע שהתקבל. אפשר להמשיך להקלטה הבאה.';
      return false;
    }
    const next = adjacentClip(dayData?.clips ?? [], end);
    if (next) {
      void showAt(Math.max(end, next.start));
      return true;
    }
    else if (dayData && localParts(end).date !== dayData.date) void showAt(end);
    else if (offerNext(dayData?.clips.find(clip => clip.start > end)?.start ?? dayData?.next?.start, end)) {
      message.textContent = 'הקטע הסתיים. יש פער עד ההקלטה הבאה.';
    } else if (dayData?.days?.some(day => day > dayData.date)) void showAt(end);
  },
});

const native = bindNativeArchive(document, {
  selection: () => ({ camera: nativeCameras.get(camera.value), at: Math.floor(player.instant ?? instant) }),
  beforeOpen() { request?.abort(); player.reset(); connection.close(); },
  resume: at => void showAt(at),
});

function offerNext(at, from) {
  gapDestination = at > from ? at : undefined;
  gapNext.hidden = gapDestination === undefined;
  return !gapNext.hidden;
}

gapNext.addEventListener('click', () => { if (gapDestination) void showAt(gapDestination); });

function showHours(clips, selected) {
  const entries = new Map();
  const midnight = localSeconds(localParts(selected).date, '00:00:00');
  for (const clip of clips) {
    const start = Math.max(clip.start, midnight);
    const hour = Number(localParts(start).time.slice(0, 2));
    if (!entries.has(hour)) entries.set(hour, { start, event: false });
    if (clip.event) entries.get(hour).event = true;
  }
  available.hidden = !entries.size;
  const current = Number(localParts(selected).time.slice(0, 2));
  hours.replaceChildren(...Array.from({ length: 24 }, (_, hour) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = String(hour).padStart(2, '0') + ':00';
    const entry = entries.get(hour);
    button.disabled = !entry;
    if (entry?.event) button.dataset.event = '';
    if (entry && current === hour) button.setAttribute('aria-pressed', 'true');
    if (entry) button.addEventListener('click', () => void showAt(entry.start));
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

function seek(at) {
  if (!player.seekBuffered(at)) void showAt(at);
  else {
    request?.abort();
    setInstant(Math.floor(at));
    rail.position(at);
    history.replaceState(null, '', '?' + new URLSearchParams({ camera: camera.value, at: String(instant) }));
  }
}

async function showAt(value) {
  if (native.active()) return;
  setInstant(Math.floor(value));
  const requested = instant;
  const id = camera.value;
  player.prepareSeek();
  gapNext.hidden = true;
  request?.abort();
  const controller = request = new AbortController();
  const state = new URLSearchParams({ camera: id, at: String(requested) });
  history.replaceState(null, '', '?' + state);
  catalogStatus.textContent = '';
  message.textContent = 'בודק הקלטות בשעה שנבחרה…';
  const path = mount + '/api/devices/' + id + '/archive';
  try {
    const reopen = directCameras.has(id) ? () => connection.open(id, directCameras.get(id), true) : undefined;
    let owner = reopen ? await connection.open(id, directCameras.get(id)) : undefined;
    controller.signal.throwIfAborted();
    const lookup = () => checked(fetch(path + '?at=' + requested + (owner ? '&view=' + owner : ''), { signal: controller.signal }));
    let response;
    try {
      response = await lookup();
    } catch (error) {
      if (error.code !== 'sessionExpired' || !reopen || controller.signal.aborted) throw error;
      owner = await reopen();
      response = await lookup();
    }
    const data = await response.json();
    if (request !== controller) return;
    dayData = data;
    catalogStatus.textContent = catalogNotice(data);
    rail.setDay({ ...data, date: data.date ?? localParts(requested).date, days: data.days ?? [] }, requested);
    showHours(data.clips, requested);
    if (!data.match) {
      player.reset();
      message.textContent = 'אין הקלטה במצלמה הזו ברגע שנבחר.';
      offerNext(data.next?.start, requested);
      return;
    }
    message.textContent = '';
    const playback = new URLSearchParams({ continuous: '1' });
    if (owner) playback.set('view', owner);
    void player.play(data.match, path + '/' + data.match.start + '?' + playback, requested - data.match.start, reopen);
  } catch (error) {
    if (request === controller && !controller.signal.aborted) message.textContent = error.message;
  }
}

async function previewDay() {
  const controller = request = new AbortController();
  try {
    const id = camera.value;
    const owner = directCameras.has(id) ? await connection.open(id, directCameras.get(id)) : undefined;
    const path = mount + '/api/devices/' + id + '/archive' + (owner ? '?view=' + owner : '');
    const result = await checked(fetch(path, { signal: controller.signal }));
    const data = await result.json();
    if (request !== controller) return;
    if (!data.date) {
      message.textContent = catalogNotice(data) || 'אין הקלטות זמינות בכרטיס.';
      return;
    }
    dayData = data;
    const start = localParts(instant).date === data.date ? instant : data.clips[0]?.start ?? localSeconds(data.date, '00:00:00');
    if (!editedTime) setInstant(start);
    rail.setDay(data, start);
    showHours(data.clips, start);
    catalogStatus.textContent = catalogNotice(data);
    message.textContent = '';
  } catch (error) {
    if (request === controller && !controller.signal.aborted) message.textContent = error.message;
  }
}

element('#review-time-form').addEventListener('submit', event => {
  event.preventDefault();
  const requested = requestedInstant();
  if (requested > 0 && requested <= 0xffffffff) void showAt(requested);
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
  await native.close();
  const requested = editedTime ? requestedInstant() : undefined;
  const at = requested > 0 && requested <= 0xffffffff ? requested : player.instant ?? instant;
  player.reset();
  rail.hide();
  dayData = undefined;
  native.enable(nativeCameras.has(camera.value));
  available.hidden = true;
  void showAt(at);
});
window.addEventListener('pagehide', () => { native.close(); presentation.close(); request?.abort(); player.reset(); connection.close(); });

async function load() {
  try {
    message.textContent = 'טוען מצלמות…';
    const [catalog, capabilities] = await Promise.all(['/api/cameras', '/api/device-capabilities'].map(async path =>
      (await checked(fetch(mount + path, { signal: AbortSignal.timeout(8000) }))).json()));
    if (capabilities.inventoryAvailable === false) {
      message.textContent = 'מנוע ההקלטות לא הצליח לקרוא את קטלוג המצלמות. אפשר לבדוק את מצב השירותים במסך המצלמות.';
      return;
    }
    const supported = new Set(capabilities.devices.filter(item => item.recordings).map(item => item.id));
    directCameras = new Map(capabilities.devices.filter(item => item.direct).map(item => [item.id, item.group]));
    const items = catalog.cameras.filter(item => supported.has(item.id));
    const pilot = new Set(capabilities.devices.filter(item => item.archiveLocalPilot === true).map(item => item.id));
    nativeCameras = new Map(items.filter(item => pilot.has(item.id)).map(item => [item.id, item.layoutId]));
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
    if (supported.has(query.get('camera'))) camera.value = query.get('camera');
    native.enable(nativeCameras.has(camera.value));
    const stored = Number(query.get('at'));
    const requested = Number.isSafeInteger(stored) && stored > 0 && stored <= 0xffffffff ? stored : undefined;
    setInstant(requested ?? Math.floor(Date.now() / 1000));
    camera.disabled = date.disabled = time.disabled = element('#review-show').disabled = false;
    message.textContent = '';
    if (requested !== undefined) void showAt(requested);
    else void previewDay();
  } catch (error) {
    message.textContent = error.message;
  }
}
void load();
