const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const mount = location.pathname.startsWith('/apps/lighting/') ? '/apps/lighting' : '';
const API = mount + '/api/lighting';
const zone = 'Asia/Jerusalem';
const ON = { main_power: true, ambient_power: true };
const OFF = { main_power: false, ambient_power: false };
const ACTIONS = {
  on: ON, off: OFF, main: { ...OFF, main_power: true }, ambient: { ...OFF, ambient_power: true },
  'main-off': { main_power: false }, 'ambient-off': { ambient_power: false },
};
const RESULTS = {
  verified: 'מצב התאורה אומת', partial: 'רק חלק מהמצב המבוקש אומת', unverified: 'לא ניתן היה לאמת את המצב המבוקש',
  channel_off: 'יש להדליק את הערוץ לפני שינוי ההגדרות', busy: 'מגבלת הפקודות של המנורה. נסו שוב בעוד כמה שניות.',
  offline: 'אין חיבור למנורה', unsupported: 'המנורה לא תומכת בפעולה', canceled: 'הפעולה בוטלה',
  sending: 'בביצוע', missed: 'המועד הוחמץ', conflict: 'תזמון סותר', superseded: 'הוחלף בפעולה חדשה',
  skipped: 'דולג', unknown: 'התוצאה לא אומתה לאחר אתחול',
};
const fieldNames = {
  main_power: 'הפעלה ראשית', main_night: 'מצב לילה', main_brightness: 'בהירות ראשית', main_kelvin: 'גוון ראשי',
  ambient_power: 'הפעלת הילה', ambient_brightness: 'בהירות הילה', ambient_kelvin: 'גוון הילה',
  ambient_rgb: 'צבע הילה', ambient_hue: 'גוון הילה', ambient_saturation: 'רוויה',
};
const ICONS = { sun: '☀', moon: '☾', work: '◇', color: '◉' };
const clock = new Intl.DateTimeFormat('he-IL', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' });
const israelInput = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' });
const hex = value => '#' + (value || 1).toString(16).padStart(6, '0');
const formatDate = seconds => clock.format(new Date(seconds * 1000));
const notice = $('#notice');
const drafts = new Map();
const cache = new Map();
let snapshot = { state: {}, profiles: [], schedules: [], history: [] };
let working = false;
let focusProfile = null;
let focusSchedule = null;
let previewToken = null;
let dayFilter = null;
let originalScheduleAt = null;
let timerDevice = null;
let timerDeadline = null;
let messageTimer;

let sessionRefresh;
function renewSession() {
  if (!sessionRefresh) {
    sessionRefresh = fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
      .then(response => {
        if (!response.ok) throw new Error('שירות התאורה אינו זמין');
      }).finally(() => { sessionRefresh = null; });
  }
  return sessionRefresh;
}

async function api(path, method = 'GET', data = undefined) {
  const request = () => fetch(API + path, {
    method, headers: { 'Content-Type': 'application/json', 'X-Lighting-Client': 'web' },
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(22000),
  });
  let result = await request();
  if (result.status === 401) {
    await renewSession();
    result = await request();
  }
  const body = await result.json();
  if (!result.ok) {
    const error = Array.isArray(body.detail) ? body.detail[0]?.msg?.replace(/^Value error, /, '') : body.detail;
    throw new Error(error || 'לא ניתן להשלים את הפעולה');
  }
  return body;
}

function show(text, error = false) {
  clearTimeout(messageTimer);
  notice.textContent = text;
  notice.classList.toggle('error', error);
  notice.hidden = false;
  messageTimer = setTimeout(() => { notice.hidden = true; }, 7000);
}

function go(id) {
  if (id !== 'profiles') finishPreview();
  $('#quick-power').hidden = id !== 'light';
  $$('.screen').forEach(screen => { screen.hidden = screen.id !== id; });
  $$('[data-tab]').forEach(button => { button.setAttribute('aria-pressed', String(button.dataset.tab === id)); });
}

function connectedStatus(value) {
  return value === true ? 'דולקת' : value === false ? 'כבויה' : 'המצב טרם נקרא';
}

function currentValue(id, actual, suffix) {
  const element = $('#' + id);
  const current = drafts.get(id) ?? actual;
  if (current !== undefined && !drafts.has(id)) element.value = current;
  $('#' + id + '-value').textContent = current === undefined ? '—' : current + suffix;
}

function temperature(kelvin) {
  const warmth = Math.max(0, Math.min(1, (6500 - (kelvin || 4000)) / 3800));
  return 'hsl(' + (43 - 12 * warmth) + ' 95% ' + (94 - 16 * warmth) + '%)';
}

function lampAppearance(element, state) {
  const hue = state.ambient_mode === 2 ? temperature(state.ambient_kelvin) :
    state.ambient_mode === 3 ? 'hsl(' + (state.ambient_hue ?? 0) + ' ' + (state.ambient_saturation ?? 0) + '% 64%)' :
    hex(state.ambient_rgb || 15559817);
  element.style.setProperty('--ambient', state.ambient_power ? hue : '#272c2c');
  element.style.setProperty('--ambient-intensity', state.ambient_power ? .18 + (state.ambient_brightness || 35) / 100 : 0);
  element.style.setProperty('--main-color', state.main_power ? temperature(state.main_kelvin) : '#81786c');
  element.style.setProperty('--main-intensity', state.main_power ? .3 + (state.main_brightness || 40) / 148 : .13);
}

function renderLamp() {
  const state = snapshot.state;
  const actual = { ...state };
  for (const [id, value] of drafts) {
    const key = $('#' + id).dataset.level;
    if (key) actual[key] = value;
    if (id === 'ambient-color') Object.assign(actual, { ambient_rgb: parseInt(value.slice(1), 16), ambient_mode: 1 });
    if (id === 'saturation') Object.assign(actual, { ambient_saturation: value, ambient_mode: 3 });
  }
  lampAppearance($('#fixture'), actual);
  $('#name').textContent = snapshot.name || 'המנורה שלי';
  const label = $('#connection');
  const status = !serviceConnected ? 'מתחבר מחדש לשירות' : working || snapshot.pending ? 'מאמת מצב' : snapshot.online ? 'מחוברת' : snapshot.seen ? 'לא זמינה' : 'מתחבר';
  label.dataset.online = String(status === 'מחוברת');
  if (label.textContent !== status) label.textContent = status;
  label.title = !snapshot.online && snapshot.seen ? 'מצב אחרון · ' + formatDate(snapshot.seen) : '';
  const active = snapshot.profiles.find(profile => profile.id === snapshot.active_profile);
  $('#active-profile').textContent = active?.name ?? '';
  $$('[data-profile]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.profile === active?.id)));
  $('#next').textContent = snapshot.schedules[0]?.next ? 'הבא בתור · ' + snapshot.schedules[0].name + ' · ' + formatDate(snapshot.schedules[0].next) : '';
  $$('[data-live]').forEach(control => { control.disabled = !snapshot.online || working || snapshot.pending; });
  $$('[data-channel]').forEach(control => {
    const channel = control.dataset.channel;
    control.disabled = !snapshot.online || !state[channel + '_power'] || working || snapshot.pending ||
      (control.id === 'main-temp' && state.main_night);
  });
  for (const channel of ['main', 'ambient']) {
    $('#' + channel + '-status').textContent = connectedStatus(state[channel + '_power']);
    const toggle = $('#' + channel + '-power');
    toggle.textContent = state[channel + '_power'] ? 'כיבוי' : 'הדלקה';
    toggle.setAttribute('aria-pressed', String(state[channel + '_power'] === true));
  }
  $('#day').setAttribute('aria-pressed', String(state.main_night === false && state.main_power === true));
  $('#night').setAttribute('aria-pressed', String(state.main_night === true && state.main_power === true));
  currentValue('main-level', state.main_brightness, '%');
  currentValue('main-temp', state.main_kelvin, ' K');
  currentValue('ambient-level', state.ambient_brightness, '%');
  currentValue('ambient-temp', state.ambient_kelvin, ' K');
  currentValue('saturation', state.ambient_saturation, '%');
  if (!drafts.has('ambient-color') && state.ambient_rgb) $('#ambient-color').value = hex(state.ambient_rgb);
  if (document.activeElement !== $('#ambient-hex') && !drafts.has('ambient-color') && state.ambient_rgb) $('#ambient-hex').value = hex(state.ambient_rgb);
  const lamp = snapshot.device;
  $('#hardware').textContent = lamp ? [lamp.model, 'קושחה ' + lamp.firmware, lamp.ip].join(' · ') : 'ממתין לזיהוי המנורה';
  if (document.activeElement !== $('#device-name')) $('#device-name').value = snapshot.name || '';
}

async function run(action, path = null) {
  if (working || !snapshot.device || !snapshot.online) return;
  working = true;
  renderLamp();
  try {
    const reply = await api(path || '/devices/' + snapshot.device.id + '/state', path ? 'POST' : 'PATCH', path ? undefined : action);
    snapshot.state = reply.state;
    const fields = reply.unverified_fields?.map(key => fieldNames[key] || key).join(', ');
    const detail = ['partial', 'unverified'].includes(reply.status) && fields ? ' · לא אומתו ' + fields : '';
    show((RESULTS[reply.status] || 'הפעולה הסתיימה') + detail, reply.status !== 'verified');
  } catch (error) {
    show(error.message, true);
  } finally {
    working = false;
    renderLamp();
  }
}

const manual = action => run({ ...action, transition_ms: Number($('#transition').value) });
const power = (context, value) => manual({ [context + '_power']: value });
const color = value => manual({ ambient_rgb: Math.max(1, parseInt(value.slice(1), 16)) });

$$('[data-tab]').forEach(button => button.addEventListener('click', () => go(button.dataset.tab)));
$('#power-on').onclick = () => manual(ON);
$('#power-off').onclick = () => manual(OFF);
$('#main-only').onclick = () => manual(ACTIONS.main);
$('#ambient-only').onclick = () => manual(ACTIONS.ambient);
$('#main-power').onclick = () => power('main', !snapshot.state.main_power);
$('#ambient-power').onclick = () => power('ambient', !snapshot.state.ambient_power);
$('#day').onclick = () => manual({ main_night: false });
$('#night').onclick = () => manual({ main_night: true });

for (const input of $$('[data-level], #saturation, #ambient-color')) {
  const read = () => input.type === 'color' ? input.value : Number(input.value);
  input.addEventListener('input', () => { drafts.set(input.id, read()); renderLamp(); });
  input.addEventListener('change', async () => {
    const value = read();
    if (input.id === 'ambient-color') await color(value);
    else if (input.id === 'saturation') await manual({ ambient_hue: snapshot.state.ambient_hue || 0, ambient_saturation: value });
    else await manual({ [input.dataset.level]: value });
    drafts.delete(input.id);
    renderLamp();
  });
  input.addEventListener('blur', () => { drafts.delete(input.id); renderLamp(); });
}
$('#hex-apply').onclick = () => {
  const value = $('#ambient-hex').value.trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) color(value);
  else show('יש להזין צבע בפורמט #RRGGBB', true);
};

function mkButton(text, click, disabled = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.disabled = disabled;
  button.onclick = click;
  return button;
}

function row(title, details, actions = []) {
  const item = document.createElement('div');
  const copy = document.createElement('div');
  const heading = typeof title === 'string' ? document.createElement('strong') : title;
  const sub = document.createElement('p');
  const buttons = document.createElement('div');
  if (typeof title === 'string') heading.textContent = title;
  sub.textContent = details;
  copy.append(heading, sub);
  buttons.append(...actions);
  item.className = 'row';
  buttons.className = 'row-actions';
  item.append(copy, buttons);
  return item;
}

function flush(target, values, make, fallback, key = values) {
  const comparable = JSON.stringify(key);
  if (cache.get(target) === comparable) return;
  cache.set(target, comparable);
  const empty = document.createElement('p');
  empty.className = 'empty';
  empty.textContent = fallback;
  $(target).replaceChildren(...(values.length ? values.map(make) : [empty]));
}

async function mutate(path, method, body, message) {
  try {
    const result = await api(path, method, body);
    show(message);
    update(await api('/overview'));
    return result;
  } catch (error) {
    show(error.message, true);
    return null;
  }
}

function profileButton(profile) {
  const button = mkButton('', () => run({}, '/profiles/' + profile.id + '/apply'));
  button.className = 'profile-button';
  button.dataset.live = '';
  button.dataset.profile = profile.id;
  const icon = document.createElement('span');
  icon.textContent = ICONS[profile.icon] || '☀';
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('bdi');
  name.textContent = profile.name;
  button.append(icon, name);
  return button;
}

function profileActions(profile) {
  return [
    mkButton('ערוך', () => editProfile(profile)),
    mkButton('שכפל', () => editProfile({ ...profile, id: null, name: profile.name.slice(0, 69) + ' · עותק' })),
    mkButton(profile.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים', () =>
      mutate('/profiles/' + profile.id, 'PATCH', { name: profile.name, action: profile.action, icon: profile.icon, favorite: !profile.favorite }, 'הפרופיל עודכן')),
    mkButton('מחק', () => {
      if (confirm('למחוק את הפרופיל ״' + profile.name + '״?')) mutate('/profiles/' + profile.id, 'DELETE', undefined, 'הפרופיל נמחק');
    }),
  ];
}

function describe(action) {
  const text = (prefix, name) => action[prefix + '_power'] === false ? name + ' כבויה' :
    name + ' ' + (action[prefix + '_brightness'] ? action[prefix + '_brightness'] + '%' : action[prefix + '_power'] ? 'דולקת' : '');
  return [text('main', 'ראשית'), text('ambient', 'הילה')].join(' · ');
}

const profileForm = $('#profile-editor');
const pf = profileForm.elements;
function editProfile(profile = null) {
  finishPreview();
  focusProfile = profile?.id || null;
  const source = profile?.action || snapshot.state;
  const mode = source.ambient_mode || (source.ambient_kelvin ? 2 : source.ambient_hue !== undefined ? 3 : 1);
  const values = {
    name: profile?.name || '', icon: profile?.icon || 'sun', main_power: String(source.main_power !== false),
    main_brightness: source.main_brightness || 50, main_kelvin: source.main_kelvin || 3800,
    ambient_power: String(source.ambient_power === true), ambient_brightness: source.ambient_brightness || 35,
    ambient_mode: mode, ambient_rgb: hex(source.ambient_rgb || 15090240), ambient_kelvin: source.ambient_kelvin || 4000,
    ambient_hue: source.ambient_hue ?? 30, ambient_saturation: source.ambient_saturation ?? 65,
    transition_ms: source.transition_ms || 0,
  };
  for (const [name, value] of Object.entries(values)) pf[name].value = value;
  pf.favorite.checked = !!profile?.favorite;
  pf.main_night.checked = !!source.main_night;
  const uses = snapshot.schedules.filter(schedule => schedule.profile === focusProfile);
  $('#profile-editor-title').textContent = focusProfile ? 'עריכת פרופיל' + (uses.length ? ' · ' + uses.length + ' תזמונים משתמשים בו' : '') : 'פרופיל חדש';
  profileForm.hidden = false;
  profileInputs();
  pf.name.focus();
}
function profileValue() {
  const action = { main_power: pf.main_power.value === 'true', ambient_power: pf.ambient_power.value === 'true', transition_ms: Number(pf.transition_ms.value) };
  if (action.main_power) {
    action.main_brightness = Number(pf.main_brightness.value);
    action.main_night = pf.main_night.checked;
    if (!action.main_night) action.main_kelvin = Number(pf.main_kelvin.value);
  }
  if (action.ambient_power) {
    action.ambient_brightness = Number(pf.ambient_brightness.value);
    if (pf.ambient_mode.value === '1') action.ambient_rgb = Math.max(1, parseInt(pf.ambient_rgb.value.slice(1), 16));
    if (pf.ambient_mode.value === '2') action.ambient_kelvin = Number(pf.ambient_kelvin.value);
    if (pf.ambient_mode.value === '3') Object.assign(action, { ambient_hue: Number(pf.ambient_hue.value), ambient_saturation: Number(pf.ambient_saturation.value) });
  }
  return action;
}
function profileInputs() {
  const action = profileValue();
  const white = action.ambient_power && pf.ambient_mode.value === '2';
  const rgb = action.ambient_power && pf.ambient_mode.value === '1';
  const hsv = action.ambient_power && pf.ambient_mode.value === '3';
  pf.main_brightness.disabled = pf.main_night.disabled = !action.main_power;
  pf.main_kelvin.disabled = !action.main_power || action.main_night;
  pf.ambient_brightness.disabled = pf.ambient_mode.disabled = !action.ambient_power;
  $('#profile-white-row').hidden = pf.ambient_kelvin.disabled = !white;
  $('#profile-color-row').hidden = pf.ambient_rgb.disabled = !rgb;
  $('#profile-hsv-row').hidden = pf.ambient_hue.disabled = pf.ambient_saturation.disabled = !hsv;
  lampAppearance($('#profile-preview'), { ...action, ambient_mode: Number(pf.ambient_mode.value) });
}
profileForm.addEventListener('input', profileInputs);
profileForm.addEventListener('submit', async event => {
  event.preventDefault();
  await finishPreview();
  const payload = { name: pf.name.value, icon: pf.icon.value, favorite: pf.favorite.checked, action: profileValue() };
  if (await mutate('/profiles' + (focusProfile ? '/' + focusProfile : ''), focusProfile ? 'PATCH' : 'POST', payload, 'הפרופיל נשמר')) profileForm.hidden = true;
});
$('#new-profile').onclick = () => editProfile();
$('#close-profile').onclick = () => { profileForm.hidden = true; finishPreview(); };
async function finishPreview() {
  const token = previewToken;
  if (!token) return;
  previewToken = null;
  try {
    const result = await api('/preview/' + token, 'DELETE');
    if (result.status === 'verified') show('מצב התאורה הקודם שוחזר');
    else if (result.status !== 'canceled') show('מצב התאורה השתנה או שטרם ניתן לאמת את השחזור', true);
  } catch (error) { show(error.message, true); }
}
$('#try-profile').onclick = async () => {
  if (!profileForm.reportValidity() || working) return;
  working = true;
  renderLamp();
  try {
    await finishPreview();
    const result = await api('/preview', 'POST', profileValue());
    previewToken = result.token || null;
    show(previewToken ? 'התצוגה החיה פעילה לדקה' : (RESULTS[result.status] || 'ההדגמה לא הושלמה'), !previewToken);
  } catch (error) { show(error.message, true); }
  finally { working = false; renderLamp(); }
};
$('#capture').onsubmit = async event => {
  event.preventDefault();
  if (await mutate('/profiles/capture', 'POST', { name: $('#capture-name').value }, 'מצב התאורה נשמר')) event.target.reset();
};

const scheduleForm = $('#schedule-editor');
const sf = scheduleForm.elements;
const days = $$('#days input');
const directOptions = [...sf.choice.options];
const dayNames = ['ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳', 'א׳'];
const scheduleFields = ['name', 'kind', 'action', 'profile', 'at', 'time', 'end', 'days', 'enabled', 'paused_until'];
function scheduleWallInput(value) {
  if (!value) return '';
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? israelInput.format(new Date(value)).replace(' ', 'T') : value;
}
const cleanSchedule = schedule => Object.fromEntries(scheduleFields.map(key => [key, schedule[key]]));
function scheduleChoice(schedule) {
  if (schedule?.profile) return 'profile:' + schedule.profile;
  const action = { ...schedule?.action };
  delete action.transition_ms;
  const keys = Object.keys(action);
  const found = Object.entries(ACTIONS).find(([, value]) => keys.length === Object.keys(value).length && keys.every(key => action[key] === value[key]));
  if (found) return found[0];
  if ('main_brightness' in action) return 'main-level';
  if ('ambient_brightness' in action) return 'ambient-level';
  if ('ambient_rgb' in action) return 'ambient-color';
  return 'off';
}
function editSchedule(schedule = null) {
  focusSchedule = schedule?.id || null;
  sf.choice.replaceChildren(...directOptions, ...snapshot.profiles.map(profile => new Option(profile.name, 'profile:' + profile.id)));
  const value = schedule || {};
  sf.name.value = value.name || '';
  sf.kind.value = value.kind || 'weekly';
  sf.choice.value = scheduleChoice(value);
  originalScheduleAt = value.at || null;
  sf.at.value = scheduleWallInput(originalScheduleAt);
  originalScheduleAt = originalScheduleAt ? { value: originalScheduleAt, wall: sf.at.value } : null;
  sf.time.value = value.time || '20:00';
  sf.end.value = value.end || '22:00';
  sf.minutes.value = '30';
  sf.level.value = value.action?.main_brightness ?? value.action?.ambient_brightness ?? 50;
  sf.color.value = hex(value.action?.ambient_rgb ?? 15108672);
  sf.transition_ms.value = value.action?.transition_ms || 0;
  sf.enabled.checked = value.enabled ?? true;
  sf.paused_until.value = value.paused_until || '';
  for (const day of days) day.checked = value.days?.includes(Number(day.value)) ?? true;
  $('#schedule-editor-title').textContent = focusSchedule ? 'עריכת תזמון' : 'תזמון חדש';
  scheduleForm.hidden = false;
  scheduleInputs();
  sf.name.focus();
}
function scheduleInputs() {
  const type = sf.kind.value;
  const repeating = type === 'weekly' || type === 'range';
  $('#days').hidden = !repeating;
  $('#at-row').hidden = !(sf.at.required = type === 'once');
  $('#from-row').hidden = !(sf.time.required = repeating);
  $('#end-row').hidden = !(sf.end.required = type === 'range');
  $('#minutes-row').hidden = !(sf.minutes.required = type === 'countdown');
  $('#schedule-level-row').hidden = !sf.choice.value.endsWith('-level');
  $('#schedule-color-row').hidden = sf.choice.value !== 'ambient-color';
  sf.transition_ms.disabled = sf.choice.value.startsWith('profile:');
}
scheduleForm.addEventListener('input', scheduleInputs);
scheduleForm.addEventListener('submit', async event => {
  event.preventDefault();
  const choice = sf.choice.value;
  const kind = sf.kind.value;
  const profile = choice.startsWith('profile:') ? choice.slice(8) : null;
  const transition_ms = Number(sf.transition_ms.value);
  let action = null;
  if (!profile) {
    action = { ...ACTIONS[choice], transition_ms };
    if (choice === 'main-level') action.main_brightness = Number(sf.level.value);
    if (choice === 'ambient-level') action.ambient_brightness = Number(sf.level.value);
    if (choice === 'ambient-color') action.ambient_rgb = Math.max(1, parseInt(sf.color.value.slice(1), 16));
  }
  const waiting = Date.now() + Number(sf.minutes.value) * 60_000;
  const body = {
    name: sf.name.value, kind: kind === 'countdown' ? 'once' : kind, action, profile,
    days: days.filter(day => day.checked).map(day => Number(day.value)),
    at: kind === 'countdown' ? new Date(waiting).toISOString()
      : (sf.at.value === originalScheduleAt?.wall ? originalScheduleAt.value : sf.at.value || null),
    time: sf.time.value || null, end: sf.end.value || null, enabled: sf.enabled.checked, paused_until: sf.paused_until.value || null,
  };
  if (await mutate('/schedules' + (focusSchedule ? '/' + focusSchedule : ''), focusSchedule ? 'PATCH' : 'POST', body, 'התזמון נשמר')) scheduleForm.hidden = true;
});
$('#new-schedule').onclick = () => editSchedule();
$('#close-schedule').onclick = () => { scheduleForm.hidden = true; };

function renderProfiles() {
  const value = snapshot;
  const favorites = value.profiles.filter(profile => profile.favorite);
  const item = profile => row(profileButton(profile), describe(profile.action), profileActions(profile));
  $('#favorites').hidden = !favorites.length;
  flush('#favorites', favorites, profileButton, '');
  flush('#profile-list', value.profiles, item, 'אין פרופילים שמורים.');
}

function update(value) {
  snapshot = value;
  const scheduler = value.health?.components?.scheduler;
  $('#scheduler-health').hidden = !scheduler || scheduler.state === 'running';
  const latest = new Map();
  for (const item of value.history) {
    if (!latest.has(item.schedule)) latest.set(item.schedule, item);
  }
  const failed = [...latest.values()].filter(item =>
    ['missed', 'offline', 'busy', 'partial', 'unverified', 'channel_off', 'unknown', 'conflict', 'unsupported'].includes(item.status));
  const warning = $('#schedule-warning');
  warning.hidden = failed.length === 0;
  warning.textContent = failed.length ? failed.length + ' ביצועי תזמון אחרונים דורשים בדיקה' : '';
  const native = value.online && value.device?.commands.includes('cron_get') ? value.device.id : null;
  if (native !== timerDevice) {
    timerDevice = native;
    timerDeadline = null;
    $('#native-state').textContent = native ? 'בודק טיימר בהתקן…' : 'הטיימר בהתקן אינו זמין';
    if (native) void timer('GET', undefined, true);
  }
  renderProfiles();
  renderLamp();
  const weekly = [6, 0, 1, 2, 3, 4, 5].map(day => ({
    day, count: value.schedules.filter(schedule => schedule.enabled && schedule.kind !== 'once' && schedule.days.includes(day)).length,
  }));
  flush('#schedule-week', weekly, ({ day, count }) => {
    const button = mkButton(dayNames[day] + ' · ' + count, () => {
      dayFilter = dayFilter === day ? null : day;
      update(snapshot);
      $('#schedule-week button[data-day="' + day + '"]')?.focus();
    });
    button.dataset.day = day;
    button.setAttribute('aria-pressed', String(dayFilter === day));
    button.setAttribute('aria-label', 'יום ' + dayNames[day] + ', ' + count + ' תזמונים שבועיים פעילים');
    return button;
  }, '', [weekly, dayFilter]);
  const shownSchedules = dayFilter === null ? value.schedules : value.schedules.filter(schedule => schedule.kind !== 'once' && schedule.days.includes(dayFilter));
  flush('#schedule-list', shownSchedules, schedule => {
    const upcoming = schedule.next ? formatDate(schedule.next) : 'ללא מועד קרוב';
    const daysText = schedule.kind === 'once' ? '' : (schedule.days || []).map(day => dayNames[day]).join(' ') + ' · ';
    const profile = value.profiles.find(candidate => candidate.id === schedule.profile);
    const summary = [daysText + (schedule.enabled ? upcoming : 'מושהה'), profile?.name].filter(Boolean).join(' · ');
    return row(schedule.name, summary, [
      mkButton('ערוך', () => editSchedule(schedule)),
      mkButton('שכפל', () => editSchedule({ ...schedule, id: null, name: schedule.name.slice(0, 69) + ' · עותק' })),
      mkButton(schedule.enabled ? 'השהה' : 'חדש', () => mutate('/schedules/' + schedule.id, 'PATCH',
        { ...cleanSchedule(schedule), enabled: !schedule.enabled, paused_until: null }, 'התזמון עודכן')),
      mkButton(schedule.skipping ? 'בטל דילוג' : 'דלג על הבא', () => mutate('/schedules/' + schedule.id + '/skip', 'POST', undefined, 'התזמון עודכן'), !schedule.next && !schedule.skipping),
      mkButton('מחק', () => {
        if (confirm('למחוק את התזמון ״' + schedule.name + '״?')) mutate('/schedules/' + schedule.id, 'DELETE', undefined, 'התזמון נמחק');
      }),
    ]);
  }, dayFilter === null ? 'אין תזמונים שמורים.' : 'אין תזמונים שבועיים ביום שנבחר.', [shownSchedules, dayFilter, value.profiles.map(profile => profile.name)]);
  flush('#history', value.history, entry => row(entry.name, formatDate(entry.time) + ' · ' + (RESULTS[entry.status] || entry.status)), 'אין ביצועים להצגה.');
}

function download(name, body) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('#rename').onsubmit = event => {
  event.preventDefault();
  if (snapshot.device) mutate('/devices/' + snapshot.device.id + '/name', 'PATCH', { name: $('#device-name').value }, 'השם נשמר');
  else show('המנורה טרם זוהתה', true);
};
$('#scan').onsubmit = async event => {
  event.preventDefault();
  const address = $('#address').value.trim();
  const result = await mutate('/discovery', 'POST', address ? { address } : {}, 'החיפוש הושלם');
  if (result && !result.discovered) show('לא התקבלה תשובת גילוי. בדקו את LAN Control ואת כתובת המנורה.', true);
};
$('#diagnostic').onclick = () => download('lighting-diagnostics.json',
  { time: new Date().toISOString(), device: snapshot.device, online: snapshot.online, state: snapshot.state, seen: snapshot.seen });
$('#export').onclick = async () => {
  try { download('lighting-backup.json', await api('/backup')); } catch (error) { show(error.message, true); }
};
$('#import').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || !confirm('להחליף את הפרופילים והתזמונים המקומיים בנתוני הגיבוי?')) return;
  try {
    if (file.size > 256 * 1024) throw new Error('קובץ הגיבוי גדול מדי');
    await mutate('/backup', 'POST', JSON.parse(await file.text()), 'הגיבוי שוחזר');
  } catch {
    show('קובץ הגיבוי אינו תקין', true);
  }
};
function renderTimer() {
  if (timerDeadline === null) return;
  const minutes = Math.ceil((timerDeadline - Date.now()) / 60_000);
  $('#native-state').textContent = minutes > 0 ? 'טיימר בהתקן · כ־' + minutes + ' דקות נותרו'
    : 'מועד הכיבוי המשוער הגיע · ממתין לקריאה מההתקן';
}

async function timer(method = 'GET', minutes, silent = false) {
  if (!timerDevice) return;
  const device = timerDevice;
  try {
    const result = await api('/devices/' + device + '/timer', method, method === 'POST' ? { minutes } : undefined);
    if (device !== timerDevice) return;
    const remaining = result.timers[0]?.delay;
    timerDeadline = remaining === undefined ? null : Date.now() + remaining * 60_000;
    if (timerDeadline === null) $('#native-state').textContent = 'אין טיימר כיבוי בהתקן';
    else renderTimer();
    if (!silent) show(result.verified ? 'מצב הטיימר נקרא מההתקן' : 'הטיימר המבוקש טרם אומת', !result.verified);
  } catch (error) {
    if (device !== timerDevice) return;
    timerDeadline = null;
    $('#native-state').textContent = 'קריאת הטיימר מההתקן נכשלה';
    if (!silent) show(error.message, true);
  }
}
$('#native-timer').onsubmit = event => { event.preventDefault(); timer('POST', Number($('#native-minutes').value)); };
$('#read-timer').onclick = () => timer();
$('#clear-timer').onclick = () => timer('POST', null);
$('#store-default').onclick = async () => {
  if (!snapshot.device || !confirm('לשמור בהתקן את מצב הערוצים הדולקים כברירת המחדל לאחר חזרת החשמל?')) return;
  try {
    const result = await api('/devices/' + snapshot.device.id + '/power-on-default', 'POST');
    const message = result.status === 'accepted' ? 'ההתקן אישר את השמירה. השחזור נבדק רק אחרי חזרת חשמל.' : (RESULTS[result.status] || 'השמירה לא אומתה');
    show(message, result.status !== 'accepted');
  } catch (error) { show(error.message, true); }
};
let socket;
let retry = 800;
let reconnectTimer;
let serviceConnected = false;
async function refresh() {
  try { update(await api('/overview')); } catch { update({ ...snapshot, online: false }); }
}

function reconnect() {
  clearTimeout(reconnectTimer);
  serviceConnected = false;
  update({ ...snapshot, online: false });
  reconnectTimer = setTimeout(() => void connect(true), retry);
  retry = Math.min(10_000, retry * 2);
}

async function connect(renew = false) {
  try {
    if (renew) await renewSession();
    if (socket) return;
    const events = new URL(mount + '/api/events', location.origin);
    events.protocol = events.protocol === 'https:' ? 'wss:' : 'ws:';
    const next = new WebSocket(events);
    socket = next;
    next.onmessage = event => {
      serviceConnected = true;
      retry = 800;
      update(JSON.parse(event.data));
    };
    next.onclose = () => {
      if (socket !== next) return;
      socket = null;
      reconnect();
    };
  } catch {
    reconnect();
  }
}
$('#schedule-warning').onclick = () => {
  go('schedules');
  $('#history').closest('details').open = true;
  $('#history').scrollIntoView({ block: 'start' });
};
setInterval(renderTimer, 5000);
setInterval(() => void timer('GET', undefined, true), 60_000);
renderLamp();
void refresh();
void connect();
