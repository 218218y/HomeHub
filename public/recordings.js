import { checked, recordingPlayer } from './recording-player.js';

const element = selector => document.querySelector(selector);
const camera = element('#review-camera');
const date = element('#review-date');
const time = element('#review-time');
const message = element('#review-message');
const position = element('#review-position');
const available = element('#review-available');
const hours = available.querySelector('.archive-timeline');
const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
let request;
let instant;
let editedTime = false;
let reviewConnection;
let directCameras = new Set();

function localParts(seconds) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(seconds * 1000)).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

function localSeconds(day, clock) {
  const wanted = clock.length === 5 ? clock + ':00' : clock;
  const wall = Date.parse(day + 'T' + wanted + 'Z');
  if (!Number.isFinite(wall)) return;
  // Sampling on both sides also covers the repeated or missing DST hour.
  const candidates = [-86400000, 0, 86400000].map(delta => {
    const sample = wall + delta;
    const local = localParts(sample / 1000);
    return (wall + sample - Date.parse(local.date + 'T' + local.time + 'Z')) / 1000;
  }).sort((a, b) => a - b);
  return candidates.find(candidate => {
    const local = localParts(candidate);
    return local.date === day && local.time === wanted;
  });
}

const player = recordingPlayer({
  screen: element('.archive-screen'), controls: element('.recording-controls'), status: element('.archive-player-status'),
  download: element('.archive-download'),
  onPosition(value) { position.textContent = localParts(Math.floor(value)).time; },
});

function showHours(clips, selected) {
  const entries = new Map();
  for (const clip of clips) {
    const hour = Number(localParts(clip.start).time.slice(0, 2));
    if (!entries.has(hour)) entries.set(hour, { start: clip.start, event: false });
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
  position.textContent = local.time;
}

function closeConnection() {
  reviewConnection?.controller.abort();
  reviewConnection = undefined;
}

async function openConnection(id) {
  if (!directCameras.has(id)) return;
  if (reviewConnection?.id === id) return reviewConnection.ready;
  closeConnection();
  const controller = new AbortController();
  const owner = crypto.randomUUID();
  const state = reviewConnection = { id, controller, owner };
  state.ready = (async () => {
    try {
      const result = await fetch('/api/devices/' + id + '/session?view=' + owner + '&mode=archive', { signal: controller.signal });
      if (!result.ok) throw new Error('Review session unavailable');
      void result.text().catch(() => {}).finally(() => {
        if (reviewConnection === state) reviewConnection = undefined;
      });
      return owner;
    } catch {
      if (reviewConnection === state) closeConnection();
      return undefined;
    }
  })();
  return state.ready;
}

async function showAt(value) {
  setInstant(Math.floor(value));
  const requested = instant;
  const id = camera.value;
  player.reset();
  if (reviewConnection?.id !== id) closeConnection();
  available.hidden = true;
  request?.abort();
  const controller = request = new AbortController();
  const state = new URLSearchParams({ camera: id, at: String(requested) });
  history.replaceState(null, '', '?' + state);
  message.textContent = 'בודק הקלטות בשעה שנבחרה…';
  const path = '/api/devices/' + id + '/archive';
  try {
    const query = '?at=' + requested + (reviewConnection ? '&view=' + reviewConnection.owner : '');
    const data = await (await checked(fetch(path + query, { signal: controller.signal }))).json();
    if (request !== controller) return;
    showHours(data.clips, requested);
    if (!data.match) {
      message.textContent = 'אין הקלטה במצלמה הזו ברגע שנבחר.';
      return;
    }
    message.textContent = 'פותח את ההקלטה…';
    const owner = await openConnection(id);
    if (request !== controller) return;
    message.textContent = '';
    void player.play(data.match, path + '/' + data.match.start + (owner ? '?view=' + owner : ''), requested - data.match.start);
  } catch (error) {
    if (request === controller && !controller.signal.aborted) message.textContent = error.message;
  }
}

element('#review-time-form').addEventListener('submit', event => {
  event.preventDefault();
  const requested = localSeconds(date.value, time.value);
  if (requested > 0 && requested <= 0xffffffff) void showAt(requested);
  else message.textContent = 'בחרו תאריך ושעה תקינים לפי שעון ישראל.';
});
for (const input of [date, time]) input.addEventListener('input', () => { editedTime = true; });
camera.addEventListener('change', () => {
  const requested = editedTime ? localSeconds(date.value, time.value) : undefined;
  void showAt(requested > 0 && requested <= 0xffffffff ? requested : player.instant ?? instant);
});
window.addEventListener('pagehide', () => { request?.abort(); player.reset(); closeConnection(); });

async function load() {
  try {
    message.textContent = 'טוען מצלמות…';
    const [catalog, capabilities] = await Promise.all(['/api/cameras', '/api/device-capabilities'].map(async path =>
      (await checked(fetch(path, { signal: AbortSignal.timeout(8000) }))).json()));
    const supported = new Set(capabilities.devices.filter(item => item.recordings).map(item => item.id));
    directCameras = new Set(capabilities.devices.filter(item => item.direct).map(item => item.id));
    camera.replaceChildren(...catalog.cameras.filter(item => supported.has(item.id)).map(item =>
      new Option(item.name.replaceAll('_', ' '), item.id)));
    if (!camera.options.length) { message.textContent = 'אין מצלמות זמינות עם גישה לכרטיס זיכרון.'; return; }
    const query = new URLSearchParams(location.search);
    if (supported.has(query.get('camera'))) camera.value = query.get('camera');
    const stored = Number(query.get('at'));
    const requested = Number.isSafeInteger(stored) && stored > 0 && stored <= 0xffffffff ? stored : undefined;
    setInstant(requested ?? Math.floor(Date.now() / 1000));
    camera.disabled = date.disabled = time.disabled = element('#review-show').disabled = false;
    message.textContent = '';
    if (requested !== undefined) void showAt(requested);
  } catch (error) {
    message.textContent = error.message;
  }
}
void load();
